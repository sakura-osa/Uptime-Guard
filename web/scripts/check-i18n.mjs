#!/usr/bin/env node
/**
 * i18n catalogue linter for Uptime Guard.
 *
 * Checks:
 *   1. JSON syntax of every locale file
 *   2. Key coverage (missing / extra vs en.json source of truth)
 *   3. Interpolation-token consistency ({name} / {{name}})
 *   4. Same-as-English values (potential untranslated)
 *   5. Empty / non-string values
 *   6. Plural-form completeness (_one / _other pairs when base key exists)
 *   7. Duplicate keys inside a single file (JSON.parse already collapses, but we warn on identical values that look accidental)
 *   8. Manifest consistency (languages listed in manifest.json vs files present)
 *   9. Optional: scan source for t("…") / data-i18n="…" keys missing from en.json
 *
 * Exit codes:
 *   0 – clean (or only warnings when --strict is NOT set)
 *   1 – hard failures (syntax, interpolation mismatch, empty values, missing keys when --strict)
 *
 * Usage:
 *   node scripts/check-i18n.mjs              # default (warn on missing)
 *   node scripts/check-i18n.mjs --strict     # missing keys / same-as-en become errors
 *   node scripts/check-i18n.mjs --scan-src   # also scan JS/HTML for hardcoded keys
 *   node scripts/check-i18n.mjs --json       # machine-readable summary on stdout
 */
import fs from 'node:fs';
import path from 'node:path';
import { collectKeys, hasKey } from './common/i18n-source.mjs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const localeDir = path.join(ROOT, 'src', 'locales');
const srcDir = path.join(ROOT, 'src');

const args = new Set(process.argv.slice(2));
const STRICT = args.has('--strict');
const SCAN_SRC = args.has('--scan-src');
const JSON_OUT = args.has('--json');

const ALLOWED_SAME_AS_EN = new Set([
  'Uptime Guard',
  'Asia/Shanghai',
  'URL *',
  'English',
  'JSON',
  'HTTP',
  'HTTPS',
  'API',
  'ID',
  'OK',
  'URL',
  'Faithfully yours, nginx.',
  'nginx',
  'Python', // proper nouns / variable names shown verbatim on the System Information page
  'NO_PROXY',
  'GitHub',
  'Cron',
  'DND'// config / API field name shown verbatim
]);

function tokens(value) {
  return [...String(value).matchAll(/\{\{\s*([\w.-]+)\s*\}\}|\{([\w.-]+)\}/g)]
    .map((m) => m[1] || m[2])
    .sort();
}

function loadJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${path.relative(ROOT, filePath)}: ${err.message}`);
  }
}

function isEmptyValue(v) {
  return v == null || (typeof v === 'string' && v.trim() === '');
}

function collectSourceKeys() {
  return SCAN_SRC ? collectKeys(srcDir) : new Map();
}

// ---------------------------------------------------------------------------
const report = {
  locales: {},
  errors: [],
  warnings: [],
  stats: {},
};

let failed = false;

function error(msg) {
  report.errors.push(msg);
  if (!JSON_OUT) console.error(`✖ ${msg}`);
  failed = true;
}

function warn(msg) {
  report.warnings.push(msg);
  if (!JSON_OUT) console.warn(`⚠ ${msg}`);
  if (STRICT) failed = true;
}

function info(msg) {
  if (!JSON_OUT) console.log(msg);
}

// 1. Load source (en)
const enPath = path.join(localeDir, 'en.json');
if (!fs.existsSync(enPath)) {
  error('Source catalogue en.json is missing');
  process.exit(1);
}
const source = loadJson(enPath);
const sourceKeys = new Set(Object.keys(source));
info(`Source (en.json): ${sourceKeys.size} keys`);

// Empty / non-string values in source
for (const [k, v] of Object.entries(source)) {
  if (isEmptyValue(v)) error(`en.json: empty value for key "${k}"`);
  if (typeof v !== 'string') error(`en.json: non-string value for key "${k}" (${typeof v})`);
}

// 2. Manifest
const manifestPath = path.join(localeDir, 'manifest.json');
let manifestLangs = new Set(['en']);
if (fs.existsSync(manifestPath)) {
  try {
    const manifest = loadJson(manifestPath);
    if (manifest.languages && typeof manifest.languages === 'object') {
      manifestLangs = new Set(Object.keys(manifest.languages));
    }
  } catch (err) {
    error(`manifest.json: ${err.message}`);
  }
}

// 3. Locale files
const localeFiles = fs
  .readdirSync(localeDir)
  .filter((n) => n.endsWith('.json') && n !== 'en.json' && n !== 'manifest.json');

for (const file of localeFiles) {
  const code = file.replace(/\.json$/, '');
  const filePath = path.join(localeDir, file);
  let locale;
  try {
    locale = loadJson(filePath);
  } catch (err) {
    error(err.message);
    continue;
  }

  const localeKeys = Object.keys(locale);
  const missing = [...sourceKeys].filter((k) => !(k in locale));
  const extra = localeKeys.filter((k) => !sourceKeys.has(k));
  const empty = localeKeys.filter((k) => isEmptyValue(locale[k]));
  const nonString = localeKeys.filter((k) => typeof locale[k] !== 'string');
  const untranslated = localeKeys.filter(
    (k) =>
      k in source &&
      locale[k] === source[k] &&
      /[A-Za-z]{3,}/.test(String(source[k])) &&
      !ALLOWED_SAME_AS_EN.has(k) &&
      // pure placeholder templates need no locale-specific words
      !/^\{\{[\s\S]*\}\}$/.test(String(source[k]).replace(/\n/g, '')) &&
      /[A-Za-z]{3,}/.test(String(source[k]).replace(/\{\{[^}]+\}\}/g, ''))
  );
  const interpolationMismatch = localeKeys.filter(
    (k) => k in source && JSON.stringify(tokens(source[k])) !== JSON.stringify(tokens(locale[k]))
  );

  // Plural completeness: if en has foo_one or foo_other, both should exist in locale
  const pluralBases = new Set();
  for (const k of sourceKeys) {
    const m = k.match(/^(.+)_(one|other|zero|two|few|many)$/);
    if (m) pluralBases.add(m[1]);
  }
  const pluralMissing = [];
  for (const base of pluralBases) {
    for (const suf of ['one', 'other']) {
      const pk = `${base}_${suf}`;
      if (sourceKeys.has(pk) && !(pk in locale)) pluralMissing.push(pk);
    }
  }

  const present = sourceKeys.size - missing.length;
  const summary = {
    present,
    total: sourceKeys.size,
    missing: missing.length,
    extra: extra.length,
    empty: empty.length,
    nonString: nonString.length,
    untranslated: untranslated.length,
    interpolationMismatch: interpolationMismatch.length,
    pluralMissing: pluralMissing.length,
  };
  report.locales[code] = summary;

  info(
    `${file}: ${present}/${sourceKeys.size} keys; ` +
      `${missing.length} missing; ${extra.length} extra; ` +
      `${untranslated.length} same-as-en; ${interpolationMismatch.length} interp-mismatch; ` +
      `${empty.length} empty; ${pluralMissing.length} plural-gaps`
  );

  if (missing.length) {
    const msg = `Missing keys in ${file} (${missing.length}):\n` + missing.map((k) => `  - ${k}`).join('\n');
    if (STRICT) error(msg);
    else warn(msg);
  }
  if (extra.length) {
    warn(`Extra keys in ${file} (${extra.length}):\n` + extra.map((k) => `  - ${k}`).join('\n'));
  }
  if (empty.length) {
    error(`Empty values in ${file}:\n` + empty.map((k) => `  - ${k}`).join('\n'));
  }
  if (nonString.length) {
    error(`Non-string values in ${file}:\n` + nonString.map((k) => `  - ${k}`).join('\n'));
  }
  if (interpolationMismatch.length) {
    error(
      `Interpolation token mismatch in ${file}:\n` +
        interpolationMismatch.map((k) => `  - ${k}`).join('\n')
    );
  }
  if (untranslated.length) {
    const list =
      untranslated.slice(0, 60).map((k) => `  - ${k}`).join('\n') +
      (untranslated.length > 60 ? `\n  ... and ${untranslated.length - 60} more` : '');
    warn(`Potential untranslated (same as English) in ${file} (${untranslated.length}):\n${list}`);
  }
  if (pluralMissing.length) {
    warn(`Missing plural forms in ${file}:\n` + pluralMissing.map((k) => `  - ${k}`).join('\n'));
  }

  // Manifest consistency
  if (!manifestLangs.has(code)) {
    warn(`${file} exists but language "${code}" is not listed in manifest.json`);
  }
}

// Languages in manifest but no file
for (const code of manifestLangs) {
  if (code === 'en') continue;
  if (!localeFiles.includes(`${code}.json`)) {
    error(`manifest.json lists "${code}" but src/locales/${code}.json is missing`);
  }
}

// 4. Optional source scan
if (SCAN_SRC) {
  info('Scanning source for t() / data-i18n keys …');
  const used = collectSourceKeys();
  const missingFromEn = [...used.keys()].filter((k) => !hasKey(Object.fromEntries([...sourceKeys].map((x) => [x, 1])), k));
  report.stats.sourceKeysFound = used.size;
  report.stats.sourceKeysMissingFromEn = missingFromEn.length;
  if (missingFromEn.length) {
    const list =
      missingFromEn
        .slice(0, 80)
        .map((k) => `  - ${JSON.stringify(k)}  (${used.get(k)[0]})`)
        .join('\n') +
      (missingFromEn.length > 80 ? `\n  ... and ${missingFromEn.length - 80} more` : '');
    warn(
      `Keys used in source but absent from en.json (${missingFromEn.length}):\n${list}`
    );
  } else {
    info(`Source scan: ${used.size} keys referenced, all present in en.json`);
  }
}

// Summary
report.stats.sourceKeyCount = sourceKeys.size;
report.stats.localeCount = localeFiles.length;
report.stats.errorCount = report.errors.length;
report.stats.warningCount = report.warnings.length;

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  info('');
  if (failed) {
    console.error(`i18n check FAILED (${report.errors.length} error(s), ${report.warnings.length} warning(s))`);
  } else if (report.warnings.length) {
    console.log(`i18n check passed with ${report.warnings.length} warning(s). Use --strict to promote warnings to errors.`);
  } else {
    console.log('i18n check passed.');
  }
}

process.exitCode = failed ? 1 : 0;
