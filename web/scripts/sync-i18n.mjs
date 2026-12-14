#!/usr/bin/env node
/**
 * Sync locale catalogues against en.json (source of truth).
 *
 * - Adds missing keys to each target locale (default value = English key, or empty with --empty)
 * - Removes extra keys that no longer exist in en.json (with --prune)
 * - Reports coverage after sync
 *
 * Usage:
 *   node scripts/sync-i18n.mjs
 *   node scripts/sync-i18n.mjs --empty          # stub with "" instead of English
 *   node scripts/sync-i18n.mjs --prune          # delete keys not in en.json
 *   node scripts/sync-i18n.mjs --dry-run        # report only
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localeDir = path.resolve(__dirname, '../src/locales');
const args = new Set(process.argv.slice(2));
const EMPTY = args.has('--empty');
const PRUNE = args.has('--prune');
const DRY = args.has('--dry-run');

const en = JSON.parse(fs.readFileSync(path.join(localeDir, 'en.json'), 'utf8'));
const enKeys = Object.keys(en);

for (const name of fs.readdirSync(localeDir)) {
  if (!name.endsWith('.json') || name === 'en.json' || name === 'manifest.json') continue;
  const filePath = path.join(localeDir, name);
  const loc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  let added = 0;
  let pruned = 0;

  for (const k of enKeys) {
    if (!(k in loc)) {
      loc[k] = EMPTY ? '' : en[k];
      added++;
    }
  }

  if (PRUNE) {
    for (const k of Object.keys(loc)) {
      if (!(k in en)) {
        delete loc[k];
        pruned++;
      }
    }
  }

  // Preserve en key order for readability
  const ordered = {};
  for (const k of enKeys) {
    if (k in loc) ordered[k] = loc[k];
  }
  // keep any remaining (if not pruned)
  for (const k of Object.keys(loc)) {
    if (!(k in ordered)) ordered[k] = loc[k];
  }

  const missing = enKeys.filter((k) => !(k in ordered) || ordered[k] === '').length;
  const coverage = (((enKeys.length - missing) / enKeys.length) * 100).toFixed(1);

  console.log(
    `${name}: +${added} added, -${pruned} pruned, coverage ${coverage}% (${enKeys.length - missing}/${enKeys.length})`
  );

  if (!DRY && (added || pruned)) {
    fs.writeFileSync(filePath, JSON.stringify(ordered, null, 2) + '\n');
  }
}

if (DRY) console.log('(dry-run: no files written)');
