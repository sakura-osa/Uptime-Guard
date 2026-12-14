#!/usr/bin/env node
/**
 * Remove dead keys from every locale file.
 *
 *   node scripts/prune-i18n.mjs                 # dry run: list what would be removed
 *   node scripts/prune-i18n.mjs --write         # apply
 *   node scripts/prune-i18n.mjs --invalid-only  # only keys that are malformed (escaped "\n" keys), not merely unused
 *
 * "Unused" is decided by scripts/lint-i18n.mjs (t()/N_()/data-i18n, string literals, static HTML,
 * backend message text, i18n.config.json keep lists). Review the dry-run list before writing: keys that are
 * looked up dynamically must be added to "keepKeys" / "keepKeyPatterns" first. Everything is in git history.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRITE = process.argv.includes('--write');
const INVALID_ONLY = process.argv.includes('--invalid-only');
const localeDir = path.join(ROOT, 'src', 'locales');

let out;
try {
  out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'lint-i18n.mjs'), '--json', '--only', 'unused,syntax'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
} catch (error) {
  out = error.stdout; // exit code 1 when errors exist; the JSON is still on stdout
}
const { findings } = JSON.parse(out);
const doomed = new Set(
  findings
    .filter((f) => f.key !== undefined && (f.check === 'unused' ? !INVALID_ONLY : f.check === 'syntax' && /backslash-n/.test(f.message)))
    .map((f) => f.key)
);

if (!doomed.size) {
  console.log('Nothing to prune.');
  process.exit(0);
}
console.log(`${doomed.size} key(s) ${WRITE ? 'removed' : 'would be removed'}:`);
for (const key of doomed) console.log(`  - ${JSON.stringify(key).slice(0, 110)}`);

if (WRITE) {
  for (const file of fs.readdirSync(localeDir).filter((f) => f.endsWith('.json') && f !== 'manifest.json')) {
    const full = path.join(localeDir, file);
    const data = JSON.parse(fs.readFileSync(full, 'utf8'));
    for (const key of doomed) delete data[key];
    fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`);
  }
  console.log('\nDone. Re-run: npm run lint:i18n');
} else {
  console.log('\nDry run — pass --write to apply.');
}
