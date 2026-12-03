import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../harness.mjs';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codeweb-args-')));

test('a leading directory becomes the workdir', () => {
  const o = parseArgs([dir, 'fix', 'the', 'parser']);
  assert.equal(o.dir, dir);
  assert.equal(o.task, 'fix the parser');
});

test('with no directory the task keeps every word', () => {
  const o = parseArgs(['make', 'the', 'tests', 'pass']);
  assert.equal(o.dir, process.cwd());
  assert.equal(o.task, 'make the tests pass');
});

test('slash flags work like dash flags', () => {
  assert.equal(parseArgs(['/yolo']).yolo, true);
  assert.equal(parseArgs(['--yolo']).yolo, true);
  assert.equal(parseArgs(['-y']).yolo, true);
  assert.equal(parseArgs(['/resume']).resume, true);
});

test('a real path starting with a slash is never mistaken for a flag', () => {
  assert.equal(parseArgs([dir, '/yolo']).dir, dir);
  assert.equal(parseArgs([dir, '/yolo']).yolo, true);
});

test('directory and task can be given in either style', () => {
  assert.equal(parseArgs(['-C', dir, 'go']).dir, dir);
  assert.equal(parseArgs([dir, 'go']).task, 'go');
});

test('a tilde path is expanded', () => {
  assert.equal(parseArgs(['--dir', '~/somewhere']).dir, join(homedir(), 'somewhere'));
});

test('numeric options still parse', () => {
  const o = parseArgs([dir, '--max-turns', '5', '--seed', '0', '--timeout', '10']);
  assert.equal(o.maxTurns, 5);
  assert.equal(o.seed, 0);
  assert.equal(o.timeout, 10);
});

// `npm start` runs from the codeweb folder; npm puts where you typed it in INIT_CWD.
const npm = (extra = {}) => ({ npm_lifecycle_event: 'start', INIT_CWD: dir, ...extra });

test('under npm start, paths resolve from where you typed the command', () => {
  assert.equal(parseArgs([], npm()).dir, dir);
  assert.equal(parseArgs(['.'], npm()).dir, dir);
  assert.equal(parseArgs([], npm()).askDir, false);
});

test('npm start --yolo works even though npm swallows the flag', () => {
  assert.equal(parseArgs([], npm({ npm_config_yolo: 'true' })).yolo, true);
  assert.equal(parseArgs(['/yolo'], npm()).yolo, true);
  // Outside npm, a stray env var is not a flag.
  assert.equal(parseArgs([], { npm_config_yolo: 'true' }).yolo, false);
});

test('plain npm start inside the codeweb folder asks for a project', () => {
  const here = realpathSync(join(import.meta.dirname, '..'));
  assert.equal(parseArgs([], npm({ INIT_CWD: here })).askDir, true);
  assert.equal(parseArgs([dir], npm({ INIT_CWD: here })).askDir, false);
  assert.equal(parseArgs(['-C', dir], npm({ INIT_CWD: here })).askDir, false);
});
