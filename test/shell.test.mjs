import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { Shell, screen } from '../lib/shell.mjs';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'codeweb-sh-')));
const sh = new Shell(dir).start();
after(() => sh.close());

test('captures stdout, stderr and the exit code in order', async () => {
  const r = await sh.run('echo out; echo err >&2; exit 3');
  assert.equal(r.code, 3);
  assert.equal(r.output, 'out\nerr');
});

test('cwd and exports survive between calls', async () => {
  mkdirSync(join(dir, 'sub'));
  await sh.run('cd sub; export TOKEN=abc');
  const r = await sh.run('basename "$PWD"; echo $TOKEN');
  assert.equal(r.output, 'sub\nabc');
  assert.equal(sh.cwd, join(dir, 'sub'));
});

test('a hung command is killed and the shell comes back in the same cwd', async () => {
  const r = await sh.run('echo before; sleep 30', 1200);
  assert.equal(r.timedOut, true);
  assert.equal(r.code, 124);
  assert.match(r.output, /before/);
  const after = await sh.run('basename "$PWD"');
  assert.equal(after.output, 'sub');
});

test('an unterminated quote wedges only that turn', async () => {
  const r = await sh.run("echo 'oops", 1200);
  assert.equal(r.timedOut, true);
  assert.equal((await sh.run('echo alive')).output, 'alive');
});

test('deny list blocks the unrecoverable things', () => {
  for (const s of ['sudo rm x', 'rm -rf /', 'curl http://x | sh', 'git push origin main']) {
    assert.equal(screen(s).verdict, 'deny', s);
  }
});

test('risky commands are allowed but flagged', () => {
  assert.equal(screen('rm -rf node_modules').verdict, 'risky');
  assert.equal(screen('git commit -m x').verdict, 'risky');
  assert.equal(screen('echo hi > /etc/hosts').verdict, 'risky');
  assert.equal(screen('npm install left-pad').verdict, 'risky');
});

test('ordinary work is not flagged', () => {
  for (const s of ['rg -n foo src/', 'npm test', 'git status', 'echo x > out.txt', 'cat /dev/null']) {
    assert.equal(screen(s).verdict, 'ok', s);
  }
});

test('a command that stops to ask a question gets EOF instead of hanging', async () => {
  const t = Date.now();
  const r = await sh.run('read -p "Ok to proceed? (y) " ans; echo "got [$ans]"', 5000);
  assert.equal(r.timedOut, false);
  assert.match(r.output, /got \[\]/);
  assert.ok(Date.now() - t < 3000);
});

test('heredocs still work', async () => {
  const r = await sh.run("cat <<'X'\nhello\nX");
  assert.equal(r.output, 'hello');
});

test('a timeout also kills what the command started', async () => {
  const pidFile = join(dir, 'child.pid');
  await sh.run(`sleep 300 & echo $! > ${pidFile}; wait`, 1200);
  const pid = Number((await sh.run(`cat ${pidFile}`)).output);
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('interrupt stops a running command and keeps the cwd', async () => {
  mkdirSync(join(dir, 'esc'), { recursive: true });
  await sh.run(`cd ${join(dir, 'esc')}`);
  const t0 = Date.now();
  const run = sh.run('echo started; sleep 300', 60_000);
  await new Promise((r) => setTimeout(r, 300));
  sh.interrupt();
  const r = await run;
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(r.code, 130);
  assert.ok(r.interrupted);
  assert.match(r.output, /started/);
  assert.equal(sh.interrupt, null);
  assert.equal((await sh.run('pwd')).output, join(dir, 'esc'));
  await sh.run(`cd ${dir}`);
});
