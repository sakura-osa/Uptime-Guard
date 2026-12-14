/**
 * Repository hygiene: the failures here are silent in review and loud in production.
 *
 *  1. Every relative import must resolve to a file. (A shared module once lived in a directory called
 *     lib/ which the repo-wide .gitignore excludes; it never reached Git and every tool importing it
 *     crashed with ERR_MODULE_NOT_FOUND.)
 *  2. No file the web build needs may be git-ignored (checked only when this is a Git checkout).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// const SKIP = new Set(['node_modules', 'dist', '.git']);
// TODO: temporarily skip .pytest_cache and __pycache__ until we can fix the GitHub Actions runner to not create them in the repo root.
const SKIP = new Set(['node_modules', 'dist', '.git', '__pycache__', '.pytest_cache']);

function* walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      if (!SKIP.has(name)) yield* walk(full);
    } else yield full;
  }
}

const sources = ['src/js', 'scripts'].flatMap((d) => [...walk(path.join(ROOT, d))]).filter((f) => /\.(m?js)$/.test(f));

test('every relative import resolves to an existing file', () => {
  const missing = [];
  const re = /(?:from\s+|import\s*\(\s*|import\s+)(['"])(\.{1,2}\/[^'"]+)\1/g;
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
    for (const m of text.matchAll(re)) {
      const target = path.resolve(path.dirname(file), m[2]);
      if (!fs.existsSync(target)) missing.push(`${path.relative(ROOT, file)} → ${m[2]}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('no web source / script / test file is excluded by .gitignore', (t) => {
  let inRepo = false;
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, stdio: 'ignore' });
    inRepo = true;
  } catch {
    /* not a Git checkout (zip export, Docker context): nothing to verify */
  }
  if (!inRepo) return t.skip('not a Git checkout');
  const files = ['src', 'scripts', 'tests'].flatMap((d) => [...walk(path.join(ROOT, d))]).map((f) => path.relative(ROOT, f));
  let out = '';
  try {
    out = execFileSync('git', ['check-ignore', '--no-index', ...files], { cwd: ROOT, encoding: 'utf8' });
  } catch (error) {
    out = error.stdout || ''; // exit code 1 = nothing ignored
  }
  assert.equal(out.trim(), '', `git would silently drop these files:\n${out}`);
});
