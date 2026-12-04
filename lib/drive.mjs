// A Chrome window the model drives with the `browse` command and the user can
// use too. It runs on its own (not as a child of the shell), so it survives
// command timeouts and stays open between turns; each `browse` call connects
// over CDP, acts on the page in front, and disconnects.

import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ROOT = process.env.CODEWEB_HOME ?? join(homedir(), '.codeweb');
// Its own profile: Chrome won't share one with the ChatGPT window.
const PROFILE = join(ROOT, 'drive-profile');
const STATE = join(ROOT, 'drive.json');

const BINARIES = {
  darwin: {
    chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    msedge: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  },
  linux: { chrome: '/opt/google/chrome/chrome', msedge: '/opt/microsoft/msedge/msedge' },
  win32: {
    chrome: join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    msedge: join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
  },
};

function binary() {
  if (process.env.CODEWEB_BROWSER_BIN) return process.env.CODEWEB_BROWSER_BIN;
  const table = BINARIES[process.platform] ?? {};
  const want = process.env.CODEWEB_CHANNEL ?? 'chrome';
  const found = [table[want], ...Object.values(table)].find((p) => p && existsSync(p));
  if (!found) throw new Error('no Chrome or Edge found; set CODEWEB_BROWSER_BIN to the browser binary');
  return found;
}

const readState = () => {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'));
  } catch {
    return null;
  }
};

async function reachable(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Start the window if it isn't running. @returns {Promise<number>} its CDP port */
export async function ensureBrowser() {
  const st = readState();
  if (st && (await reachable(st.port))) return st.port;

  mkdirSync(PROFILE, { recursive: true });
  const portFile = join(PROFILE, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const args = [
    `--user-data-dir=${PROFILE}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    // Playwright loses a page restored from the back/forward cache (every
    // call after Back hangs), and the user may well press Back themselves.
    '--disable-features=BackForwardCache',
    ...(process.env.CODEWEB_DRIVE_HEADLESS ? ['--headless=new'] : []),
    'about:blank',
  ];
  // Detached: its own process group, so a shell timeout doesn't take it down.
  const child = spawn(binary(), args, { detached: true, stdio: 'ignore' });
  child.unref();

  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (!existsSync(portFile)) continue;
    const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    if (port && (await reachable(port))) {
      writeFileSync(STATE, JSON.stringify({ port, pid: child.pid }));
      return port;
    }
  }
  throw new Error('the browser window did not start within 15s');
}

/** Close the window, if one is running. Called when codeweb exits. */
export function closeBrowser() {
  const st = readState();
  rmSync(STATE, { force: true });
  if (!st?.pid) return;
  try {
    process.kill(st.pid, 'SIGTERM');
  } catch {}
}

/** The tab the user is looking at, or the newest one; opens one if none. */
async function frontPage(browser) {
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const pages = context.pages().filter((p) => !p.url().startsWith('devtools://'));
  for (const p of [...pages].reverse()) {
    const visible = await p.evaluate(() => document.visibilityState === 'visible').catch(() => false);
    if (visible) return p;
  }
  return pages.at(-1) ?? (await context.newPage());
}

/**
 * A compact map of the page: headings, and every visible control numbered so
 * `click 7` / `type 7 …` can find it again. Runs in the page.
 */
function snapshot(maxItems) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
  };
  const clip = (s, n = 80) => {
    s = (s ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  document.querySelectorAll('[data-cw-ref]').forEach((el) => el.removeAttribute('data-cw-ref'));
  const sel =
    'h1,h2,h3,a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=textbox],[contenteditable=true]';
  const lines = [];
  let n = 0;
  let more = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    if (/^h[1-3]$/.test(tag)) {
      const t = clip(el.innerText);
      if (t) lines.push(`${'#'.repeat(Number(tag[1]))} ${t}`);
      continue;
    }
    if (n >= maxItems) {
      more++;
      continue;
    }
    const name = clip(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('title') || el.getAttribute('alt') || el.querySelector('img')?.alt);
    let line;
    if (tag === 'a') {
      if (!name) continue;
      line = `link "${name}" → ${clip(el.getAttribute('href'), 60)}`;
    } else if (tag === 'input' || tag === 'textarea' || el.isContentEditable || el.getAttribute('role') === 'textbox') {
      const type = tag === 'input' ? el.type : 'text';
      const hint = clip(el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.name, 40);
      const val = type === 'checkbox' || type === 'radio' ? (el.checked ? ' [x]' : ' [ ]') : el.value ? ` = "${clip(el.value, 40)}"` : '';
      line = `${type === 'text' ? 'textbox' : type} "${hint}"${val}`;
    } else if (tag === 'select') {
      line = `select "${clip(el.getAttribute('aria-label') || el.name, 40)}" = "${clip(el.selectedOptions[0]?.text, 40)}"`;
    } else {
      if (!name) continue;
      line = `${el.getAttribute('role') ?? (tag === 'summary' ? 'toggle' : 'button')} "${name}"`;
    }
    el.setAttribute('data-cw-ref', String(++n));
    lines.push(`[${n}] ${line}`);
  }
  if (more) lines.push(`(+${more} more controls; use \`browse text\` or \`browse js\` for the rest)`);
  return lines.join('\n');
}

/**
 * Let the user click an element in the window. Outlines what's under the
 * mouse; the click is swallowed (so a link isn't followed) and the element is
 * tagged data-cw-ref="0", which `$0` refers to afterwards. Runs in the page.
 */
function pickElement(timeoutMs) {
  return new Promise((resolve) => {
    const box = document.createElement('div');
    const banner = document.createElement('div');
    box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;outline:2px solid #e8590c;background:rgba(232,89,12,.12);transition:all 50ms';
    banner.textContent = 'codeweb: click an element to pick it · Esc to cancel';
    banner.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#e8590c;color:#fff;font:600 13px system-ui;padding:6px 12px;border-radius:6px;pointer-events:none';
    document.documentElement.append(box, banner);
    let over = null;
    const move = (e) => {
      over = e.target;
      const r = over.getBoundingClientRect();
      Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    };
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
    const finish = (el) => {
      clearTimeout(timer);
      removeEventListener('mousemove', move, true);
      for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) removeEventListener(t, swallow, true);
      removeEventListener('keydown', key, true);
      box.remove();
      banner.remove();
      if (!el) return resolve(null);
      document.querySelectorAll('[data-cw-ref="0"]').forEach((x) => x.removeAttribute('data-cw-ref'));
      el.setAttribute('data-cw-ref', '0');
      // A selector that finds it again: the nearest id, then a tag:nth-of-type path.
      const path = [];
      for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
        if (n.id && document.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) {
          path.unshift(`#${CSS.escape(n.id)}`);
          break;
        }
        const same = [...(n.parentElement?.children ?? [])].filter((c) => c.tagName === n.tagName);
        path.unshift(n.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(n) + 1})` : ''));
      }
      const attrs = [...el.attributes].filter((a) => a.name !== 'data-cw-ref').map((a) => `${a.name}="${a.value.slice(0, 80)}"`);
      const html = el.outerHTML.replace(/ data-cw-ref="0"/, '');
      resolve({
        selector: path.join(' > '),
        tag: el.tagName.toLowerCase(),
        attrs,
        text: (el.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
        html: html.length > 1500 ? html.slice(0, 1500) + '…' : html,
      });
    };
    const swallow = (e) => {
      stop(e);
      if (e.type === 'click') finish(e.target);
    };
    const key = (e) => {
      if (e.key === 'Escape') { stop(e); finish(null); }
    };
    addEventListener('mousemove', move, true);
    for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) addEventListener(t, swallow, true);
    addEventListener('keydown', key, true);
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

const USAGE = `browse — drive the shared Chrome window (the user can use it too)
  browse look              URL, title, headings and numbered controls
  browse go <url>          open a page
  browse query <css> [attr] list every match (text, and href or attr), numbered
  browse click <n|css|text> click by number (from look/query), CSS selector, or visible text
  browse type <n|css> <text> replace the text in a field
  browse pick [secs]       the user clicks an element in the window; prints its
                           selector, text and HTML, and it becomes $0 (like DevTools)
  browse press <key>       e.g. Enter, Tab, Escape, PageDown
  browse text [chars]      readable text of the page (default 6000 chars)
  browse shot [file]       screenshot (default shot.png)
  browse back | reload
  browse tabs              list tabs; browse tab <i> brings one to the front
  browse js '<code>'       run async code with \`page\` in scope; prints what it returns
  browse close             close the window`;

/** Run one `browse` command; returns the text to print. */
export async function browse(argv) {
  const [cmd = 'look', ...rest] = argv;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return USAGE;
  if (cmd === 'close') {
    closeBrowser();
    return 'closed';
  }

  const port = await ensureBrowser();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    let page = await frontPage(browser);
    const settle = () => page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    // A page that redirects or loads a consent screen right after `go` throws
    // "execution context was destroyed"; wait for it to settle and try again.
    const inPage = async (fn, arg) => {
      for (let i = 0; ; i++) {
        await settle();
        try {
          return await page.evaluate(fn, arg);
        } catch (e) {
          if (i >= 3 || !/context was destroyed|navigat/i.test(e.message)) throw e;
          await page.waitForTimeout(700);
        }
      }
    };
    const look = async (max = 120) => {
      const body = await inPage(snapshot, max);
      return `${page.url()}\ntitle: ${await page.title()}\n\n${body}`;
    };
    // A number from `look`, a CSS selector, or visible text.
    const isCss = (ref) => /^[#.\[]|^[a-z][\w-]*([#.\[:]|\s*[>~+]\s*\S|\s+[#.\[]|$)/i.test(ref) && !/^\w+$/.test(ref) || /^(css|xpath)=/.test(ref);
    const target = (ref) =>
      /^\d+$/.test(ref) || ref === '$0'
        ? page.locator(`[data-cw-ref="${ref.replace('$', '')}"]`)
        : isCss(ref)
          ? page.locator(ref).first()
          : page.getByText(ref, { exact: false }).first();
    const missing = (ref) => new Error(`no control ${ref} on this page any more — run \`browse look\` again`);

    switch (cmd) {
      case 'look':
        return await look(Number(rest[0]) || 120);
      case 'go': {
        let url = rest.join(' ');
        if (!url) throw new Error('browse go <url>');
        if (!/^[a-z]+:/i.test(url)) url = `https://${url}`;
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        return await look();
      }
      case 'click': {
        const ref = rest.join(' ');
        const loc = target(ref);
        if (!(await loc.count())) throw missing(ref);
        const before = browser.contexts()[0].pages().length;
        await loc.click({ timeout: 10_000 });
        await page.waitForTimeout(800);
        // A link that opened a new tab: follow it.
        const pages = browser.contexts()[0].pages();
        if (pages.length > before) {
          page = pages.at(-1);
          await page.bringToFront();
        }
        return await look();
      }
      case 'pick': {
        // Shell commands time out at 60s by default; stop a little before.
        const secs = Number(rest[0]) || 50;
        await page.bringToFront();
        const got = await inPage(pickElement, secs * 1000);
        if (!got) return 'nothing picked (Esc or timed out)';
        return [
          `picked <${got.tag}> — now $0 (browse click '$0', or $0 in browse js)`,
          `selector: ${got.selector}`,
          got.attrs.length ? `attrs: ${got.attrs.join(' ')}` : '',
          got.text ? `text: ${got.text}` : '',
          `html: ${got.html}`,
        ].filter(Boolean).join('\n');
      }
      case 'query': {
        // Every match of a selector, numbered like `look` so click/type can use it.
        const [sel, attr] = rest;
        if (!sel) throw new Error('browse query <css selector> [attribute]');
        await settle();
        const rows = await page.locator(sel).evaluateAll((els, attr) => {
          document.querySelectorAll('[data-cw-ref]').forEach((el) => el.removeAttribute('data-cw-ref'));
          return els.slice(0, 200).map((el, i) => {
            el.setAttribute('data-cw-ref', String(i + 1));
            const text = (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
            const extra = attr ? el.getAttribute(attr) : el.getAttribute('href');
            return `[${i + 1}] <${el.tagName.toLowerCase()}> ${text}${extra ? ` → ${extra}` : ''}`;
          });
        }, attr);
        return rows.length ? `${rows.length} match${rows.length > 1 ? 'es' : ''}\n${rows.join('\n')}` : `no matches for ${sel}`;
      }
      case 'type': {
        const [ref, ...words] = rest;
        const loc = target(ref);
        if (!(await loc.count())) throw missing(ref);
        await loc.fill(words.join(' '), { timeout: 10_000 });
        return `typed into ${ref}`;
      }
      case 'press':
        await page.keyboard.press(rest[0] ?? 'Enter');
        await page.waitForTimeout(800);
        return await look();
      case 'text': {
        const max = Number(rest[0]) || 6000;
        const text = await inPage(() => {
          // The article if there is one; the whole page if the "main" part is
          // only a sliver of it (some sites wrap just a header in <main>).
          const body = document.body.innerText;
          const root = document.querySelector('article, main, [role=main]');
          const t = root && root.innerText.length > body.length / 3 ? root.innerText : body;
          return t.replace(/\n{3,}/g, '\n\n').trim();
        });
        return `${page.url()}\n\n${text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more chars; browse text ${text.length})` : text}`;
      }
      case 'shot': {
        const file = rest[0] ?? 'shot.png';
        await settle();
        await page.screenshot({ path: file, fullPage: rest.includes('--full') });
        return `saved ${file}`;
      }
      case 'back':
        await page.goBack({ timeout: 15_000 }).catch(() => {});
        return await look();
      case 'reload':
        await page.reload({ timeout: 30_000 });
        return await look();
      case 'tabs': {
        const pages = browser.contexts()[0].pages();
        const rows = await Promise.all(pages.map(async (p, i) => `${i}${p === page ? '*' : ' '} ${await p.title().catch(() => '')} — ${p.url()}`));
        return rows.join('\n');
      }
      case 'tab': {
        page = browser.contexts()[0].pages()[Number(rest[0])];
        if (!page) throw new Error('no such tab — see `browse tabs`');
        await page.bringToFront();
        return await look();
      }
      case 'js': {
        const fn = new Function('page', 'browser', '$0', `return (async () => { ${rest.join(' ')} })()`);
        const out = await fn(page, browser, page.locator('[data-cw-ref="0"]'));
        return typeof out === 'string' ? out : JSON.stringify(out, null, 2) ?? 'ok';
      }
      default:
        throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
    }
  } finally {
    // Disconnect only. Over CDP this leaves the window and its tabs open.
    await browser.close().catch(() => {});
  }
}
