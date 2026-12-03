// The browser layer, against a fixture that mimics chatgpt.com's DOM.
// Needs a real browser; skipped when none is installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { typeInto, readReply, findComposer, networkReply } from '../harness.mjs';
import { installTap } from '../lib/stream.mjs';
import { readFileSync } from 'node:fs';
import { parseActions, isDone, scan } from '../lib/blocks.mjs';

const FIXTURE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'fixture.html')).href;

let browser, page;
before(async () => {
  for (const opts of [{ channel: 'chrome' }, {}]) {
    try {
      browser = await chromium.launch(opts);
      break;
    } catch {}
  }
  if (!browser) return;
  page = await browser.newPage();
  await page.goto(FIXTURE);
});
after(async () => browser?.close());

// Checked inside each test: `skip` in the options object would be evaluated
// while the file is still loading, before `before` has run.
const noBrowser = (t) => (browser ? false : (t.skip('no browser available'), true));

test('a multi-line message lands in the composer intact', async (t) => {
  if (noBrowser(t)) return;
  const msg = 'line one\n\n```sh\nnpm test\n```\n\nlast line';
  await typeInto(page, msg);
  // The editor stores one <p> per line, so innerText pads the gaps; what
  // matters is that every line survived, in order, byte for byte.
  const got = await page.locator('#prompt-textarea').innerText();
  const lines = (s) => s.split('\n').filter((l) => l.trim());
  assert.deepEqual(lines(got), lines(msg));
});

test('typing twice replaces rather than appends', async (t) => {
  if (noBrowser(t)) return;
  await typeInto(page, 'first');
  await typeInto(page, 'second');
  assert.equal((await page.locator('#prompt-textarea').innerText()).trim(), 'second');
});

test('a reply is rebuilt from the DOM with its code blocks exact', async (t) => {
  if (noBrowser(t)) return;
  const md = await readReply(page);
  const actions = parseActions(md);

  assert.deepEqual(actions.map((a) => a.kind), ['patch', 'sh']);
  // The patch contains bare ``` lines; the fence must have widened past them.
  assert.match(actions[0].body, /^\*\*\* Begin Patch$/m);
  assert.match(actions[0].body, /^-```$/m);
  assert.match(actions[0].body, /^\+```js$/m);
  assert.equal(actions[1].body, 'npm test\ngit status');

  assert.equal(scan(md).prose.split('\n')[0], 'Bumping the port, then checking.');
  assert.ok(isDone(md));
});

// Upgrade-proofing: ChatGPT renames things. Each page below is markup the
// harness has never been told about; the text must still land in the real box.
const PASTE_HANDLER = `<script>
  for (const box of document.querySelectorAll('[contenteditable]')) box.addEventListener('paste', (e) => {
    e.preventDefault();
    box.replaceChildren(...e.clipboardData.getData('text/plain').split('\\n').map((l) => {
      const p = document.createElement('p'); p.textContent = l; return p; }));
  });
</script>`;

const LAYOUTS = {
  'ProseMirror without the old id, beside a hidden fallback textarea': `
    <form><textarea id="prompt-textarea" style="display:none"></textarea>
    <div class="ProseMirror" contenteditable="true" id="target"></div></form>`,
  'renamed everything: a bare contenteditable in a form at the bottom': `
    <main style="height:80vh"><input type="search" placeholder="Search chats" style="width:300px"></main>
    <form><div class="x9f2" contenteditable="true" id="target" style="width:90vw;min-height:24px"></div></form>`,
  'a plain textarea, with an edit-message box in the thread as a decoy': `
    <div data-message-author-role="user"><textarea style="width:80vw;height:60px"></textarea></div>
    <div style="height:60vh"></div>
    <div><textarea id="target" style="width:80vw;height:40px"></textarea></div>`,
  'role=textbox with a nested editable inside, and a disabled box': `
    <textarea disabled style="width:80vw"></textarea>
    <div style="height:60vh"></div>
    <div role="textbox" contenteditable="true" id="target" style="width:80vw;min-height:24px"><span contenteditable="true">x</span></div>`,
};

for (const [name, html] of Object.entries(LAYOUTS)) {
  test(`composer found: ${name}`, async (t) => {
    if (noBrowser(t)) return;
    const p = await browser.newPage();
    try {
      await p.setContent(`<!doctype html><body style="margin:0">${html}${PASTE_HANDLER}</body>`);
      await typeInto(p, 'hello\nworld');
      const target = p.locator('#target');
      const got = await target.evaluate((el) => ('value' in el && el.tagName === 'TEXTAREA' ? el.value : el.innerText));
      assert.deepEqual(got.split('\n').filter((l) => l.trim()), ['hello', 'world']);
    } finally {
      await p.close();
    }
  });
}

test('no composer at all fails fast with a clear error', async (t) => {
  if (noBrowser(t)) return;
  const p = await browser.newPage();
  try {
    await p.setContent('<p>logged out</p>');
    assert.equal(await findComposer(p, { timeout: 500 }), null);
  } finally {
    await p.close();
  }
});

test('a stand-in box swapped out on hydration is not the one typed into', async (t) => {
  if (noBrowser(t)) return;
  const p = await browser.newPage();
  try {
    await p.setContent(`<!doctype html><body><form id="f">
      <textarea id="pending-home-input" data-pending-input-initialized="true" style="width:80vw"></textarea></form>
      <script>
        setTimeout(() => {
          const real = document.createElement('div');
          real.contentEditable = 'true'; real.className = 'ProseMirror'; real.id = 'target';
          real.style.cssText = 'width:80vw;min-height:24px';
          real.addEventListener('paste', (e) => { e.preventDefault();
            real.replaceChildren(...e.clipboardData.getData('text/plain').split('\\n').map((l) => {
              const q = document.createElement('p'); q.textContent = l; return q; })); });
          document.getElementById('f').replaceChildren(real);
        }, 400);
      </script></body>`);
    await typeInto(p, 'hello\nworld');
    const got = await p.locator('#target').innerText();
    assert.deepEqual(got.split('\n').filter((l) => l.trim()), ['hello', 'world']);
  } finally {
    await p.close();
  }
});

test('a box replaced mid-typing is retried on the new one', async (t) => {
  if (noBrowser(t)) return;
  const p = await browser.newPage();
  try {
    // The first box disappears the moment it is clicked, like a re-render.
    await p.setContent(`<!doctype html><body><form id="f">
      <textarea id="first" style="width:80vw"></textarea></form>
      <script>
        document.getElementById('first').addEventListener('focus', () => setTimeout(() => {
          const t = document.createElement('textarea'); t.id = 'target'; t.style.width = '80vw';
          document.getElementById('f').replaceChildren(t);
        }, 0), { once: true });
      </script></body>`);
    await typeInto(p, 'hello world');
    assert.equal(await p.locator('#target').inputValue(), 'hello world');
  } finally {
    await p.close();
  }
});

test('late-2026 reply markup: label in a header beside the <pre>', async (t) => {
  if (noBrowser(t)) return;
  const p = await browser.newPage();
  try {
    // Trimmed from live chatgpt.com, December 2026.
    await p.setContent(`<!doctype html><body>
      <div data-chatgpt-assistant-response="" data-final-response="">
        <div data-markdown-text-style="assistant-message">
          <p>Running</p>
          <div data-chatgpt-copy-code="npm test"><div data-code-block="true">
            <div data-markdown-copy="exclude" contenteditable="false"><svg></svg><div>Bash</div>
              <div><div role="presentation"><button aria-label="Enable word wrap"></button><button aria-label="Copy code"></button></div></div></div>
            <div><div><div dir="ltr"><div><pre><code><span>npm test</span>
<span>git status</span></code></pre></div></div></div>
            <button aria-hidden="true" aria-label="Scroll to bottom" tabindex="-1"><span></span></button></div>
          </div></div>
          <p>DONE</p>
        </div>
      </div></body>`);
    const md = await readReply(p);
    const actions = parseActions(md);
    assert.deepEqual(actions.map((a) => [a.kind, a.body]), [['sh', 'npm test\ngit status']]);
    assert.doesNotMatch(md, /Bash/);
    assert.equal(md.trim().split('\n')[0], 'Running');
    assert.ok(isDone(md));
  } finally {
    await p.close();
  }
});

test('the network tap copies the reply stream without disturbing the page', async (t) => {
  if (noBrowser(t)) return;
  const sse = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'stream-live.sse'), 'utf8');
  const p = await browser.newPage();
  try {
    await p.addInitScript(installTap);
    await p.route('https://chatgpt.test/', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><p>app</p>' }));
    await p.route('https://chatgpt.test/backend-api/f/conversation', (r) =>
      r.fulfill({ contentType: 'text/event-stream; charset=utf-8', body: sse }),
    );
    await p.goto('https://chatgpt.test/');
    assert.equal(await networkReply(p, 0), null);
    // The page's own code consumes the stream, as chatgpt.com does.
    const pageGot = await p.evaluate(async () => {
      const res = await fetch('/backend-api/f/conversation', { method: 'POST', body: '{}' });
      return { text: await res.text(), url: res.url, type: res.headers.get('content-type') };
    });
    assert.equal(pageGot.text, sse);
    assert.equal(pageGot.url, 'https://chatgpt.test/backend-api/f/conversation');
    await p.waitForFunction(() => window.__codeweb.streams.at(-1)?.closed);
    const r = await networkReply(p, 0);
    assert.equal(r.done, true);
    assert.match(r.text, /^Here is the requested format\.[\s\S]*````patch\n```\n````[\s\S]*DONE$/);
    // A mark taken now hides that stream from the next turn.
    assert.equal(await networkReply(p, await p.evaluate(() => window.__codeweb.count)), null);
  } finally {
    await p.close();
  }
});
