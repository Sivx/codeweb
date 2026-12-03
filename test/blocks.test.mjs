import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scan, parseActions, isDone, squeeze, formatResults } from '../lib/blocks.mjs';

test('parses shell and patch blocks in order', () => {
  const md = [
    'Looking now.',
    '```sh',
    'rg -n foo',
    '```',
    'then',
    '```patch',
    '*** Begin Patch',
    '*** Delete File: a.txt',
    '*** End Patch',
    '```',
  ].join('\n');
  const a = parseActions(md);
  assert.equal(a.length, 2);
  assert.deepEqual(a.map((x) => x.kind), ['sh', 'patch']);
  assert.equal(a[0].body, 'rg -n foo');
  assert.equal(scan(md).prose, 'Looking now.\nthen');
});

test('four-backtick fence can contain a three-backtick fence', () => {
  const md = '````patch\n*** Begin Patch\n+```\n*** End Patch\n````';
  const a = parseActions(md);
  assert.equal(a.length, 1);
  assert.ok(a[0].body.includes('+```'));
});

test('indented fences inside list items keep their body', () => {
  const md = '1. run this:\n\n   ```sh\n   echo hi\n   ```\n';
  assert.equal(parseActions(md)[0].body, 'echo hi');
});

test('unfenced patch envelope is still recognised', () => {
  const md = '```\n*** Begin Patch\n*** Delete File: x\n*** End Patch\n```';
  assert.equal(parseActions(md)[0].kind, 'patch');
});

test('unclosed fence is flagged, not silently dropped', () => {
  const a = parseActions('```sh\necho par');
  assert.equal(a[0].closed, false);
});

test('DONE only counts outside code blocks', () => {
  assert.ok(isDone('DONE'));
  assert.ok(isDone('All tests pass.\n\nDONE'));
  assert.ok(!isDone('```sh\necho DONE\n```'));
  assert.ok(!isDone('I will say DONE when finished'));
});

test('squeeze strips ANSI and keeps head plus tail', () => {
  const noisy = '\x1b[32mok\x1b[0m   \nline2';
  assert.equal(squeeze(noisy).text, 'ok\nline2');

  const long = Array.from({ length: 500 }, (_, i) => `L${i}`).join('\n');
  const { text, truncated } = squeeze(long);
  assert.ok(truncated);
  assert.ok(text.startsWith('L0\n'));
  assert.ok(text.includes('380 lines elided'));
  assert.ok(text.endsWith('L499'));
});

test('squeeze caps bytes even when line count is fine', () => {
  const wide = 'x'.repeat(9000);
  const { text, truncated } = squeeze(wide);
  assert.ok(truncated);
  assert.ok(text.length < 4100);
});

test('silent success costs one short line', () => {
  const msg = formatResults([{ label: 'sh', code: 0, output: '' }]);
  assert.equal(msg, '[1] sh\nok');
});

test('failures lead with the exit code', () => {
  const msg = formatResults([{ label: 'sh', code: 2, output: 'boom', note: '(full: x.txt)' }]);
  assert.equal(msg, '[1] sh (exit 2)\nboom\n(full: x.txt)');
});
