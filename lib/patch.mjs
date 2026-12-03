// Applies OpenAI's V4A patch format (*** Begin Patch / *** Update File:).
// Chosen because GPT models already know it cold — teaching it costs ~0 tokens,
// and context-matched hunks are far cheaper than re-emitting whole files.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, renameSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute } from 'node:path';

class PatchError extends Error {}

/** Parse the patch envelope into file operations. */
export function parsePatch(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length && !/^\*\*\* (Begin Patch|Add File|Update File|Delete File)/.test(lines[i])) {
    if (/^(diff --git|--- |\+\+\+ |@@ )/.test(lines[i])) {
      throw new PatchError(
        'unified diff is not supported — use the *** Begin Patch / *** Update File: format',
      );
    }
    i++;
  }
  if (i >= lines.length) throw new PatchError('no *** Begin Patch envelope found');
  if (/^\*\*\* Begin Patch/.test(lines[i])) i++;

  const ops = [];
  let cur = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const m = /^\*\*\* (Add File|Update File|Delete File|Move to|End Patch|End of File):?\s*(.*)$/.exec(line);
    if (m) {
      const [, kind, arg] = m;
      if (kind === 'End Patch') break;
      if (kind === 'End of File') continue;
      if (kind === 'Move to') {
        if (!cur || cur.op !== 'update') throw new PatchError('*** Move to: without a preceding Update File');
        cur.moveTo = arg.trim();
        continue;
      }
      cur = { op: kind.split(' ')[0].toLowerCase(), path: arg.trim(), lines: [] };
      if (!cur.path) throw new PatchError(`${kind} with no path`);
      ops.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  if (!ops.length) throw new PatchError('patch contained no file operations');
  return ops;
}

/** Split an Update body into hunks: an optional @@ anchor plus prefixed lines. */
function toHunks(lines) {
  const hunks = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      cur = { anchor: line.slice(2).trim(), lines: [] };
      hunks.push(cur);
      continue;
    }
    if (!cur) { cur = { anchor: '', lines: [] }; hunks.push(cur); }
    cur.lines.push(line);
  }
  return hunks
    .map((h) => ({ ...h, lines: trimEdges(h.lines) }))
    .filter((h) => h.lines.length);
}

function trimEdges(lines) {
  const out = [...lines];
  while (out.length && out[0].trim() === '') out.shift();
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return out;
}

/** Locate `want` inside `have`, loosening whitespace only if an exact match fails. */
function findBlock(have, want, from) {
  if (!want.length) return from;
  const passes = [(s) => s, (s) => s.replace(/\s+$/, ''), (s) => s.trim()];
  for (const norm of passes) {
    const w = want.map(norm);
    for (let i = from; i + w.length <= have.length; i++) {
      let ok = true;
      for (let j = 0; j < w.length; j++) {
        if (norm(have[i + j]) !== w[j]) { ok = false; break; }
      }
      if (ok) return i;
    }
  }
  return -1;
}

/** Apply one file's hunks to its text. Throws if any hunk fails to locate. */
export function applyHunks(text, hunks) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text.split(/\r?\n/);
  let cursor = 0;

  for (const hunk of hunks) {
    const ops = hunk.lines.map((raw) => ({
      // ' ' is context; a bare empty line is a blank context line the model stripped
      tag: raw[0] === '+' || raw[0] === '-' ? raw[0] : ' ',
      body: raw.length ? raw.slice(1) : '',
    }));
    const before = ops.filter((o) => o.tag !== '+').map((o) => o.body);

    let from = cursor;
    if (hunk.anchor) {
      const at = lines.findIndex((l, i) => i >= cursor && l.trim() === hunk.anchor.trim());
      if (at !== -1) from = at;
    }
    let at = findBlock(lines, before, from);
    if (at === -1 && from > 0) at = findBlock(lines, before, 0); // anchor may have pointed past it
    if (at === -1) {
      throw new PatchError(
        `context not found:\n${before.slice(0, 4).map((l) => `  ${l}`).join('\n')}`,
      );
    }
    // Context lines are copied from the file, not from the patch, so a loose
    // match never rewrites whitespace the model happened to normalise.
    const after = [];
    let k = at;
    for (const { tag, body } of ops) {
      if (tag === '+') after.push(body);
      else if (tag === '-') k++;
      else after.push(lines[k++]);
    }
    lines = [...lines.slice(0, at), ...after, ...lines.slice(at + before.length)];
    cursor = at + after.length;
  }
  return lines.join(eol);
}

/**
 * Apply a patch inside `cwd`. Files are written only when all of their hunks
 * apply, so a half-applied edit never lands.
 * @returns {{op:string, path:string, ok:boolean, error?:string, added?:number, removed?:number}[]}
 */
export function applyPatch(text, cwd) {
  let ops;
  try {
    ops = parsePatch(text);
  } catch (e) {
    return [{ op: 'patch', path: '', ok: false, error: e.message }];
  }

  const jail = (p) => {
    if (isAbsolute(p)) throw new PatchError(`absolute paths are not allowed: ${p}`);
    const abs = resolve(cwd, p);
    const rel = relative(cwd, abs);
    if (rel.startsWith('..')) throw new PatchError(`path escapes the working directory: ${p}`);
    return abs;
  };

  const results = [];
  for (const op of ops) {
    const res = { op: op.op, path: op.path, ok: false };
    try {
      const abs = jail(op.path);
      if (op.op === 'add') {
        if (existsSync(abs)) throw new PatchError('file already exists — use Update File');
        const body = trimEdges(op.lines).map((l) => (l.startsWith('+') ? l.slice(1) : l));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, body.join('\n') + '\n');
        res.added = body.length;
      } else if (op.op === 'delete') {
        if (!existsSync(abs)) throw new PatchError('file does not exist');
        rmSync(abs);
      } else {
        if (!existsSync(abs)) throw new PatchError('file does not exist — use Add File');
        const hunks = toHunks(op.lines);
        if (!hunks.length) throw new PatchError('no hunks');
        const next = applyHunks(readFileSync(abs, 'utf8'), hunks);
        writeFileSync(abs, next);
        if (op.moveTo) {
          const dest = jail(op.moveTo);
          mkdirSync(dirname(dest), { recursive: true });
          renameSync(abs, dest);
          res.path = `${op.path} → ${op.moveTo}`;
        }
        res.added = op.lines.filter((l) => l.startsWith('+')).length;
        res.removed = op.lines.filter((l) => l.startsWith('-')).length;
      }
      res.ok = true;
    } catch (e) {
      res.error = e.message;
    }
    results.push(res);
  }
  return results;
}

/** One-line-per-file summary to paste back. */
export function formatPatchResults(results) {
  return results
    .map((r) => {
      const counts = r.added != null || r.removed != null
        ? ` (${r.added ? `+${r.added}` : ''}${r.removed ? ` -${r.removed}` : ''})`.replace(' ()', '')
        : '';
      return r.ok
        ? `✓ ${r.op} ${r.path}${counts}`
        : `✗ ${r.op} ${r.path || ''}: ${r.error}`;
    })
    .join('\n');
}
