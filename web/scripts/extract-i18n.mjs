#!/usr/bin/env node
/**
 * Extract candidate user-facing strings from web/src for the i18n catalogue.
 *
 * Heuristics (tuned for this vanilla ES-module codebase):
 *   - String literals in t("…") / t('…')
 *   - data-i18n="…" attributes
 *   - Quoted English phrases assigned to textContent / innerHTML / title / aria-label / placeholder
 *   - Template-literal fragments that look like UI copy (start with capital letter, contain spaces)
 *
 * Output modes:
 *   default     – print candidates not yet in en.json
 *   --all       – print every candidate
 *   --json      – machine-readable JSON
 *   --write     – merge new candidates into en.json (value = key) and stub other locales
 *
 * Usage:
 *   node scripts/extract-i18n.mjs
 *   node scripts/extract-i18n.mjs --write
 *   node scripts/extract-i18n.mjs --json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const srcDir = path.join(ROOT, 'src');
const localeDir = path.join(srcDir, 'locales');
const enPath = path.join(localeDir, 'en.json');

const args = new Set(process.argv.slice(2));
const SHOW_ALL = args.has('--all');
const JSON_OUT = args.has('--json');
const WRITE = args.has('--write');

const JUNK_RE = [
  /^[a-z0-9_.:#\[\]()<>/"'= -]+$/i, // pure selectors / classes when no space+capital
  /https?:\/\//,
  /^[MmLlHhVvCcSsQqTtAaZz0-9\s,.-]+$/, // SVG path
  /function |return |import |export |const |let |var |async |await /,
  /node_modules|locales\/|check-i18n|extract-i18n/,
  /^[\d.]+$/,
  /^[a-z]+-[a-z0-9-]+$/, // css-like tokens
];

function looksLikeUi(s) {
  if (!s || typeof s !== 'string') return false;
  const t = s.trim();
  if (t.length < 2 || t.length > 120) return false;
  if (!/[A-Za-z\u4e00-\u9fff]/.test(t)) return false;
  // Reject template-literal / interpolation noise
  if (/\$\{|`|\$\{/.test(t)) return false;
  if (/^[\$\{]/.test(t) || t.includes('${')) return false;
  if (/escapeHTML|\?\s*:/.test(t)) return false;
  for (const re of JUNK_RE) {
    if (re.test(t) && !/\s/.test(t) && t.length < 40) return false;
  }
  const shortOk = /^(OK|Save|Cancel|Close|Delete|Edit|Add|Create|Update|Refresh|Search|Filter|Name|Status|Actions|Loading|Error|Yes|No|All|None|Back|Next|Prev|Submit|Reset|Apply|Remove|Clone|Pause|Resume|Mute|Unmute)$/i;
  if (shortOk.test(t)) return true;
  if (/\s/.test(t) && /[A-Za-z]/.test(t)) return true;
  if (/^[A-Z][a-z]+/.test(t) && t.length >= 4) return true;
  return false;
}

function walk(dir, files = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (['locales', 'node_modules', 'dist', 'images', 'css', 'vendor'].includes(name)) continue;
      walk(full, files);
    } else if (/\.(js|html|mjs)$/.test(name)) {
      files.push(full);
    }
  }
  return files;
}

const candidates = new Map(); // key -> { file, line }

function add(key, file, line) {
  if (!looksLikeUi(key)) return;
  if (!candidates.has(key)) candidates.set(key, { file: path.relative(ROOT, file), line });
}

/** Drop comments so documentation examples are not reported as UI strings. */
function stripComments(text, file) {
  if (file.endsWith('.html')) return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

for (const file of walk(srcDir)) {
  const text = stripComments(fs.readFileSync(file, 'utf8'), file);
  const lines = text.split(/\n/);

  // t("key") / t('key')
  for (const m of text.matchAll(/\bt\s*\(\s*(['"])([^'"]+)\1/g)) {
    const idx = m.index;
    const line = text.slice(0, idx).split('\n').length;
    add(m[2], file, line);
  }
  // data-i18n="key"
  for (const m of text.matchAll(/data-i18n\s*=\s*(['"])([^'"]+)\1/g)) {
    const line = text.slice(0, m.index).split('\n').length;
    add(m[2], file, line);
  }
  // title / aria-label / placeholder / alt = "…"
  for (const m of text.matchAll(/\b(?:title|aria-label|placeholder|alt)\s*=\s*(['"])([^'"]+)\1/gi)) {
    const line = text.slice(0, m.index).split('\n').length;
    add(m[2], file, line);
  }
  // textContent = "…" / innerText = "…"
  for (const m of text.matchAll(/\b(?:textContent|innerText)\s*=\s*(['"])([^'"]+)\1/g)) {
    const line = text.slice(0, m.index).split('\n').length;
    add(m[2], file, line);
  }
  // HTML text nodes between tags: >Something<
  if (file.endsWith('.html')) {
    for (const m of text.matchAll(/>(\s*[A-Z][^<>{]{1,80}?)\s*</g)) {
      const s = m[1].replace(/\s+/g, ' ').trim();
      if (s) {
        const line = text.slice(0, m.index).split('\n').length;
        add(s, file, line);
      }
    }
  }
}

const en = fs.existsSync(enPath) ? JSON.parse(fs.readFileSync(enPath, 'utf8')) : {};
const enKeys = new Set(Object.keys(en));

const all = [...candidates.entries()].sort((a, b) => a[0].localeCompare(b[0]));
const missing = all.filter(([k]) => !enKeys.has(k));
const list = SHOW_ALL ? all : missing;

if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        totalCandidates: all.length,
        alreadyInEn: all.length - missing.length,
        missing: missing.length,
        items: list.map(([key, loc]) => ({ key, ...loc })),
      },
      null,
      2
    )
  );
} else {
  console.log(
    `Candidates: ${all.length} | already in en.json: ${all.length - missing.length} | new: ${missing.length}`
  );
  for (const [key, loc] of list) {
    console.log(`  [${loc.file}:${loc.line}] ${key}`);
  }
}

if (WRITE && missing.length) {
  for (const [key] of missing) {
    en[key] = key;
  }
  // stable-ish sort: keep existing order, append new at end sorted
  const ordered = {};
  for (const k of Object.keys(en)) ordered[k] = en[k];
  fs.writeFileSync(enPath, JSON.stringify(ordered, null, 2) + '\n');
  console.log(`\nWrote ${missing.length} new key(s) to en.json`);

  // Stub other locales
  for (const name of fs.readdirSync(localeDir)) {
    if (!name.endsWith('.json') || name === 'en.json' || name === 'manifest.json') continue;
    const p = path.join(localeDir, name);
    const loc = JSON.parse(fs.readFileSync(p, 'utf8'));
    let added = 0;
    for (const [key] of missing) {
      if (!(key in loc)) {
        loc[key] = key; // placeholder = English; translator fills later
        added++;
      }
    }
    if (added) {
      fs.writeFileSync(p, JSON.stringify(loc, null, 2) + '\n');
      console.log(`Stubbed ${added} key(s) in ${name}`);
    }
  }
}
