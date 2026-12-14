#!/usr/bin/env node
/**
 * Sort locale JSON keys for stable diffs.
 *
 * Default: sort alphabetically (case-insensitive).
 * --by-en: reorder every locale to match en.json key order.
 *
 * Usage:
 *   node scripts/sort-i18n.mjs
 *   node scripts/sort-i18n.mjs --by-en
 *   node scripts/sort-i18n.mjs --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localeDir = path.resolve(__dirname, '../src/locales');
const args = new Set(process.argv.slice(2));
const BY_EN = args.has('--by-en');
const DRY = args.has('--dry-run');

const en = JSON.parse(fs.readFileSync(path.join(localeDir, 'en.json'), 'utf8'));
const enOrder = Object.keys(en);

function sortKeys(obj, order) {
  const out = {};
  if (order) {
    for (const k of order) {
      if (k in obj) out[k] = obj[k];
    }
    for (const k of Object.keys(obj).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))) {
      if (!(k in out)) out[k] = obj[k];
    }
  } else {
    for (const k of Object.keys(obj).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))) {
      out[k] = obj[k];
    }
  }
  return out;
}

for (const name of fs.readdirSync(localeDir)) {
  if (!name.endsWith('.json') || name === 'manifest.json') continue;
  const filePath = path.join(localeDir, name);
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const sorted = sortKeys(data, BY_EN && name !== 'en.json' ? enOrder : BY_EN ? enOrder : null);
  // For en.json with --by-en, still alpha-sort en itself unless we want to keep order
  const final =
    name === 'en.json' && !BY_EN
      ? sortKeys(data, null)
      : name === 'en.json' && BY_EN
        ? sortKeys(data, null)
        : sorted;

  if (!DRY) {
    fs.writeFileSync(filePath, JSON.stringify(final, null, 2) + '\n');
  }
  console.log(`sorted ${name} (${Object.keys(final).length} keys)${DRY ? ' [dry-run]' : ''}`);
}
