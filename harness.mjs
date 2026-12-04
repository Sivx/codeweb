#!/usr/bin/env node
// codeweb — drive chatgpt.com with Playwright and let it run tools in a working dir.
//
// The browser conversation IS the context window: nothing is ever resent. The
// scarce resource on the web UI is messages, not tokens, so the harness batches
// every action in a reply into one round trip and pastes back squeezed output.

import { chromium } from 'playwright-core';
import { readFileSync, appendFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { resolve, join, dirname, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';

import { parseActions, isDone, scan, squeeze, formatResults } from './lib/blocks.mjs';
import { Shell, screen } from './lib/shell.mjs';
import { buildSeed } from './lib/seed.mjs';
import { applyPatch, formatPatchResults } from './lib/patch.mjs';
import { closeBrowser } from './lib/drive.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// ChatGPT ships DOM changes constantly. When something breaks, it is almost
// always one of these strings.
//
// The composer is the exception: it is found by findComposer() below, which
// tries these names first but falls back to recognising the box by shape, so a
// rename on ChatGPT's side degrades to a warning rather than a dead harness.
const COMPOSER_HINTS = [
  '#prompt-textarea',
  '[data-composer-markdown]',
  '[data-composer-editor-host] > textarea, [data-composer-editor-host] [contenteditable="true"]',
  '[data-mobile-composer-prompt]',
  'textarea[name="prompt"]',
  '.ProseMirror',
  '[data-testid*="composer" i]',
  '[placeholder*="ask" i], [aria-placeholder*="ask" i], [data-placeholder*="ask" i]',
  '[aria-label*="message" i], [aria-label*="prompt" i], [aria-label*="chat" i]',
];

const S = {
  send: '[data-testid="send-button"], button[aria-label*="Send"]',
  stop: '[data-testid="stop-button"], button[aria-label*="Stop"]',
  // Late 2026 dropped data-message-author-role; some accounts get
  // data-chatgpt-assistant-response, some only data-response-body. The last
  // match is used, which is the innermost of these on the newest reply.
  assistant: '[data-message-author-role="assistant"], [data-chatgpt-assistant-response], [data-response-body]',
  login: '[data-testid="login-button"], [data-testid="mobile-login-button"], button:has-text("Log in")',
};

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (n) => (s) => (color ? `\x1b[${n}m${s}\x1b[0m` : s);
const dim = c(2), bold = c(1), red = c(31), green = c(32), yellow = c(33), blue = c(36);

const FLAGS = new Set(['yolo', 'resume', 'headless', 'help']);

export function parseArgs(argv, env = process.env) {
  // `npm start` runs us from the codeweb folder, not from where you typed it.
  // npm records the latter in INIT_CWD, so paths resolve against that.
  const viaNpm = Boolean(env.npm_lifecycle_event);
  const base = (viaNpm && env.INIT_CWD) || process.cwd();
  const o = {
    dir: base,
    yolo: false,
    resume: false,
    maxTurns: 30,
    timeout: 60,
    seed: 16_000,
    channel: 'chrome',
    headless: false,
    url: 'https://chatgpt.com/',
    task: '',
  };
  const expand = (p) => resolve(base, p.replace(/^~(?=$|\/)/, homedir()));
  const isDir = (p) => {
    try {
      return statSync(expand(p)).isDirectory();
    } catch {
      return false;
    }
  };

  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    const next = () => argv[++i];
    // `/yolo` reads naturally next to the in-session commands, and can't be
    // confused with a path because a real path exists on disk.
    if (a.startsWith('/') && !isDir(a) && FLAGS.has(a.slice(1))) a = `--${a.slice(1)}`;

    if (a === '--dir' || a === '-C') (o.dir = next()), (o.dirGiven = true);
    else if (a === '--yolo' || a === '-y') o.yolo = true;
    else if (a === '--resume' || a === '-r') o.resume = true;
    else if (a === '--max-turns') o.maxTurns = Number(next());
    else if (a === '--timeout') o.timeout = Number(next());
    else if (a === '--seed') o.seed = Number(next());
    else if (a === '--channel') o.channel = next();
    else if (a === '--headless') o.headless = true;
    else if (a === '--url') o.url = next();
    else if (a === '-h' || a === '--help') o.help = true;
    else rest.push(a);
  }
  // A leading argument that is an existing directory is the workdir, so
  // `codeweb ~/proj "fix the parser"` works without naming a flag.
  if (rest.length && isDir(rest[0])) (o.dir = rest.shift()), (o.dirGiven = true);

  // `npm start --yolo` never reaches argv: npm takes the flag as its own
  // config and exports npm_config_yolo=true. Take it back.
  if (viaNpm) for (const f of ['yolo', 'resume', 'headless']) if (env[`npm_config_${f}`] === 'true') o[f] = true;

  o.task = rest.join(' ').trim();
  o.dir = expand(o.dir);
  // Plain `npm start` inside the codeweb folder: working on codeweb's own
  // source is almost never what's meant, so ask which project instead.
  o.askDir = viaNpm && !o.dirGiven && o.dir === HERE;
  delete o.dirGiven;
  return o;
}

const HELP = `codeweb — a ChatGPT-web coding agent driven by Playwright

  npm start [dir] [options]          the same, from the codeweb folder (asks for
                                     the project folder if you don't give one)
  codeweb [dir] [options]            boot a session and type tasks at the prompt
  codeweb [dir] "<task>" [options]   run that task first, then keep the prompt open

  A leading argument that is an existing directory becomes the working
  directory. Flags may be written /yolo as well as --yolo.

  -C, --dir <path>    working directory the model is jailed to (default: cwd)
  -r, --resume        continue the chat from the last run instead of starting one
  -y, --yolo          don't ask before running commands (deny-list still applies)
      --max-turns <n> stop after n round trips (default 30)
      --timeout <s>   per-command timeout (default 60)
      --seed <bytes>  file contents to inline in the first message (default 16000, 0 off)
      --channel <c>   installed browser to drive: chrome (default), msedge
      --headless      run without a visible window (expect bot checks)
      --url <u>       starting URL (e.g. a specific chat to resume)

First run opens a real Chrome profile at ~/.codeweb/profile — log in by hand once.`;

const tty = Boolean(process.stdin.isTTY);
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty });

// Lines are queued rather than read on demand: piped input arrives all at once,
// well before anything asks a question, and rl.question() would drop it.
const queued = [];
let waiting = null;
let stdinClosed = false;

// While a task runs, the terminal stays open for typing. A line typed then is
// not an answer to anything: it waits in `interjections` and rides along with
// the next message to the model. Esc stops the task (`busy` is its
// AbortController), and whatever is waiting goes out straight away.
let busy = null;
const interjections = [];
const BUSY_PROMPT = dim('» ');
const takeInterjections = () => interjections.splice(0).join('\n');

const interject = (line) => {
  const t = line.trim();
  if (!t) return;
  if (t.startsWith('/')) return console.log(dim('  commands wait until the task stops — Esc stops it'));
  interjections.push(t);
  console.log(dim(`  ↳ queued${interjections.length > 1 ? ` (${interjections.length})` : ''}: goes with the next message — Esc to stop and send it now`));
};

const deliver = (line) => {
  if (waiting) {
    const resolve = waiting;
    waiting = null;
    return resolve(line);
  }
  if (tty && busy && line !== null) return interject(line);
  queued.push(line);
};
rl.on('line', deliver);
rl.on('close', () => {
  stdinClosed = true;
  if (waiting) deliver(null);
});

if (tty) {
  process.stdin.on('keypress', (_, key) => {
    if (key?.name !== 'escape' || !busy || busy.signal.aborted) return;
    busy.abort();
    // A question on screen (run? y/n) is answered by the stop itself.
    if (waiting) {
      process.stdout.write('\n');
      deliver(null);
    }
  });
  // Output while a task runs would land in the middle of whatever is being
  // typed. Clear the input line, print, then redraw it underneath.
  for (const k of ['log', 'error']) {
    const orig = console[k].bind(console);
    console[k] = (...args) => {
      if (!busy || waiting) return orig(...args);
      process.stdout.write('\r\x1b[2K');
      orig(...args);
      rl.setPrompt(BUSY_PROMPT);
      rl.prompt(true);
    };
  }
}

/** Thrown when the user presses Esc; carries any results gathered before it. */
class Interrupted extends Error {
  constructor(results = []) {
    super('interrupted');
    this.results = results;
  }
}
const checkStop = (signal) => {
  if (signal?.aborted) throw new Interrupted();
};

/** Ask, or resolve null when there's nobody there — Ctrl-D, EOF, exhausted pipe. */
const ask = (q) => {
  if (queued.length) {
    const line = queued.shift();
    if (!tty) process.stdout.write(`${q}${line}\n`); // echo, so logs read as a session
    return Promise.resolve(line);
  }
  if (stdinClosed) return Promise.resolve(null);
  if (tty) {
    rl.setPrompt(q);
    rl.prompt();
  } else {
    process.stdout.write(q);
  }
  return new Promise((resolve) => {
    waiting = resolve;
  });
};

// Remembers the conversation URL per working directory so --resume lands in the
// same thread instead of a blank one.
const STATE = join(homedir(), '.codeweb', 'state.json');
const readState = () => {
  try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return {}; }
};
// A chat that can be opened again by URL. Temporary chats get a /c/ address
// too, but it's local to the tab (/c/local-chatgpt:…) and dies with it.
const reopenable = (url) => /\/c\/[\w-]+/.test(url) && !/local-chatgpt|temporary-chat=true/.test(url);

const rememberChat = (dir, url) => {
  if (!reopenable(url)) return;
  const s = readState();
  if (s[dir] === url) return;
  s[dir] = url;
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

// ── browser ────────────────────────────────────────────────────────────────

async function openChat(opts) {
  const userDataDir = join(homedir(), '.codeweb', 'profile');
  mkdirSync(userDataDir, { recursive: true });

  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: opts.channel,
      headless: opts.headless,
      viewport: null,
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (e) {
    // The profile is single-tenant: one codeweb at a time, and it must be a
    // window codeweb opened, not your everyday Chrome.
    if (/already in use|Opening in existing browser session/i.test(e.message)) {
      throw new Error(
        `another codeweb browser is already using ${userDataDir}.\n` +
          `Close that Chrome window (or quit the leftover process) and run again:\n` +
          `  pkill -f "user-data-dir=${userDataDir}"`,
      );
    }
    throw new Error(
      `could not launch ${opts.channel}: ${e.message.split('\n')[0]}\n` +
        `codeweb drives a browser you already have — install Google Chrome, or ` +
        `point it at another with --channel msedge / --channel chrome-beta.`,
    );
  }
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(opts.url, { waitUntil: 'domcontentloaded' }).catch(() => {});

  // A logged-out chatgpt.com still renders a composer, so "ready" means the
  // composer is there AND the login button is not.
  for (;;) {
    const composer = !!(await findComposer(page));
    const loggedOut = await page.locator(S.login).first().isVisible().catch(() => false);
    if (composer && !loggedOut) break;
    const answer = await ask(
      yellow(
        `${loggedOut ? 'Log in' : 'Clear the check'} in the browser window, then press Enter here… `,
      ),
    );
    if (answer === null) {
      throw new Error(
        'ChatGPT is not logged in, and there is no terminal to prompt on.\n' +
          'Run it once interactively (without --headless) and log in — the profile persists.',
      );
    }
  }
  return { context, page };
}

// Runs in the page. Scores every visible, enabled text-entry element and tags
// the winner with data-codeweb-composer. Returns how it was recognised, but only
// once the same element has won for `settle` ms: chatgpt.com first paints a
// stand-in box (#pending-home-input) and swaps in the real editor on hydration,
// and grabbing the stand-in means typing into a node that is about to vanish.
function pickComposer({ hints, settle }) {
  const TAG = 'data-codeweb-composer';
  const candidates = [
    ...document.querySelectorAll(
      'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]',
    ),
  ].filter((el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return (
      r.width > 40 && r.height > 8 &&
      st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0 &&
      !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true' &&
      !el.closest('[aria-hidden="true"], [inert]') &&
      // Edit-a-message boxes live inside the thread; the composer never does.
      !el.closest('[data-message-author-role], article') &&
      // An editable nested in another editable is part of it, not a second box.
      !el.parentElement?.closest('[contenteditable="true"], [contenteditable=""]')
    );
  });
  const STANDIN = /pending|skeleton|loading|ssr|prehydrat/i;
  let best = null, bestScore = -Infinity, bestHint = -1;
  for (const el of candidates) {
    // A hint may sit on the box or on a wrapper just above it, but not on some
    // distant container that would bless every input on the page.
    const near = [el, el.parentElement, el.parentElement?.parentElement].filter(Boolean);
    const hint = hints.findIndex((h) => { try { return near.some((n) => n.matches(h)); } catch { return false; } });
    const standIn = STANDIN.test(el.id) || [...el.attributes].some((a) => a.name.startsWith('data-') && STANDIN.test(a.name));
    const r = el.getBoundingClientRect();
    const score =
      (hint >= 0 ? 1000 - hint * 50 : 0) +
      (standIn ? -2000 : 0) + // only if nothing else exists
      (el.closest('form') ? 100 : 0) +
      (document.activeElement === el ? 50 : 0) +
      (r.bottom / Math.max(innerHeight, 1)) * 40 + // the composer sits at the bottom
      Math.min(r.width / Math.max(innerWidth, 1), 1) * 20; // and is wide
    if (score > bestScore) [best, bestScore, bestHint] = [el, score, hint];
  }
  for (const el of document.querySelectorAll(`[${TAG}]`)) if (el !== best) el.removeAttribute(TAG);
  if (!best) return (window.__codewebPick = null);
  best.setAttribute(TAG, '');
  const prev = window.__codewebPick;
  if (!prev || prev.el !== best) window.__codewebPick = { el: best, since: Date.now() };
  if (Date.now() - window.__codewebPick.since < settle) return null;
  return bestHint >= 0 ? hints[bestHint] : 'heuristic';
}

let warnedHeuristic = false;

/**
 * Wait for the composer to appear and stop changing; return a Locator for it,
 * or null on timeout. The Locator is only good until the next re-render, so
 * call this again rather than holding on to it.
 */
export async function findComposer(page, { timeout = 20_000, settle = 600 } = {}) {
  const how = await page
    .waitForFunction(pickComposer, { hints: COMPOSER_HINTS, settle }, { timeout, polling: 150 })
    .then((h) => h.jsonValue())
    .catch(() => null);
  if (!how) return null;
  if (how === 'heuristic' && !warnedHeuristic) {
    warnedHeuristic = true;
    console.error(
      yellow('note: none of the known composer selectors matched; found it by shape instead.\n') +
        dim('      It works, but add the new markup to COMPOSER_HINTS in harness.mjs.'),
    );
  }
  return page.locator('[data-codeweb-composer]').first();
}

/**
 * Put text in the composer without submitting it mid-way. If the box is
 * swapped out underneath us (hydration, a model switch, a banner), start over
 * on the new one.
 */
export async function typeInto(page, text) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const box = await findComposer(page, { timeout: attempt ? 10_000 : 30_000 });
    if (!box) throw new Error('could not find the ChatGPT message box on the page');
    try {
      if (await fillBox(page, box, text)) return;
      lastErr = new Error('the message box did not take the text');
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`could not type into the ChatGPT message box: ${lastErr?.message.split('\n')[0]}`);
}

async function fillBox(page, box, text) {
  const T = { timeout: 5_000 };
  const clear = async () => {
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
  };
  // A <textarea> keeps its text in .value; a contenteditable in its DOM.
  // Throws if the box is gone, which sends typeInto round again.
  const current = async () =>
    (await box.evaluate((el) => ('value' in el && typeof el.value === 'string' ? el.value : el.innerText), null, T))
      .replace(/\s+/g, ' ')
      .trim();
  const want = text.replace(/\s+/g, ' ').trim();
  const near = async () => (await current()).length >= want.length * 0.9;

  await box.click(T);
  await clear();

  // 1. A synthetic paste event. ProseMirror handles it like a real one, so
  //    newlines survive — and unlike the real clipboard it needs no OS focus,
  //    which matters because you're usually typing in the terminal.
  await box
    .evaluate((el, t) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, text, T)
    .catch(() => {});
  await page.waitForTimeout(150);
  if (await near()) return true;

  // 2. CDP insertText.
  await clear();
  await page.keyboard.insertText(text);
  await page.waitForTimeout(150);
  if (await near()) return true;

  // 3. Line by line with Shift+Enter. Slow, but it always works.
  await clear();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i) await page.keyboard.press('Shift+Enter');
    if (lines[i]) await page.keyboard.type(lines[i]);
  }
  return near();
}

async function send(page, text) {
  await typeInto(page, text);
  const btn = page.locator(S.send).first();
  if (await btn.isVisible().catch(() => false)) await btn.click();
  else await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
}

/** Press ChatGPT's own Stop, and wait until the composer will take a message again. */
async function stopGenerating(page) {
  const stop = page.locator(S.stop).first();
  if (await stop.isVisible().catch(() => false)) await stop.click({ timeout: 3_000 }).catch(() => {});
  await page
    .waitForFunction(
      (sel) => ![...document.querySelectorAll(sel)].some((e) => e.getBoundingClientRect().width > 0),
      S.stop,
      { timeout: 10_000, polling: 250 },
    )
    .catch(() => {});
}

/** The visible text of the newest assistant turn, '' if there isn't one yet. */
async function lastAssistantText(page) {
  const turns = page.locator(S.assistant);
  const n = await turns.count().catch(() => 0);
  return n ? await turns.last().innerText().catch(() => '') : '';
}

// Runs in the page: what the newest reply looks like right now.
//   busy     — something says it's still going (stop button, turn in progress)
//   finished — something says it's over (the reply's own Copy button, which
//              chatgpt.com only adds at the end; data-final-response; a
//              completed turn state)
//   known    — whether this layout has any finished-marker at all
function replyState(sel) {
  const vis = (e) => !!e && e.getBoundingClientRect().width > 0;
  const replies = [...document.querySelectorAll(sel)];
  const reply = replies.at(-1);
  const stop = [...document.querySelectorAll('[data-testid="stop-button"], button[aria-label*="Stop" i]')].some(vis);
  if (!reply) return { text: '', busy: stop, finished: false, known: false, fresh: false };

  // The reply's own turn: the widest ancestor that holds no other reply.
  let turn = reply;
  for (let a = reply.parentElement, i = 0; a && a !== document.body && i < 10; a = a.parentElement, i++) {
    if (replies.some((r) => r !== reply && !reply.contains(r) && !r.contains(reply) && a.contains(r))) break;
    turn = a;
  }
  const state = (reply.closest('[data-talvt-turn-state]') ?? turn.querySelector('[data-talvt-turn-state]'))
    ?.getAttribute('data-talvt-turn-state');
  // The reply's own Copy button: after it on the page (the user's message has
  // one too, before it) and not a code block's "Copy code".
  const after = (b) => reply.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
  const copy = [...turn.querySelectorAll('button[aria-label], [data-testid*="copy" i]')].some(
    (b) =>
      after(b) &&
      (/^copy( message| response)?$/i.test(b.getAttribute('aria-label') ?? '') || /copy-turn|copy-message/i.test(b.dataset.testid ?? '')),
  );
  const final = reply.matches('[data-final-response]') || !!reply.closest('[data-final-response]') || !!turn.querySelector('[data-final-response]');
  const busy = stop || /progress|streaming|pending/i.test(state ?? '') || !!reply.querySelector('[aria-busy="true"], .result-streaming');
  return {
    text: reply.innerText,
    fresh: !reply.closest('[data-codeweb-seen]'), // not there when we sent
    busy,
    finished: copy || final || state === 'complete',
    known: copy || final || state != null,
  };
}

/**
 * Wait for the turn to finish. Deliberately not counting message nodes: long
 * threads get virtualised, so the count can stay flat or drop while a new reply
 * streams in.
 *
 * A reply is done when the page says so (see replyState) and its text has
 * settled. Silence alone isn't enough: thinking models sit on a placeholder
 * for a long time, so a layout with no finished-marker gets a long quiet
 * period instead of a short one.
 */
let layoutHasMarkers = false;
/** For tests: forget what the last layout taught us. */
export const forgetLayout = () => void (layoutHasMarkers = false);

/** Tag the replies already on the page, so the next one is told apart even if its text is the same. */
async function markReplies(page) {
  await page
    .evaluate((sel) => document.querySelectorAll(sel).forEach((e) => e.setAttribute('data-codeweb-seen', '')), S.assistant)
    .catch(() => {});
}

export async function waitForReply(page, { prevText = '', timeout = 15 * 60_000, settle = 1500, blind = 30_000, reloaded = false, onPoll, signal } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  let stableSince = 0;

  for (;;) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a reply');
    checkStop(signal);
    onPoll?.();
    const st = await page.evaluate(replyState, S.assistant).catch(() => null);
    if (st) {
      if (st.text !== last) [last, stableSince] = [st.text, Date.now()];
      const frozen = Date.now() - stableSince;
      // After a reload every node looks fresh, so only changed text counts.
      const isNew = st.text.trim() && ((st.fresh && !reloaded) || st.text !== prevText);
      if (st.finished) layoutHasMarkers = true;
      if (isNew && !st.busy) {
        if (st.finished && frozen > settle) return;
        if (!st.known && !layoutHasMarkers && frozen > blind) return;
      }
      // Backstop for a busy signal that never clears (a selector that drifted
      // onto something permanent): long silence wins eventually.
      if (isNew && frozen > 4 * blind) return;
    }
    await page.waitForTimeout(400);
  }
}


/**
 * Rebuild the last reply as markdown straight from the DOM. Code comes from the
 * <code> element's text, so its bytes are exact; the fence is widened past any
 * backtick run inside, which keeps a ```patch containing ``` parseable.
 *
 * The Copy button would hand over real markdown, but reading the clipboard
 * needs the browser window to hold OS focus, and the terminal usually has it.
 */
export async function readReply(page) {
  return page.evaluate((sel) => {
    const nodes = document.querySelectorAll(sel);
    const last = nodes[nodes.length - 1];
    if (!last) return '';
    const clone = last.cloneNode(true);
    // pre-wrap matters: innerText runs CSS whitespace processing, which would
    // otherwise collapse the newlines in the fences spliced in below.
    clone.style.cssText = 'position:fixed;left:-99999px;top:0;white-space:pre-wrap';
    // Attach BEFORE touching anything. innerText needs layout, and on a
    // detached node it quietly degrades to textContent — which glues a block's
    // "Bash" header label onto the first line of the command.
    document.body.appendChild(clone);
    try {
      const LABEL = /^[a-z][\w+#.-]{0,15}$/i;
      const PROSE = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, table, hr';
      const langOf = (code) =>
        code?.dataset.language || code?.className.match(/language-([\w-]+)/)?.[1] || '';

      // Code blocks: every <pre>, plus a block-level <code> outside one —
      // late-2026 chatgpt.com renders diffs as div > code[data-language].
      const isBlockCode = (c) =>
        !c.closest('pre') &&
        (c.dataset.language || /language-/.test(c.className) || c.closest('[data-code-block]') || c.textContent.includes('\n'));
      const blocks = [...clone.querySelectorAll('pre'), ...[...clone.querySelectorAll('code')].filter(isBlockCode)];
      // Finished blocks go in after innerText, behind a placeholder: if they
      // went back into the page, its CSS could collapse their leading spaces
      // — and a patch's context lines are nothing but leading spaces.
      const done = [];

      for (const el of blocks) {
        if (!el.isConnected) continue; // already swallowed by a neighbour's wrapper
        for (const junk of el.querySelectorAll('button, [role="button"]')) junk.remove();
        const code = el.tagName === 'CODE' ? el : el.querySelector('code');
        let lang = langOf(code);
        let body;
        if (code) {
          body = code.textContent; // exact bytes, no CSS whitespace processing
        } else {
          // No <code> element: the first rendered line is the language label.
          const lines = el.innerText.split('\n');
          if (lines.length > 1 && LABEL.test(lines[0].trim())) lang ||= lines.shift().trim();
          body = lines.join('\n');
        }
        if (!lang) {
          const head = el.innerText.split('\n')[0].trim();
          if (LABEL.test(head) && !body.startsWith(head)) lang = head;
        }
        // The label may sit in a header beside the block. Climb while the
        // wrapper holds nothing but this block plus a few words of chrome
        // ("Bash", "Copy code"); stop at the first ancestor with real prose, so
        // a paragraph before the block is never mistaken for its label.
        let box = el;
        for (let a = el.parentElement, i = 0; a && a !== clone && i < 8; a = a.parentElement, i++) {
          if (blocks.filter((b) => a.contains(b)).length !== 1) break;
          if ([...a.querySelectorAll(PROSE)].some((p) => !el.contains(p))) break;
          const words = [];
          const walk = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
          for (let n; (n = walk.nextNode()); ) {
            if (el.contains(n) || n.parentElement.closest('button, [role="button"]')) continue;
            const t = n.textContent.trim();
            if (t) words.push(t);
          }
          if (words.join(' ').length > 24) break;
          box = a;
          lang ||= words.find((w) => LABEL.test(w)) ?? '';
        }
        body = body.replace(/\s+$/, '');
        const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
        const fence = '`'.repeat(Math.max(3, longest + 1));
        const md = document.createElement('div');
        md.textContent = `\u0000${done.push(`${fence}${lang.toLowerCase()}\n${body}\n${fence}`) - 1}\u0000`;
        box.replaceWith(md);
      }

      // Things that render but aren't the reply: the screen-reader heading
      // ("ChatGPT said:"), action bars, and whatever the page itself marks as
      // left out of its own Copy.
      for (const el of clone.querySelectorAll(
        '[data-conversation-role], [data-markdown-copy="exclude"], .sr-only, button, [role="button"], [hidden], [aria-hidden="true"]',
      ))
        el.remove();

      // Put back the markdown that rendering turned into styling.
      const prefix = (el, text) => {
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n; (n = walk.nextNode()); ) if (n.textContent.trim()) return void (n.textContent = text + n.textContent.trimStart());
      };
      for (const li of clone.querySelectorAll('li')) {
        const list = li.parentElement;
        const depth = [...clone.querySelectorAll('ul, ol')].filter((l) => l !== list && l.contains(list)).length;
        const n = [...list.children].filter((c) => c.tagName === 'LI').indexOf(li) + Number(list.getAttribute('start') ?? 1);
        prefix(li, '  '.repeat(depth) + (list.tagName === 'OL' ? `${n}. ` : '- '));
      }
      for (const h of clone.querySelectorAll('h1, h2, h3, h4, h5, h6')) prefix(h, '#'.repeat(Number(h.tagName[1])) + ' ');
      for (const c of clone.querySelectorAll('code')) c.textContent = `\`${c.textContent}\``;

      return clone.innerText
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .replace(/[ \t]*\u0000(\d+)\u0000[ \t]*/g, (_, i) => `\n${done[i]}\n`)
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    } finally {
      clone.remove();
    }
  }, S.assistant);
}

const LIMIT_HINTS = [/reached (your|the) .*limit/i, /try again (later|in \d)/i, /upgrade to keep/i];

// The classic first-turn failure: the model reaches for its own sandbox, finds
// nothing, and reports an error instead of writing a block. Correct it itself
// rather than making the user type the same thing every time.
const CONFUSED = [
  /ENOENT|no such file or directory/i,
  /(unable|failed|can'?t|cannot) to? ?(access|open|read|find|locate).{0,40}(workdir|director|path|file)/i,
  /I (don'?t|do not) have (access|the ability)/i,
  /my (sandbox|environment|runtime)/i,
];
const NUDGE =
  'You have no tools here and no sandbox — I run everything on my machine. ' +
  'Reply with an ```sh block and I will paste back its exact output.';

// ── execution ──────────────────────────────────────────────────────────────

async function runActions(actions, { shell, dir, opts, state, signal }) {
  const results = [];
  const stopped = () => {
    if (signal?.aborted) throw new Interrupted(results);
  };
  for (const a of actions) {
    stopped();
    const label = a.kind === 'sh' ? 'sh' : 'patch';
    const preview = a.body.trim();
    console.log(`\n${blue('▶ ' + label)}\n${preview.split('\n').map((l) => '  ' + l).join('\n')}`);

    if (a.kind === 'sh') {
      const { verdict, reason } = screen(a.body);
      if (verdict === 'deny') {
        console.log(red(`  ✗ refused: ${reason}`));
        results.push({ label, code: 1, output: `refused by harness: ${reason}. Do it another way.` });
        continue;
      }
      if (verdict === 'risky') console.log(yellow(`  ! ${reason}`));
    }

    if (!opts.yolo && !state.allowAll) {
      const raw = await ask(dim('  run? [y]es / [n]o / [a]ll / [q]uit: '));
      stopped();
      // Nobody to confirm with means nobody approved it.
      if (raw === null) { state.quit = true; return results; }
      const a2 = raw.trim().toLowerCase();
      if (a2 === 'q') { state.quit = true; return results; }
      if (a2 === 'a') state.allowAll = true;
      else if (a2 && a2 !== 'y') {
        const why = await ask(dim('  tell the model why (optional): '));
        stopped();
        results.push({ label, code: 1, output: why?.trim() || 'skipped by the user' });
        continue;
      }
    }

    if (a.kind === 'patch') {
      const out = formatPatchResults(applyPatch(a.body, dir));
      console.log('  ' + out.split('\n').join('\n  '));
      results.push({ label, code: out.includes('✗') ? 1 : 0, output: out });
      continue;
    }

    const t0 = Date.now();
    // A long install or a browser script prints nothing for a while; show it's alive.
    const tick = setInterval(() => {
      const last = shell.buf.trim().split('\n').pop()?.slice(0, 70) ?? '';
      const line = dim(`  … running ${Math.round((Date.now() - t0) / 1000)}s of ${opts.timeout}s${last ? ` — ${last}` : ''}`);
      // Not over something half-typed; the next line printed redraws it.
      if (process.stdout.isTTY) !rl.line && process.stdout.write(`\r\x1b[2K${line}`);
      else if ((Date.now() - t0) % 30_000 < 5000) console.log(line);
    }, 5000);
    const onStop = () => shell.interrupt?.();
    signal?.addEventListener('abort', onStop);
    const r = await shell.run(a.body, opts.timeout * 1000).finally(() => {
      signal?.removeEventListener('abort', onStop);
      clearInterval(tick);
      if (process.stdout.isTTY && !rl.line) process.stdout.write('\r\x1b[2K');
    });
    const { text, truncated } = squeeze(r.output);
    let note = r.note;
    if (truncated) {
      const file = join('.codeweb', 'out', `${String(++state.outSeq).padStart(3, '0')}.txt`);
      mkdirSync(join(dir, '.codeweb', 'out'), { recursive: true });
      writeFileSync(join(dir, file), r.output);
      note = `(full output: ${file})`;
    }
    console.log(dim(`  ${text.split('\n').length} lines, exit ${r.code}, ${Date.now() - t0}ms`));
    results.push({ label, code: r.code, output: text, note });
    stopped();
  }
  return results;
}

// ── main ───────────────────────────────────────────────────────────────────

/** Point ctx at a browser, a page, and the chat — relaunching if Chrome was closed. */
async function attach(ctx, { context, page }) {
  ctx.context = context;
  ctx.page = page;
  ctx.browserGone = false;
  context.on('close', () => (ctx.browserGone = true));
}

const pageGone = (ctx) => ctx.browserGone || ctx.page.isClosed();

/**
 * If the window (or all of Chrome) was closed, bring it back on the same chat.
 * Returns true if it had to. A chat that never got a /c/ URL — brand new, or
 * temporary — can't be reopened, so ctx.lostThread says the next message must
 * carry the system prompt again.
 */
async function ensurePage(ctx) {
  if (!pageGone(ctx)) return false;
  const url = ctx.chatUrl ?? 'https://chatgpt.com/';
  console.log(
    yellow(`\nThe browser window was closed — ${ctx.chatUrl ? 'reopening the chat' : 'the chat had no saved address, so starting a fresh one'}…`),
  );
  if (!ctx.chatUrl) ctx.lostThread = true;
  if (ctx.browserGone) {
    await attach(ctx, await openChat({ ...ctx.opts, url }));
  } else {
    const page = await ctx.context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    if (!(await findComposer(page, { timeout: 30_000 }))) throw new Error('reopened the browser but found no message box');
    ctx.page = page;
  }
  // Did the chat really come back? A deleted or unreachable chat redirects
  // home or renders empty; then the thread is gone and must be restarted.
  if (ctx.chatUrl) {
    const id = ctx.chatUrl.match(/\/c\/([\w-]+)/)[1];
    const back = await ctx.page
      .waitForFunction(
        ([id, sel]) => location.pathname.includes(id) && document.querySelectorAll(`${sel}, [data-message-author-role="user"], [data-user-message-bubble]`).length > 0,
        [id, S.assistant],
        { timeout: 20_000, polling: 500 },
      )
      .then(() => true)
      .catch(() => false);
    if (!back) {
      console.log(yellow('  …that chat could not be reopened, so starting a fresh one.'));
      ctx.chatUrl = null;
      ctx.lostThread = true;
    }
  }
  return true;
}

/** Note the chat's address once it has one, so a closed window can come back to it. */
function trackChat(ctx) {
  if (pageGone(ctx)) return;
  const url = ctx.page.url();
  if (!reopenable(url)) return;
  ctx.chatUrl = url;
  rememberChat(ctx.dir, url);
}

const firstMessage = (ctx, task) =>
  // Spend tokens here to buy turns: with the small files already inlined, the
  // model can open with a patch instead of a round trip asking to read them.
  `${ctx.systemPrompt}\n\nWORKDIR=${ctx.dir}\n\n${ctx.seed.text}\n\nTASK: ${task}`;

/**
 * Send one message and return the reply, surviving a closed browser window:
 * if the message was already in the chat, wait for its reply on the reopened
 * page; if the chat itself was lost, send it again from the top.
 */
async function exchange(ctx, message, task) {
  let sent = false;
  let reloaded = false;
  let prevText = '';
  for (let attempt = 0; ; attempt++) {
    try {
      if (await ensurePage(ctx)) {
        reloaded = true;
        if (ctx.lostThread) {
          ctx.lostThread = false;
          sent = false;
          message = firstMessage(ctx, task);
        }
      }
      const { page } = ctx;
      if (!sent) {
        prevText = await lastAssistantText(page);
        await markReplies(page);
        ctx.log('user', message);
        await send(page, message);
        sent = true;
        reloaded = false;
        trackChat(ctx);
      }
      // A new chat gets its /c/ address just after the message lands; keep
      // noting it, so a window closed mid-reply can come back to this chat.
      await waitForReply(page, { prevText, reloaded, signal: ctx.signal, onPoll: () => trackChat(ctx) });
      trackChat(ctx);
      return await readReply(page);
    } catch (e) {
      if (e instanceof Interrupted) {
        if (!pageGone(ctx)) await stopGenerating(ctx.page);
        throw e;
      }
      if (!pageGone(ctx) || attempt >= 3) throw e;
      // A send interrupted before the chat got an address never reached it.
      if (sent && !ctx.chatUrl) sent = false;
    } finally {
      if (!pageGone(ctx)) trackChat(ctx);
    }
  }
}

/** Run one task to DONE (or to a stop the user asked for). */
async function runTask(task, ctx) {
  const begin = () => {
    busy = new AbortController();
    ctx.signal = busy.signal;
  };
  begin();
  try {
    await taskLoop(task, ctx, begin);
  } finally {
    busy = null;
    ctx.signal = null;
    if (tty) rl.setPrompt('');
  }
}

/** What the user typed while the model worked, as a paragraph to append. */
const withInterjections = (message) => {
  const said = takeInterjections();
  return said ? `${message}\n\nThe user, while you were working:\n${said}` : message;
};

async function taskLoop(task, ctx, begin) {
  const { opts, state, log } = ctx;

  // Something left over from a task stopped with Esc: what had run, and that
  // the model was cut off. It goes in front of whatever comes next.
  const carry = ctx.carry ? `${ctx.carry}\n\n` : '';
  ctx.carry = '';
  let message;
  if (ctx.bootstrap) {
    message = firstMessage(ctx, task);
    ctx.bootstrap = false;
  } else if (ctx.reseed) {
    message = `${carry}Files changed on disk. Current contents:\n\n${ctx.seed.text}\n\nTASK: ${task}`;
    ctx.reseed = false;
  } else {
    message = `${carry}TASK: ${task}`;
  }

  for (let turn = 1; turn <= opts.maxTurns; turn++) {
    try {
      console.log(dim(`\n· turn ${turn}/${opts.maxTurns} — waiting…`));
      const reply = await exchange(ctx, message, task);
      log('assistant', reply);

      const { prose } = scan(reply);
      if (prose) console.log(`\n${green('◆')} ${prose}`);

      if (LIMIT_HINTS.some((re) => re.test(reply))) {
        if ((await ask(yellow('\nHit a usage limit. Sort it in the browser, then press Enter… '))) === null) return;
        checkStop(ctx.signal);
        continue;
      }

      const actions = parseActions(reply);
      if (!actions.length) {
        // Typed while it worked: that is the next message, whatever it said.
        if (interjections.length) {
          message = takeInterjections();
          continue;
        }
        if (isDone(reply)) return console.log(green('✓ done'));
        if (CONFUSED.some((re) => re.test(reply))) {
          console.log(dim('  (it tried to run that itself — correcting)'));
          message = NUDGE;
          continue;
        }
        // It asked a question. Answering keeps the same task going.
        const answer = (await ask(bold('\nyou> ')))?.trim();
        if (!answer || ctx.signal.aborted) return;
        message = answer;
        continue;
      }
      if (actions.some((a) => !a.closed)) {
        message = withInterjections('Your last block was cut off mid-stream. Resend it complete.');
        continue;
      }

      const results = await runActions(actions, ctx);
      if (state.quit) {
        state.quit = false;
        return console.log(yellow('stopped'));
      }
      message = formatResults(results);
      if (isDone(reply) && !interjections.length) return console.log(green('✓ done (ran its final blocks first)'));
      message = withInterjections(message);
    } catch (e) {
      if (!(e instanceof Interrupted)) throw e;
      console.log(yellow('⏹ stopped'));
      const ran = e.results.length ? `${formatResults(e.results)}\n\n` : '';
      const said = takeInterjections();
      if (!said) {
        ctx.carry = `${ran}(I stopped you there.)`;
        return;
      }
      // Stopped to say something: say it now, and carry on with the task.
      console.log(dim(`  sending: ${said.split('\n')[0].slice(0, 70)}`));
      message = `${ran}I stopped you there. ${said}`;
      begin();
    }
  }
  console.log(yellow(`stopped at the ${opts.maxTurns}-turn limit — say "continue" to carry on`));
}

const COMMANDS = `  /new       start a fresh thread (re-sends the prompt and re-seeds)
  /reseed    re-inline the files, after editing them yourself
  /yolo      toggle the confirmation prompts
  /files     show what seeding would send right now
  /exit      quit (Ctrl-D works too)`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    rl.close();
    return;
  }

  if (opts.askDir) {
    for (;;) {
      const answer = await ask(bold('Which project folder should codeweb work in? '));
      if (answer === null) throw new Error('no project folder given — run: npm start ~/path/to/project');
      const typed = answer.trim().replace(/^['"]|['"]$/g, '').replace(/^~(?=$|\/)/, homedir());
      const d = resolve(process.env.INIT_CWD || process.cwd(), typed || '.');
      if (statSync(d, { throwIfNoEntry: false })?.isDirectory()) {
        opts.dir = d;
        break;
      }
      console.log(red(`not a folder: ${d}`));
    }
  }

  const dir = opts.dir;
  mkdirSync(join(dir, '.codeweb'), { recursive: true });
  const logFile = join(dir, '.codeweb', 'transcript.jsonl');
  const log = (role, text) =>
    appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), role, text }) + '\n');

  let resumed = false;
  if (opts.resume) {
    const prev = readState()[dir];
    if (opts.url !== 'https://chatgpt.com/') {
      resumed = true; // an explicit --url is the thread to continue
    } else if (prev) {
      opts.url = prev;
      resumed = true;
    } else {
      console.log(yellow('no chat recorded for this directory — starting a fresh one'));
    }
  }

  const ctx = {
    dir,
    opts,
    log,
    shell: new Shell(dir, {
      timeoutMs: opts.timeout * 1000,
      // `browse` (bin/browse) drives a shared Chrome window; see lib/drive.mjs.
      env: { PATH: `${join(HERE, 'bin')}${delimiter}${process.env.PATH}`, CODEWEB_CHANNEL: opts.channel },
    }).start(),
    state: { allowAll: false, quit: false, outSeq: 0 },
    systemPrompt: readFileSync(join(HERE, 'prompt.md'), 'utf8').trim(),
    seed: buildSeed(dir, { bytes: opts.seed }),
    bootstrap: !resumed,
    reseed: false,
    carry: '',
    signal: null,
  };

  await attach(ctx, await openChat(opts));
  if (reopenable(opts.url)) ctx.chatUrl = opts.url;

  const kb = (s) => `${(Buffer.byteLength(s) / 1024).toFixed(1)}KB`;
  console.log(`
${bold('codeweb')}
  ${dim('dir   ')} ${dir}
  ${dim('chat  ')} ${resumed ? 'resumed' : 'new thread'}
  ${dim('files ')} ${
    resumed
      ? `${ctx.seed.listed} in the tree (the thread already has them — /reseed if they changed)`
      : `${ctx.seed.inlined.length}/${ctx.seed.listed} inlined (${kb(ctx.seed.text)})`
  }${
    opts.yolo ? `\n  ${dim('mode  ')} ${yellow('yolo — no confirmations')}` : ''
  }

${dim('Type a task. /help for commands.')}${
    tty ? `\n${dim('While it works, type to queue a message for its next turn; Esc stops it.')}` : ''
  }`);

  try {
    // A task on the command line runs first; piped stdin means run it and leave.
    if (opts.task) {
      await runTask(opts.task, ctx);
      if (!process.stdin.isTTY) return;
    }

    for (;;) {
      // Typed during the last task but never sent: it's the next task.
      const left = takeInterjections();
      if (left) console.log(`\n${bold('>')} ${left}`);
      const line = left || (await ask(`\n${bold('>')} `));
      if (line === null) break; // Ctrl-D
      const task = line.trim();
      if (!task) continue;

      if (task.startsWith('/')) {
        const [cmd, ...rest] = task.slice(1).split(/\s+/);
        if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') break;
        else if (cmd === 'help' || cmd === '?') console.log(COMMANDS);
        else if (cmd === 'yolo') {
          opts.yolo = !opts.yolo;
          console.log(opts.yolo ? yellow('confirmations off') : green('confirmations on'));
        } else if (cmd === 'reseed' || cmd === 'files') {
          ctx.seed = buildSeed(dir, { bytes: opts.seed });
          console.log(
            dim(`${ctx.seed.inlined.length}/${ctx.seed.listed} files (${kb(ctx.seed.text)}): `) +
              ctx.seed.inlined.join(' '),
          );
          if (cmd === 'reseed') ctx.reseed = true;
        } else if (cmd === 'new') {
          await ensurePage(ctx);
          await ctx.page.goto('https://chatgpt.com/', { waitUntil: 'domcontentloaded' });
          if (!(await findComposer(ctx.page, { timeout: 30_000 }))) throw new Error('no message box after /new');
          ctx.chatUrl = null;
          ctx.lostThread = false;
          ctx.seed = buildSeed(dir, { bytes: opts.seed });
          ctx.bootstrap = true;
          ctx.carry = '';
          ctx.state.allowAll = false;
          console.log(green('fresh thread'));
        } else console.log(red(`unknown command /${cmd}${rest.length ? ' …' : ''}`) + `\n${COMMANDS}`);
        continue;
      }

      await runTask(task, ctx);
    }
  } finally {
    ctx.shell.close();
    closeBrowser();
    console.log(dim(`\ntranscript: ${logFile}`));
    await ctx.context?.close().catch(() => {});
    rl.close();
  }
}

// Importable for tests; only the CLI entry point runs the loop.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // Errors we raise on purpose already say what to do; a trace only helps for bugs.
    console.error(red(`\n${process.env.CODEWEB_DEBUG ? e.stack : e.message}`));
    if (!process.env.CODEWEB_DEBUG) console.error(dim('(set CODEWEB_DEBUG=1 for the stack trace)'));
    rl.close();
    process.exit(1);
  });
} else {
  rl.close();
}
