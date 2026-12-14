#!/usr/bin/env node
/**
 * i18n lint — catches the problems that make a multi-language UI rot.
 *
 *   node scripts/lint-i18n.mjs [--strict] [--json] [--verbose] [--src <dir>] [--backend <dir>] [--only <check[,check]>]
 *
 * Checks (id → severity):
 *   hardcoded     JS: user-visible string literal not wrapped in t()/N_()              error
 *   static-html   HTML pages: visible text/attribute with no catalogue entry           error
 *   t-scope       t() shadowed by a local binding, or used without import             error
 *   missing-key   key passed to t()/N_()/data-i18n is absent from the source catalogue error
 *   backend-key   backend string the UI shows via t() (config.backendMessageSources) has no key error
 *   plural        plural forms missing for a locale's CLDR categories                  error
 *   script        Simplified chars in zh-TW / Traditional chars in zh-CN               error
 *   syntax        single-brace {x} interpolation, escaped "\n" keys, blank values      error
 *   unused        catalogue key nothing references any more (JS, HTML, backend text)   warning (error with --strict)
 *
 * Suppress a finding:  `// i18n-ignore` (same line) or `// i18n-ignore-next-line`,
 * or add the exact string to "ignoreStrings" in i18n.config.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectKeys,
  findHardcoded,
  collectStaticHtmlText,
  collectLiteralUsage,
  collectBackendText,
  findTProblems,
  hasKey,
} from './common/i18n-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const SRC = path.resolve(option('--src') || path.join(ROOT, 'src'));
const STRICT = flag('--strict');
const JSON_OUT = flag('--json');
const VERBOSE = flag('--verbose');
const ONLY = option('--only') ? new Set(option('--only').split(',')) : null;
const configPath = path.join(ROOT, 'i18n.config.json');
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
const SOURCE_LOCALE = config.sourceLocale || 'en';
const LOCALE_DIR = path.join(SRC, 'locales');

const findings = []; // { check, severity, where, message }
const enabled = (id) => !ONLY || ONLY.has(id);
const add = (check, severity, where, message, key) => findings.push({ check, severity, where, message, ...(key !== undefined && { key }) });
const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\n/g, '\\n');

// --- load catalogues -------------------------------------------------------
const manifestPath = path.join(LOCALE_DIR, 'manifest.json');
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : { languages: {} };
const localeCodes = Object.keys(manifest.languages || {}).length
  ? Object.keys(manifest.languages)
  : fs.readdirSync(LOCALE_DIR).filter((f) => f.endsWith('.json') && f !== 'manifest.json').map((f) => f.replace(/\.json$/, ''));
const catalogues = Object.fromEntries(
  localeCodes.map((code) => [code, JSON.parse(fs.readFileSync(path.join(LOCALE_DIR, `${code}.json`), 'utf8'))])
);
const source = catalogues[SOURCE_LOCALE];
if (!source) {
  console.error(`Source locale "${SOURCE_LOCALE}" not found in ${LOCALE_DIR}`);
  process.exit(2);
}

// --- hardcoded / static-html / t-scope / missing-key -------------------------
if (enabled('hardcoded')) {
  for (const h of findHardcoded(SRC, { ignoreStrings: config.ignoreStrings, ignoreFiles: config.ignoreFiles })) {
    add('hardcoded', 'error', `${h.file}:${h.line}`, `${h.kind}: "${short(h.text)}" — wrap in t()/N_() (or add // i18n-ignore)`);
  }
}

if (enabled('static-html')) {
  const ignore = new Set(config.ignoreStrings || []);
  for (const h of collectStaticHtmlText(SRC)) {
    if (ignore.has(h.text) || h.text in source || (config.ignoreHtmlFiles || []).includes(h.file)) continue;
    add('static-html', 'error', `${h.file}:${h.line}`, `${h.kind}: "${short(h.text)}" has no entry in ${SOURCE_LOCALE}.json (it will never be translated)`);
  }
}

if (enabled('t-scope')) {
  // Files that take the translator as a parameter on purpose (dependency injection, so the same code can
  // render the UI language and the English support bundle): a *parameter* named t is fine there, a
  // variable or function named t still is not.
  const injected = new Set(config.tInjectedFiles || []);
  for (const p of await findTProblems(SRC)) {
    if (p.kind === 'Parameter' && injected.has(p.file)) continue;
    add('t-scope', 'error', `${p.file}:${p.line}`, p.message);
  }
}

const used = collectKeys(SRC);
if (enabled('missing-key')) {
  for (const [key, where] of used) {
    if (!hasKey(source, key)) add('missing-key', 'error', where[0], `key not in ${SOURCE_LOCALE}.json: "${short(key)}"`);
  }
}

// --- backend strings the UI translates by key ---------------------------------
// e.g. CHECK_TYPE_DESCRIPTIONS: the API returns English text and the admin UI shows t(text).
if (enabled('backend-key')) {
  for (const source_ of config.backendMessageSources || []) {
    const file = path.resolve(ROOT, source_.file);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const start = text.search(new RegExp(`${source_.block}\\s*(?::[^=]+)?=\\s*\\{`));
    if (start < 0) {
      add('backend-key', 'error', source_.file, `block ${source_.block} not found`);
      continue;
    }
    const end = text.indexOf('\n}', start);
    const body = text.slice(start, end);
    for (const m of body.matchAll(/:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g)) {
      const value = (m[1] ?? m[2]).replace(/\\(["'])/g, '$1');
      if (!hasKey(source, value)) add('backend-key', 'error', source_.file, `"${short(value)}" is shown in the UI via t() but has no key in ${SOURCE_LOCALE}.json`);
      else for (const [code, catalogue] of Object.entries(catalogues)) if (!(value in catalogue) && !hasKey(catalogue, value)) add('backend-key', 'error', `locales/${code}.json`, `missing translation for backend string "${short(value)}"`);
    }
  }
}

// --- plural completeness (CLDR categories per locale) ----------------------
const PLURAL_RE = /^(.*)_(zero|one|two|few|many|other)$/;
if (enabled('plural')) {
  const bases = new Set();
  for (const key of Object.keys(source)) {
    const m = key.match(PLURAL_RE);
    if (m) bases.add(m[1]);
  }
  for (const code of localeCodes) {
    let categories;
    try {
      categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
    } catch {
      add('plural', 'error', `locales/${code}.json`, `"${code}" is not a valid BCP-47 tag for Intl.PluralRules`);
      continue;
    }
    for (const base of bases) {
      for (const cat of categories) {
        const key = `${base}_${cat}`;
        const value = catalogues[code][key];
        if (value === undefined || value === '') add('plural', 'error', `locales/${code}.json`, `missing plural form "${short(key)}" (${code} needs: ${categories.join(', ')})`);
      }
    }
  }
}

// --- script mixing (Simplified vs Traditional) -----------------------------
if (enabled('script')) {
  const han = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'data', 'han-script.json'), 'utf8'));
  const sets = { simplified: new Set(han.traditionalOnly), traditional: new Set(han.simplifiedOnly) };
  // "simplified" locales must not contain traditional-only chars, and vice-versa
  for (const [code, expected] of Object.entries(config.scriptCheck || {})) {
    const catalogue = catalogues[code];
    if (!catalogue) continue;
    const allow = new Set([...(config.scriptAllow || '')]);
    const forbidden = new Set([...(expected === 'simplified' ? sets.simplified : sets.traditional)].filter((ch) => !allow.has(ch)));
    for (const [key, value] of Object.entries(catalogue)) {
      const bad = [...new Set([...value].filter((ch) => forbidden.has(ch)))];
      if (bad.length) add('script', 'error', `locales/${code}.json`, `${expected === 'simplified' ? 'Traditional' : 'Simplified'} characters [${bad.join(' ')}] in ${code}: "${short(key, 50)}" → "${short(value, 50)}"`);
    }
  }
}

// --- catalogue syntax -------------------------------------------------------
if (enabled('syntax')) {
  const singleBrace = /(?<!\{)\{[A-Za-z_][\w.]*\}(?!\})/;
  for (const [code, catalogue] of Object.entries(catalogues)) {
    for (const [key, value] of Object.entries(catalogue)) {
      if (typeof value !== 'string') {
        add('syntax', 'error', `locales/${code}.json`, `value for "${short(key, 50)}" is not a string`);
        continue;
      }
      if (value.trim() === '') add('syntax', 'error', `locales/${code}.json`, `empty value for "${short(key, 60)}"`);
      if (singleBrace.test(value)) add('syntax', 'error', `locales/${code}.json`, `single-brace {x} interpolation (use {{x}}) in "${short(key, 50)}"`);
      if (code === SOURCE_LOCALE && /\\n/.test(key)) add('syntax', 'error', `locales/${code}.json`, `key contains a literal backslash-n (use a real newline): "${short(key, 60)}"`, key);
    }
  }
}

// --- unused keys -------------------------------------------------------------
if (enabled('unused')) {
  const literals = collectLiteralUsage(SRC);
  const keepKeys = new Set(config.keepKeys || []);
  const keepPatterns = (config.keepKeyPatterns || []).map((p) => new RegExp(p));
  const backendDir = option('--backend') ? path.resolve(option('--backend')) : path.resolve(ROOT, config.backendDir || '../backend/app');
  const backendText = collectBackendText(backendDir);
  const keepPrefixes = config.keepKeyPrefixes || [];
  const severity = STRICT ? 'error' : 'warning';
  for (const key of Object.keys(source)) {
    const base = key.replace(PLURAL_RE, '$1');
    const referenced = used.has(key) || used.has(base) || literals.has(key) || literals.has(base) || keepKeys.has(key) || keepKeys.has(base);
    // Backend messages are looked up whole/partially at runtime: t(message). Short generic words would match by accident.
    const inBackend = key.length >= 8 && /\s|[A-Z]/.test(key) && backendText.includes(key);
    if (!referenced && !inBackend && !keepPatterns.some((re) => re.test(key)) && !keepPrefixes.some((p) => key.startsWith(p))) {
      add('unused', severity, `locales/${SOURCE_LOCALE}.json`, `unused key: "${short(key)}" (remove with: npm run i18n:prune)`, key);
    }
  }
}

// --- report -------------------------------------------------------------------
const errors = findings.filter((f) => f.severity === 'error');
const warnings = findings.filter((f) => f.severity === 'warning');

if (JSON_OUT) {
  console.log(JSON.stringify({ errors: errors.length, warnings: warnings.length, findings }, null, 2));
} else {
  const byCheck = new Map();
  for (const f of findings) {
    if (!byCheck.has(f.check)) byCheck.set(f.check, []);
    byCheck.get(f.check).push(f);
  }
  for (const [check, list] of byCheck) {
    console.log(`\n${list[0].severity === 'error' ? '✖' : '⚠'} ${check} (${list.length})`);
    // warnings are summarised unless --verbose; errors always list (first 50)
    const limit = VERBOSE ? Infinity : list[0].severity === 'error' ? 50 : 0;
    for (const f of list.slice(0, limit)) console.log(`  ${f.where}  ${f.message}`);
    if (list.length > limit) console.log(`  … ${list.length - limit} not shown (--verbose or --json for the full list)`);
  }
  console.log(`\ni18n lint: ${errors.length} error(s), ${warnings.length} warning(s) — ${Object.keys(used).length || used.size} keys referenced, ${Object.keys(source).length} in catalogue, ${localeCodes.length} locales`);
}
process.exit(errors.length ? 1 : 0);
