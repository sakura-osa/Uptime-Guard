#!/usr/bin/env node
/**
 * Scaffold a new locale catalogue from en.json and register it in manifest.json.
 *
 * Usage:
 *   node scripts/add-locale.mjs <bcp47> [--label "English Label"] [--native "本地名称"] [--dir ltr|rtl]
 *
 * Example:
 *   node scripts/add-locale.mjs ja --label Japanese --native 日本語
 *   node scripts/add-locale.mjs ar --label Arabic --native العربية --dir rtl
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localeDir = path.resolve(__dirname, '../src/locales');
const i18nJs = path.resolve(__dirname, '../src/js/i18n.js');

const argv = process.argv.slice(2);
if (!argv[0] || argv[0].startsWith('-')) {
  console.error('Usage: node scripts/add-locale.mjs <bcp47> [--label L] [--native N] [--dir ltr|rtl]');
  process.exit(1);
}

const code = argv[0];
let label = code;
let nativeLabel = code;
let dir = 'ltr';

for (let i = 1; i < argv.length; i++) {
  if (argv[i] === '--label' && argv[i + 1]) label = argv[++i];
  else if (argv[i] === '--native' && argv[i + 1]) nativeLabel = argv[++i];
  else if (argv[i] === '--dir' && argv[i + 1]) dir = argv[++i];
}

const outPath = path.join(localeDir, `${code}.json`);
if (fs.existsSync(outPath)) {
  console.error(`Locale file already exists: ${outPath}`);
  process.exit(1);
}

const en = JSON.parse(fs.readFileSync(path.join(localeDir, 'en.json'), 'utf8'));
const stub = {};
for (const k of Object.keys(en)) stub[k] = en[k]; // start as English; translators replace
fs.writeFileSync(outPath, JSON.stringify(stub, null, 2) + '\n');
console.log(`Created ${outPath} (${Object.keys(stub).length} keys)`);

// manifest
const manifestPath = path.join(localeDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.languages = manifest.languages || {};
manifest.languages[code] = { label, nativeLabel, dir };
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Updated manifest.json with "${code}"`);

// Remind to register in i18n.js LOCALES
console.log(`
Next steps:
  1. Add to LOCALES in web/src/js/i18n.js:
       "${code}": { label: "${label}", nativeLabel: "${nativeLabel}", dir: "${dir}" },
  2. Translate values in web/src/locales/${code}.json
  3. Run: npm run check:i18n:strict
`);
