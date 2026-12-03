// `browse` against a local page in a headless window of the installed Chrome.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'codeweb-drive-'));
process.env.CODEWEB_HOME = home;
process.env.CODEWEB_DRIVE_HEADLESS = '1';
const { browse, closeBrowser } = await import('../lib/drive.mjs');
after(() => closeBrowser());

const page = (name, body) => {
  const f = join(home, name);
  writeFileSync(f, `<!doctype html><title>${name}</title><body>${body}</body>`);
  return pathToFileURL(f).href;
};
const second = page('story.html', '<main><h1>The story</h1><p>It happened.</p></main>');
const first = page(
  'front.html',
  `<h1>Front page</h1><a href="${second}">Big news</a><button style="display:none">hidden</button>
   <input placeholder="Search" id="q"><button onclick="document.title='hi '+q.value">Go</button>`,
);

test('look numbers the visible controls; type and click use the numbers', async () => {
  const out = await browse(['go', first]);
  assert.match(out, /title: front\.html/);
  assert.match(out, /# Front page/);
  assert.match(out, /\[1\] link "Big news"/);
  assert.match(out, /\[2\] textbox "Search"/);
  assert.match(out, /\[3\] button "Go"/);
  assert.doesNotMatch(out, /hidden/);
  await browse(['type', '2', 'cats']);
  await browse(['click', '3']);
  assert.equal(await browse(['js', 'return await page.title()']), 'hi cats');
});

test('the window survives between calls; click, text and back', async () => {
  assert.match(await browse(['click', 'Big news']), /title: story\.html/);
  assert.match(await browse(['text']), /The story\n+It happened\./);
  assert.match(await browse(['back']), /title: front\.html/);
  const shot = join(home, 'shot.png');
  await browse(['shot', shot]);
  assert.ok(existsSync(shot));
});

test('a stale number says to look again', async () => {
  await assert.rejects(browse(['click', '99']), /run `browse look` again/);
});
