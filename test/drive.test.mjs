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

test('query numbers selector matches; click and type take CSS selectors', async () => {
  await browse(['go', first]);
  const q = await browse(['query', 'a']);
  assert.match(q, /^1 match\n\[1\] <a> Big news → file:/);
  assert.match(await browse(['query', '#q', 'placeholder']), /\[1\] <input> {2}→ Search|\[1\] <input> → Search/);
  await browse(['type', '#q', 'dogs']);
  await browse(['click', 'button:has-text("Go")']);
  assert.equal(await browse(['js', 'return await page.title()']), 'hi dogs');
  await browse(['query', 'a']);
  assert.match(await browse(['click', '1']), /title: story\.html/);
  assert.match(await browse(['query', '.nope']), /no matches/);
});

test('pick: the clicked element comes back with a selector and becomes $0', async () => {
  await browse(['go', first]);
  // Stand in for the user: click the Search box while pick is waiting.
  const picking = browse(['pick', '20']);
  await new Promise((r) => setTimeout(r, 1500));
  await browse(['js', 'const b = await page.locator("#q").boundingBox(); await page.mouse.move(b.x + 5, b.y + 5); await page.mouse.click(b.x + 5, b.y + 5);']);
  const out = await picking;
  assert.match(out, /picked <input>/);
  assert.match(out, /selector: #q/);
  assert.match(out, /placeholder="Search"/);
  await browse(['type', '$0', 'birds']);
  assert.equal(await browse(['js', 'return await $0.inputValue()']), 'birds');
});
