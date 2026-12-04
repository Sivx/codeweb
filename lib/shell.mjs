// A persistent bash the model can keep talking to, plus the guardrails.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

/** Refused outright — never run, whatever the flags say. */
const DENY = [
  [/\bsudo\b/, 'sudo'],
  [/\brm\s+(-[a-zA-Z]*\s+)*(-[a-zA-Z]*[rR][a-zA-Z]*)\s+(-[a-zA-Z]+\s+)*(\/|~|\$HOME)\s*$/m, 'rm -rf of / or ~'],
  [/\bmkfs\b|\bdiskutil\s+erase|\bdd\s+[^\n]*of=\/dev\//, 'disk destruction'],
  [/:\(\)\s*\{\s*:\|:&\s*\}/, 'fork bomb'],
  [/\b(shutdown|reboot|halt)\b/, 'power control'],
  [/\bcurl\b[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b|\bwget\b[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/, 'pipe-to-shell'],
  [/\bgit\s+push\b/, 'git push'],
  [/\bnpm\s+publish\b|\byarn\s+publish\b|\bpnpm\s+publish\b/, 'package publish'],
  [/\bhistory\s+-c\b|\bshred\b/, 'history/evidence wipe'],
];

/** Allowed, but always confirmed by a human even with --yolo. */
const RISKY = [
  [/\brm\s+-[a-zA-Z]*[rRf]/, 'recursive/forced delete'],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--\s|restore\b)/, 'discards working-tree changes'],
  [/\bgit\s+(commit|merge|rebase|cherry-pick|tag)\b/, 'rewrites git state'],
  [/\bbrew\b|\bdefaults\s+write\b|\blaunchctl\b|\bchmod\s+-R\b|\bchown\b/, 'touches the machine, not the project'],
  [/(^|[^>])>\s*\/(?!tmp\/|dev\/null)/m, 'writes outside the working directory'],
  [/\b(npm|pnpm|yarn)\s+(i|install|add)\b|\bpip3?\s+install\b/, 'installs dependencies'],
];

/** @returns {{verdict:'deny'|'risky'|'ok', reason?:string}} */
export function screen(script) {
  for (const [re, reason] of DENY) if (re.test(script)) return { verdict: 'deny', reason };
  for (const [re, reason] of RISKY) if (re.test(script)) return { verdict: 'risky', reason };
  return { verdict: 'ok' };
}

export class Shell {
  /** @param {string} cwd absolute path the shell starts (and restarts) in */
  constructor(cwd, { timeoutMs = 60_000, env = {} } = {}) {
    this.home = cwd;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.token = `__CW_${randomBytes(6).toString('hex')}__`;
    this.seq = 0;
    this.proc = null;
    /** Set while a run() is in flight: stops it as if it had timed out. */
    this.interrupt = null;
  }

  start() {
    const proc = spawn('bash', ['--norc', '--noprofile'], {
      cwd: this.cwd,
      // Nothing here can answer a prompt, so tell tools not to ask one.
      env: {
        ...process.env, CODEWEB: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', NO_COLOR: '1',
        CI: '1', npm_config_yes: 'true', DEBIAN_FRONTEND: 'noninteractive',
        ...this.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so a timeout takes down what it started too
      // (a browser, a dev server), not just bash.
      detached: true,
    });
    this.proc = proc;
    this.buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    // Every handler checks it is still the live shell: a killed shell's last
    // events can land after its replacement has taken over.
    const onData = (d) => {
      if (this.proc !== proc) return;
      this.buf += d;
      this.onChunk?.();
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    // A script containing `exit` kills the shell — report it and move on rather
    // than hanging until the timeout.
    proc.on('close', (code) => {
      if (this.proc === proc) this.onExit?.(code);
    });
    proc.on('error', () => {});
    proc.stdin.on('error', () => {});
    // Merge stderr into stdout inside the shell so interleaving order is real,
    // not an artifact of two pipes racing.
    proc.stdin.write('exec 2>&1\n');
    return this;
  }

  /**
   * Run a script and wait for its sentinel. On timeout the shell is killed and
   * respawned in its last known cwd — a stray heredoc shouldn't wedge a session.
   * @returns {Promise<{output:string, code:number, timedOut:boolean}>}
   */
  run(script, timeoutMs = this.timeoutMs) {
    if (!this.proc || this.proc.exitCode !== null) this.start();
    const id = ++this.seq;
    const mark = `${this.token}${id}|`;
    this.buf = '';

    return new Promise((resolve) => {
      let done = false;
      const finish = (payload) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.interrupt = null;
        this.onChunk = null;
        this.onExit = null;
        resolve({ ...payload, output: payload.output.replace(/\n+$/, '') });
      };

      this.onExit = (code) =>
        finish({
          output: this.buf,
          code: code ?? 0,
          timedOut: false,
          note: '(the shell exited; a fresh one starts next turn — cwd and exports are reset)',
        });

      // Kill what's running (its whole process group) and start a fresh shell
      // in the same cwd, so the session carries on.
      const abandon = (code, note, extra = {}) => {
        const partial = this.buf;
        this.kill('SIGKILL');
        this.proc = null;
        this.start();
        finish({ output: partial, code, timedOut: false, ...extra, note: `${note}; shell restarted in ${this.cwd}` });
      };
      const timer = setTimeout(
        () => abandon(124, `⏱ killed after ${Math.round(timeoutMs / 1000)}s`, { timedOut: true }),
        timeoutMs,
      );
      this.interrupt = () => abandon(130, 'interrupted by the user', { interrupted: true });

      this.onChunk = () => {
        const at = this.buf.indexOf(mark);
        if (at === -1) return;
        const rest = this.buf.slice(at + mark.length);
        const nl = rest.indexOf('\n');
        if (nl === -1) return; // sentinel line still streaming
        const [code, cwd] = rest.slice(0, nl).split('|');
        if (cwd) this.cwd = cwd;
        finish({ output: this.buf.slice(0, at).replace(/\n$/, ''), code: Number(code) || 0, timedOut: false });
      };

      // Sentinel carries the exit code and the resulting cwd, so tracking `cd` is free.
      // stdin is /dev/null: a command that stops to ask a question gets EOF
      // instead of eating the rest of this script, sentinel included.
      this.proc.stdin.write(
        `{\n${script}\n} < /dev/null\n__cw_rc=$?; printf '\\n${this.token}%s|%s|%s\\n' ${id} "$__cw_rc" "$PWD"\n`,
      );
    });
  }

  kill(signal = 'SIGTERM') {
    const pid = this.proc?.pid;
    if (!pid) return;
    try { process.kill(-pid, signal); } catch {}
    try { this.proc.kill(signal); } catch {}
  }

  close() {
    try { this.proc?.stdin.end(); } catch {}
    this.kill();
  }
}
