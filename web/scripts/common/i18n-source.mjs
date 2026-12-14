/**
 * Shared source analysis for the i18n tooling (AST based — no regex guessing).
 *
 *   collectKeys(srcDir) -> Map<key, string[]>   keys passed to t() / N_() / data-i18n
 *
 * Recognised in JS:   t("k"), t(cond ? "a" : "b"), N_("k"), obj.t("k")
 * Recognised in HTML: data-i18n="k", data-i18n="[attr]k;text key"
 */
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'vendor', 'locales', 'images', '.git']);

export function* walkFiles(dir, exts) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* walkFiles(full, exts);
    } else if (exts.some((e) => name.endsWith(e))) {
      yield full;
    }
  }
}

export function parseJs(code) {
  return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
}

/** Collect string literals that a (possibly conditional) expression can evaluate to. */
export function literalsOf(node, out = []) {
  if (!node) return out;
  if (node.type === 'Literal' && typeof node.value === 'string') out.push(node);
  else if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    out.push({ value: node.quasis[0].value.cooked, loc: node.loc });
  } else if (node.type === 'ConditionalExpression') {
    literalsOf(node.consequent, out);
    literalsOf(node.alternate, out);
  } else if (node.type === 'LogicalExpression') {
    literalsOf(node.left, out);
    literalsOf(node.right, out);
  }
  return out;
}

export function isTranslateCall(call) {
  const callee = call.callee;
  const name = callee.name || (callee.property && callee.property.name);
  return name === 't' || name === 'N_';
}

export function collectKeys(srcDir) {
  const used = new Map();
  const add = (key, where) => {
    if (!used.has(key)) used.set(key, []);
    used.get(key).push(where);
  };
  for (const file of walkFiles(srcDir, ['.js', '.mjs', '.html'])) {
    const rel = path.relative(srcDir, file);
    const text = fs.readFileSync(file, 'utf8');
    if (file.endsWith('.html')) {
      const stripped = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
      // data-i18n="[attr]key;text key"  and  data-i18n-note="key" (plain key, translated by settingsApp)
      for (const m of stripped.matchAll(/data-i18n(-note)?\s*=\s*"([^"]+)"/g)) {
        const line = stripped.slice(0, m.index).split('\n').length;
        const parts = m[1] || !/(^|;)\s*\[[\w:-]+\]/.test(m[2]) ? [m[2]] : m[2].split(';');
        for (const part of parts) {
          const key = part.replace(/^\[[^\]]+\]/, '').trim();
          if (key) add(key, `${rel}:${line}`);
        }
      }
      continue;
    }
    const ast = parseJs(text);
    walk.simple(ast, {
      CallExpression(call) {
        if (!isTranslateCall(call) || !call.arguments[0]) return;
        for (const lit of literalsOf(call.arguments[0])) add(lit.value, `${rel}:${lit.loc.start.line}`);
      },
    });
  }
  return used;
}

/** A key is present when it exists directly or via i18next plural suffixes. */
export function hasKey(catalogue, key) {
  return key in catalogue || `${key}_one` in catalogue || `${key}_other` in catalogue;
}

// ---------------------------------------------------------------------------
// Hard-coded string detection
// ---------------------------------------------------------------------------

const UI_PROP_KEYS = /^(label|title|message|text|description|placeholder|tooltip|hint|heading|caption|subtitle|empty|emptyText|summary|ariaLabel|aria-label|alt|msg|desc|help|reason)$/;
const UI_CALLS = /^(toast|alert|confirm|prompt|showToast|showError|notify|setStatus|setMessage|showMessage)$/;
const UI_ASSIGN = /^(textContent|innerText|title|placeholder|alt|ariaLabel)$/;
const HTML_ATTRS = 'title|aria-label|placeholder|alt|data-tip';

/** Heuristic: does this string read like user-facing prose rather than an identifier / selector / class list? */
export function looksLikeUiText(raw) {
  const text = raw.replace(/&(?:[a-z]+|#\d+);/gi, ' ').trim(); // HTML entities carry no prose
  if (/[{};]/.test(text) && /[{}]|;\s*\S/.test(text)) return false; // CSS / code fragments
  if (text.length < 2 || !/[A-Za-z]{2,}/.test(text)) return false;
  if (/^(https?:|\/|\.|#|data-|aria-)/.test(text)) return false;
  if (/^[a-z][A-Za-z0-9_]*$/.test(text)) return false; // camelCase / lower identifier
  if (/^[a-z]+(-[a-z0-9]+)+$/.test(text)) return false; // kebab-case id
  if (/^[A-Z0-9_]+$/.test(text) && !/\s/.test(text)) return false; // CONSTANT
  if (/^[\w.\-:/#[\]=>~+*,() ]*$/.test(text) && !/\s/.test(text) && !/^[A-Z][a-z]/.test(text)) return false;
  const words = text.split(/\s+/);
  // Tailwind / CSS class lists: every word looks like a utility class.
  if (words.length > 1 && words.every((w) => /^[a-z0-9:/\-[\].%_!]+$/.test(w) && /[-:]/.test(w) || /^(flex|grid|hidden|block|inline|relative|absolute|btn|badge|input|table|menu|card|modal|font-\w+|truncate)$/.test(w))) return false;
  if (/^[a-z][\w-]*(\.[\w-]+)+$/.test(text)) return false; // dotted path / module name
  return true;
}

function htmlFragments(template) {
  // template uses \0N\0 placeholders for ${} expressions
  const found = [];
  const stripped = template.replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
  for (const m of stripped.matchAll(/>([^<>]+)(?=<)/g)) {
    const text = m[1].replace(/\s+/g, ' ').trim();
    if (/[A-Za-z]{2,}/.test(text.replace(/\0\d+\0/g, '')) && looksLikeUiText(text.replace(/\0\d+\0/g, 'X'))) found.push({ kind: 'text', text });
  }
  const attrRe = new RegExp(`\\b(${HTML_ATTRS})\\s*=\\s*"([^"]*)"`, 'g');
  for (const m of stripped.matchAll(attrRe)) {
    const text = m[2].trim();
    if (/[A-Za-z]{2,}/.test(text.replace(/\0\d+\0/g, '')) && looksLikeUiText(text.replace(/\0\d+\0/g, 'X'))) found.push({ kind: `attr ${m[1]}`, text });
  }
  return found;
}

/**
 * Find user-visible strings in JS that are not wrapped in t() / N_().
 * Suppress with `// i18n-ignore` on the same or the previous line, or via config.ignoreStrings.
 * Returns [{ file, line, kind, text }]
 */
export function findHardcoded(srcDir, { ignoreStrings = [], ignoreFiles = [] } = {}) {
  const ignoreSet = new Set(ignoreStrings);
  const results = [];
  for (const file of walkFiles(path.join(srcDir, 'js'), ['.js', '.mjs'])) {
    const rel = path.relative(srcDir, file);
    if (ignoreFiles.some((g) => rel === g || rel.startsWith(g))) continue;
    const code = fs.readFileSync(file, 'utf8');
    const lines = code.split('\n');
    const ignored = (line) => /i18n-ignore\b/.test(lines[line - 1] || '') || /i18n-ignore-next-line\b/.test(lines[line - 2] || '');
    const ast = parseJs(code);
    const report = (line, kind, text) => {
      if (ignored(line) || ignoreSet.has(text.trim())) return;
      results.push({ file: rel, line, kind, text: text.replace(/\0(\d+)\0/g, '${…}') });
    };
    walk.fullAncestor(ast, (node, _state, anc) => {
      const isLit = node.type === 'Literal' && typeof node.value === 'string';
      const isTpl = node.type === 'TemplateLiteral';
      if (!isLit && !isTpl) return;
      // climb through conditional / logical chains: t(a ? "x" : "y"), foo || "x"
      let top = node;
      let i = anc.length - 2;
      while (i >= 0 && ((anc[i].type === 'ConditionalExpression' && anc[i].test !== top) || anc[i].type === 'LogicalExpression')) {
        top = anc[i];
        i -= 1;
      }
      const parent = anc[i];
      if (!parent) return;
      if (parent.type === 'CallExpression' && isTranslateCall(parent) && parent.arguments[0] === top) return;
      if (['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration', 'ExpressionStatement'].includes(parent.type)) return;
      if ((parent.type === 'NewExpression' || parent.type === 'CallExpression') && /Error$/.test(parent.callee.name || '')) return; // developer-facing
      const text = isLit
        ? node.value
        : node.quasis.map((q, n) => q.value.cooked + (n < node.expressions.length ? `\0${n}\0` : '')).join('');
      // HTML inside template literals / strings
      if (/<[a-zA-Z][^>]*>/.test(text)) {
        for (const frag of htmlFragments(text)) report(node.loc.start.line, `html ${frag.kind}`, frag.text);
        return;
      }
      if (!looksLikeUiText(text.replace(/\0\d+\0/g, 'X'))) return;
      let kind = null;
      if (parent.type === 'CallExpression' || parent.type === 'NewExpression') {
        const name = parent.callee.name || (parent.callee.property && parent.callee.property.name);
        if (UI_CALLS.test(String(name)) && parent.arguments.includes(top)) kind = `${name}()`;
        else if (name === 'setAttribute' && parent.arguments[1] === top && new RegExp(`^(${HTML_ATTRS})$`).test(parent.arguments[0].value)) kind = `setAttribute ${parent.arguments[0].value}`;
      } else if (parent.type === 'Property' && parent.value === top && UI_PROP_KEYS.test(String(parent.key.name || parent.key.value))) {
        kind = `property ${parent.key.name || parent.key.value}`;
      } else if (parent.type === 'AssignmentExpression' && parent.right === top && parent.left.property && UI_ASSIGN.test(parent.left.property.name)) {
        kind = `.${parent.left.property.name} =`;
      } else if (parent.type === 'TemplateLiteral' && parent.expressions.includes(top) && top !== node) {
        // ${cond ? "Text" : ""} inside HTML. Attribute fragments and class tokens are not prose.
        if (/^[A-Z]/.test(text.trim()) && !/=/.test(text)) kind = 'template expression';
      }
      if (kind) report(node.loc.start.line, kind, text);
    });
  }
  return results;
}

/** Visible text / attributes in static HTML pages. Returns [{ file, line, kind, text }]. */
export function collectStaticHtmlText(srcDir) {
  const out = [];
  for (const file of walkFiles(srcDir, ['.html'])) {
    const rel = path.relative(srcDir, file);
    let text = fs.readFileSync(file, 'utf8');
    text = text
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/<(script|style|svg|code|pre|textarea)\b[\s\S]*?<\/\1>/gi, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/<[^>]*\bdata-i18n-ignore\b[^>]*>[\s\S]*?<\/[a-z0-9]+>/gi, (m) => m.replace(/[^\n]/g, ' '));
    const lineAt = (idx) => text.slice(0, idx).split('\n').length;
    for (const m of text.matchAll(/>([^<>]+)(?=<)/g)) {
      const t = m[1].replace(/\s+/g, ' ').trim();
      if (/[A-Za-z]{2,}/.test(t) && looksLikeUiText(t)) out.push({ file: rel, line: lineAt(m.index), kind: 'text', text: t });
    }
    const attrRe = new RegExp(`\\b(${HTML_ATTRS})\\s*=\\s*"([^"]*)"`, 'g');
    for (const m of text.matchAll(attrRe)) {
      const t = m[2].trim();
      if (/[A-Za-z]{2,}/.test(t) && looksLikeUiText(t)) out.push({ file: rel, line: lineAt(m.index), kind: `attr ${m[1]}`, text: t });
    }
  }
  return out;
}

/** Every string literal / HTML text node in the source — used to decide whether a catalogue key is still referenced. */
export function collectLiteralUsage(srcDir) {
  const used = new Set();
  for (const file of walkFiles(srcDir, ['.js', '.mjs'])) {
    const ast = parseJs(fs.readFileSync(file, 'utf8'));
    walk.full(ast, (node) => {
      if (node.type === 'Literal' && typeof node.value === 'string') used.add(node.value);
      else if (node.type === 'TemplateLiteral') {
        for (const q of node.quasis) {
          const v = q.value.cooked || '';
          used.add(v);
          for (const m of v.matchAll(/>([^<>]+)(?=<)/g)) used.add(m[1].replace(/\s+/g, ' ').trim());
          for (const m of v.matchAll(new RegExp(`\\b(?:${HTML_ATTRS})\\s*=\\s*"([^"]*)"`, 'g'))) used.add(m[1].trim());
        }
      }
    });
  }
  for (const f of collectStaticHtmlText(srcDir)) used.add(f.text);
  return used;
}

// ---------------------------------------------------------------------------
// t() shadowing / missing import (scope analysis)
// ---------------------------------------------------------------------------

export async function findTProblems(srcDir) {
  const espree = await import('espree');
  const escope = await import('eslint-scope');
  const problems = [];
  for (const file of walkFiles(path.join(srcDir, 'js'), ['.js'])) {
    const rel = path.relative(srcDir, file);
    if (rel === path.join('js', 'i18n.js')) continue;
    const code = fs.readFileSync(file, 'utf8');
    const ast = espree.parse(code, { ecmaVersion: 'latest', sourceType: 'module', loc: true, range: true });
    const manager = escope.analyze(ast, { ecmaVersion: 2022, sourceType: 'module' });
    const isCall = (id) => code[id.range[1]] === '(';
    for (const scope of manager.scopes) {
      for (const ref of scope.references) {
        if (ref.identifier.name !== 't' || !ref.resolved || !isCall(ref.identifier)) continue;
        const def = ref.resolved.defs[0];
        if (def && def.type !== 'ImportBinding') {
          problems.push({ file: rel, line: ref.identifier.loc.start.line, kind: def.type, message: `t() resolves to a local ${def.type} declared on line ${def.name.loc.start.line} (shadows the i18n function)` });
        }
      }
    }
    for (const ref of manager.globalScope.through) {
      if (ref.identifier.name === 't' && isCall(ref.identifier)) {
        problems.push({ file: rel, line: ref.identifier.loc.start.line, message: 't() is used but not imported from i18n.js' });
      }
    }
  }
  return problems;
}

/**
 * Text of every string literal in the backend's Python sources. The API returns English messages that the UI
 * translates by looking the whole message (or a fragment of it) up as a key, so such keys are "used" by the backend.
 */
export function collectBackendText(backendDir) {
  if (!backendDir || !fs.existsSync(backendDir)) return '';
  const chunks = [];
  const literal = /(?:[rbfu]|rf|fr)?("""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/gi;
  const walkPy = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) {
        if (!['__pycache__', 'tests', 'alembic', 'node_modules'].includes(name)) walkPy(full);
      } else if (name.endsWith('.py')) {
        for (const m of fs.readFileSync(full, 'utf8').matchAll(literal)) chunks.push(m[1]);
      }
    }
  };
  walkPy(backendDir);
  return chunks.join('\n');
}
