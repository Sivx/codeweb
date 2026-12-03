// Fenced-block parsing and output squeezing.

const SHELL_LANGS = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'terminal']);
const PATCH_LANGS = new Set(['patch', 'diff', 'apply_patch']);

/**
 * Line-based scanner. Handles indented fences and >3 backticks, so a ```patch
 * block containing ``` inside still parses when fenced with four backticks.
 * @returns {{blocks:{lang:string,body:string,closed:boolean}[], prose:string}}
 */
export function scan(md) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const proseLines = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s{0,3})(`{3,}|~{3,})[ \t]*([^\s`~]*)[^`~]*$/.exec(lines[i]);
    if (!open) {
      proseLines.push(lines[i]);
      continue;
    }
    const [, indent, fence, info] = open;
    const closeRe = new RegExp(`^\\s{0,3}\\${fence[0]}{${fence.length},}\\s*$`);
    const body = [];
    let closed = false;
    for (i++; i < lines.length; i++) {
      if (closeRe.test(lines[i])) { closed = true; break; }
      body.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i]);
    }
    // An unclosed fence at end of message means the reply was cut off mid-stream.
    blocks.push({ lang: info.toLowerCase(), body: body.join('\n'), closed });
  }
  return { blocks, prose: proseLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
}

/** Only the blocks the harness knows how to execute, in order. */
export function parseActions(md) {
  return scan(md).blocks
    .map((b) => {
      if (SHELL_LANGS.has(b.lang)) return { ...b, kind: 'sh' };
      if (PATCH_LANGS.has(b.lang)) return { ...b, kind: 'patch' };
      if (!b.lang && /^\*\*\* Begin Patch/m.test(b.body)) return { ...b, kind: 'patch' };
      return null;
    })
    .filter(Boolean);
}

/** True when the reply is the completion sentinel (ignoring code blocks). */
export function isDone(md) {
  return /^\s*DONE[.!]?\s*$/m.test(scan(md).prose);
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * Shrink command output to something worth spending a message on:
 * strip ANSI, collapse blank runs, keep the head and the tail.
 */
export function squeeze(text, opts = {}) {
  const { maxLines = 120, headLines = 80, tailLines = 40, maxBytes = 4000 } = opts;
  let s = String(text ?? '')
    .replace(ANSI, '')
    .replace(/\r(?!\n)/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!s) return { text: '', truncated: false };

  let truncated = false;
  let lines = s.split('\n');
  if (lines.length > maxLines) {
    const cut = lines.length - headLines - tailLines;
    lines = [...lines.slice(0, headLines), `… ${cut} lines elided …`, ...lines.slice(-tailLines)];
    truncated = true;
  }
  s = lines.join('\n');

  if (Buffer.byteLength(s) > maxBytes) {
    s = s.slice(0, maxBytes) + '\n… truncated …';
    truncated = true;
  }
  return { text: s, truncated };
}

/**
 * Render results as the next user message. Terse on purpose: an exit-0 command
 * with no output costs a few tokens, not a few lines.
 */
export function formatResults(results, { maxBytes = 12000 } = {}) {
  const parts = results.map((r, i) => {
    const head = `[${i + 1}] ${r.label}${r.code ? ` (exit ${r.code})` : ''}`;
    let body = r.output?.trim() ? r.output.trim() : r.code ? '' : 'ok';
    if (r.note) body = body ? `${body}\n${r.note}` : r.note;
    return body ? `${head}\n${body}` : head;
  });
  let msg = parts.join('\n\n');
  if (Buffer.byteLength(msg) > maxBytes) {
    msg = msg.slice(0, maxBytes) + '\n\n… results truncated; narrow the next command …';
  }
  return msg;
}
