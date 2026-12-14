#!/usr/bin/env node
/**
 * Copy the i18next ESM builds from node_modules into src/js/vendor.
 *
 * The frontend has no bundler, so the browser loads these files directly.
 * Versions are pinned by package.json / package-lock.json; run this after bumping them:
 *
 *   npm install            # picks up the new versions
 *   npm run vendor:i18n    # refreshes src/js/vendor/*
 *   npm run vendor:i18n -- --check   # CI: fail if vendored files drift from node_modules
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'src', 'js', 'vendor');
const CHECK = process.argv.includes('--check');

const FILES = [
  { pkg: 'i18next', from: 'dist/esm/i18next.js', to: 'i18next.js' },
  { pkg: 'i18next', from: 'LICENSE', to: 'i18next.LICENSE' },
  {
    pkg: 'i18next-browser-languagedetector',
    from: 'dist/esm/i18nextBrowserLanguageDetector.js',
    to: 'i18nextBrowserLanguageDetector.js',
  },
  { pkg: 'i18next-browser-languagedetector', from: 'LICENSE', to: 'i18nextBrowserLanguageDetector.LICENSE' },
];

let drift = 0;
fs.mkdirSync(OUT, { recursive: true });
for (const { pkg, from, to } of FILES) {
  const src = path.join(ROOT, 'node_modules', pkg, from);
  const dest = path.join(OUT, to);
  if (!fs.existsSync(src)) {
    console.error(`✖ ${pkg}/${from} not found – run "npm install" first`);
    process.exit(1);
  }
  const next = fs.readFileSync(src);
  const current = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
  const same = current && Buffer.compare(current, next) === 0;
  if (CHECK) {
    if (!same) {
      drift += 1;
      console.error(`✖ vendor drift: src/js/vendor/${to} differs from node_modules/${pkg}/${from}`);
    }
  } else if (!same) {
    fs.writeFileSync(dest, next);
    console.log(`updated src/js/vendor/${to}`);
  }
}
if (CHECK) {
  if (drift) process.exit(1);
  console.log('vendored i18n libraries match node_modules.');
} else {
  console.log('vendor:i18n done.');
}
