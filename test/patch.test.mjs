import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch, applyHunks, parsePatch } from '../lib/patch.mjs';

const fresh = (files = {}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codeweb-p-')));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
};
const wrap = (...body) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');

test('adds, updates, moves and deletes in one patch', () => {
  const dir = fresh({ 'a.js': 'const x = 1;\nconst y = 2;\n', 'gone.js': 'bye\n' });
  const res = applyPatch(
    wrap(
      '*** Add File: sub/new.js',
      '+export const n = 1;',
      '*** Update File: a.js',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 3;',
      '*** Move to: b.js',
      '*** Delete File: gone.js',
    ),
    dir,
  );
  assert.deepEqual(res.map((r) => r.ok), [true, true, true]);
  assert.equal(readFileSync(join(dir, 'sub/new.js'), 'utf8'), 'export const n = 1;\n');
  assert.equal(readFileSync(join(dir, 'b.js'), 'utf8'), 'const x = 1;\nconst y = 3;\n');
  assert.ok(!existsSync(join(dir, 'a.js')));
  assert.ok(!existsSync(join(dir, 'gone.js')));
});

test('an @@ anchor disambiguates repeated context', () => {
  const dir = fresh({
    'm.py': 'def a():\n    return 0\n\ndef b():\n    return 0\n',
  });
  const res = applyPatch(
    wrap('*** Update File: m.py', '@@ def b():', '-    return 0', '+    return 9'),
    dir,
  );
  assert.equal(res[0].ok, true, res[0].error);
  assert.equal(readFileSync(join(dir, 'm.py'), 'utf8'), 'def a():\n    return 0\n\ndef b():\n    return 9\n');
});

test('trailing-whitespace drift still matches', () => {
  const dir = fresh({ 'w.txt': 'alpha   \nbeta\n' });
  const res = applyPatch(wrap('*** Update File: w.txt', ' alpha', '-beta', '+gamma'), dir);
  assert.equal(res[0].ok, true, res[0].error);
  assert.equal(readFileSync(join(dir, 'w.txt'), 'utf8'), 'alpha   \ngamma\n');
});

test('multiple hunks apply in order without offset drift', () => {
  const dir = fresh({ 'n.txt': ['1', '2', '3', '4', '5', '6'].join('\n') + '\n' });
  const res = applyPatch(
    wrap('*** Update File: n.txt', '@@', ' 1', '-2', '+two', '+extra', '@@', ' 5', '-6', '+six'),
    dir,
  );
  assert.equal(res[0].ok, true, res[0].error);
  assert.equal(readFileSync(join(dir, 'n.txt'), 'utf8'), '1\ntwo\nextra\n3\n4\n5\nsix\n');
});

test('a failed hunk leaves the file untouched', () => {
  const dir = fresh({ 'a.txt': 'one\ntwo\n' });
  const res = applyPatch(wrap('*** Update File: a.txt', '-nope', '+yes'), dir);
  assert.equal(res[0].ok, false);
  assert.match(res[0].error, /context not found/);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\ntwo\n');
});

test('paths cannot escape the working directory', () => {
  const dir = fresh();
  for (const p of ['../evil.txt', '/etc/hosts']) {
    const res = applyPatch(wrap(`*** Add File: ${p}`, '+x'), dir);
    assert.equal(res[0].ok, false);
    assert.match(res[0].error, /escapes|absolute/);
  }
});

test('unified diff gets a message the model can act on', () => {
  const res = applyPatch('--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\n', fresh());
  assert.equal(res[0].ok, false);
  assert.match(res[0].error, /unified diff is not supported/);
});

test('add refuses to clobber, update refuses to invent', () => {
  const dir = fresh({ 'here.txt': 'x\n' });
  assert.match(applyPatch(wrap('*** Add File: here.txt', '+y'), dir)[0].error, /already exists/);
  assert.match(applyPatch(wrap('*** Update File: nope.txt', '-a', '+b'), dir)[0].error, /does not exist/);
});

test('CRLF files keep their line endings', () => {
  const dir = fresh({ 'c.txt': 'a\r\nb\r\n' });
  applyPatch(wrap('*** Update File: c.txt', ' a', '-b', '+c'), dir);
  assert.equal(readFileSync(join(dir, 'c.txt'), 'utf8'), 'a\r\nc\r\n');
});

test('blank context lines may arrive without their leading space', () => {
  const before = 'head\n\ntail\n';
  const out = applyHunks(before, [{ anchor: '', lines: [' head', '', '-tail', '+TAIL'] }]);
  assert.equal(out, 'head\n\nTAIL\n');
});

test('a patch with no operations is reported, not silently ignored', () => {
  assert.throws(() => parsePatch('*** Begin Patch\n*** End Patch'), /no file operations/);
});
