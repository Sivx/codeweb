// Builds the workspace preview that opens a thread.
//
// Tokens are free on the web UI; messages are not. So the first message pays
// tokens to buy turns: every small text file goes in whole, and the model can
// answer with a patch instead of spending a round trip asking to read things.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative, extname, basename, sep } from 'node:path';

const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out',
  'target', 'coverage', '.next', '.nuxt', '.svelte-kit', '.venv', 'venv', 'env', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.gradle', '.idea', '.vscode', '.cache',
  '.terraform', '.codeweb', 'Pods', 'DerivedData',
]);

// Generated or machine-owned: real files, but never worth a human's context.
const SKIP_FILES =
  /^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|\.DS_Store)$|\.(min\.js|min\.css|map|lock)$/i;

const SKIP_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.tiff', '.pdf',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war', '.class',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.wav', '.mov', '.avi', '.webm',
  '.so', '.dylib', '.dll', '.exe', '.bin', '.o', '.a', '.pyc', '.pyo', '.wasm', '.db', '.sqlite',
]);

// Worth reading first when the budget is tight: orientation, then the manifest,
// then everything else shallowest-first.
const README = /^readme(\.|$)/i;

// The project's memory: always sent whole and first, whatever the budget, so
// what the model learned last time is there before it starts.
export const MEMORY_FILE = 'AGENTS.md';
const MANIFEST =
  /^(package\.json|pyproject\.toml|cargo\.toml|go\.mod|gemfile|makefile|justfile|deno\.json|tsconfig\.json|requirements\.txt)$/i;

/** Every file worth showing, gitignore-aware when the directory is a repo. */
export function listFiles(dir) {
  try {
    const out = execFileSync('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const files = out.split('\n').filter(Boolean);
    if (files.length) return files.filter((f) => !f.split('/').some((p) => SKIP_DIRS.has(p)));
  } catch {}
  return walk(dir, dir, 0);
}

function walk(root, at, depth) {
  if (depth > 6) return [];
  let entries;
  try {
    entries = readdirSync(at, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.github') continue;
    const full = join(at, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...walk(root, full, depth + 1));
    } else if (e.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
  return out;
}

const rank = (p) => {
  const name = basename(p);
  if (README.test(name)) return 0;
  if (MANIFEST.test(name)) return 0.5;
  return 1 + p.split('/').length / 100;
};

/**
 * @returns {{text:string, inlined:string[], listed:number}} the preview, plus
 *   what actually made it in — the caller reports this so a silent cap is visible.
 */
export function buildSeed(dir, { bytes = 16_000, maxFileBytes = 8_000, maxListed = 200 } = {}) {
  const all = listFiles(dir)
    .filter((p) => !SKIP_FILES.test(basename(p)) && !SKIP_EXT.has(extname(p).toLowerCase()))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  const meta = [];
  for (const p of all) {
    let size;
    try {
      const st = statSync(join(dir, p));
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    meta.push({ path: p, size });
  }

  const listing = meta
    .slice(0, maxListed)
    .map((f) => `${f.path}(${f.size > 9999 ? `${Math.round(f.size / 1024)}k` : f.size}B)`)
    .join(' ');
  const more = meta.length > maxListed ? ` +${meta.length - maxListed} more` : '';

  const parts = [`FILES (${meta.length}): ${listing}${more}`];
  const inlined = [];
  let spent = 0;

  // Read it directly: it may be gitignored, and it skips the size caps.
  try {
    const memory = readFileSync(join(dir, MEMORY_FILE), 'utf8').replace(/\s+$/, '');
    parts.push(`=== ${MEMORY_FILE}\n${memory}`);
    inlined.push(MEMORY_FILE);
  } catch {
    parts.push(`(no ${MEMORY_FILE} yet)`);
  }

  for (const f of meta) {
    if (f.path === MEMORY_FILE) continue;
    if (f.size > maxFileBytes || spent + f.size > bytes) continue;
    let body;
    try {
      const buf = readFileSync(join(dir, f.path));
      if (buf.subarray(0, 1024).includes(0)) continue; // binary
      body = buf.toString('utf8');
    } catch {
      continue;
    }
    parts.push(`=== ${f.path}\n${body.replace(/\s+$/, '')}`);
    inlined.push(f.path);
    spent += f.size;
  }

  const rest = meta.filter((f) => !inlined.includes(f.path)).length;
  if (rest > 0) parts.push(`(${rest} file${rest > 1 ? 's' : ''} not inlined — read what you need)`);

  return { text: parts.join('\n\n'), inlined, listed: meta.length };
}
