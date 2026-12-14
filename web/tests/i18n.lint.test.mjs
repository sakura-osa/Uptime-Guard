/**
 * Tests for scripts/lint-i18n.mjs — each check must catch a seeded defect and stay quiet on clean code.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINT = path.join(ROOT, 'scripts', 'lint-i18n.mjs');
let tmp;

const write = (rel, content) => {
  const full = path.join(tmp, 'src', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
};

function lint(extra = []) {
  let stdout;
  let status = 0;
  try {
    stdout = execFileSync(process.execPath, [LINT, '--json', '--src', path.join(tmp, 'src'), '--backend', path.join(tmp, 'none'), ...extra], { encoding: 'utf8' });
  } catch (error) {
    stdout = error.stdout;
    status = error.status;
  }
  const report = JSON.parse(stdout);
  const by = (check) => report.findings.filter((f) => f.check === check);
  return { report, by, status };
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-lint-'));
  write('locales/manifest.json', { languages: { en: {}, 'zh-CN': {}, 'zh-TW': {}, ru: {} } });
  write('locales/en.json', {
    Save: 'Save',
    Settings: 'Settings',
    'Hello {name}': 'Hello {name}',
    item_one: '{{count}} item',
    item_other: '{{count}} items',
    'Never used anywhere': 'Never used anywhere',
  });
  write('locales/zh-CN.json', { Save: '儲存', Settings: '设置', 'Hello {name}': '你好 {name}', item_one: '{{count}} 项', item_other: '{{count}} 项', 'Never used anywhere': '没用' });
  write('locales/zh-TW.json', { Save: '儲存', Settings: '设置', 'Hello {name}': '你好', item_one: '{{count}} 項', item_other: '{{count}} 項', 'Never used anywhere': '沒用' });
  write('locales/ru.json', { Save: 'Сохранить', Settings: 'Настройки', item_one: '{{count}} элемент', item_other: '{{count}} элемента' });
  write(
    'js/bad.js',
    `import { t } from "./i18n.js";
toast("Saved successfully");
el.innerHTML = \`<button title="Delete item">Remove all</button>\`;
t("Not in the catalogue");
function shadow() {
  const t = "time";
  return t("Save");
}
toast("Allowed on purpose"); // i18n-ignore
`
  );
  write(
    'js/good.js',
    `import { t, N_ } from "./i18n.js";
const LABEL = N_("Settings");
toast(t("Save"));
el.textContent = t(LABEL);
t("item", { count: 2 });
throw new Error("developer facing message");
`
  );
  write('index.html', '<html><body><p>Static text here</p><p data-i18n-ignore>Ignored text</p><span>Save</span></body></html>');
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('hardcoded: finds untranslated UI strings, honours // i18n-ignore, skips Error() messages', () => {
  const { by } = lint(['--only', 'hardcoded']);
  const texts = by('hardcoded').map((f) => f.message);
  assert.ok(texts.some((m) => m.includes('Saved successfully')), 'toast() literal');
  assert.ok(texts.some((m) => m.includes('Delete item')), 'html title attribute');
  assert.ok(texts.some((m) => m.includes('Remove all')), 'html text node');
  assert.ok(!texts.some((m) => m.includes('Allowed on purpose')), 'i18n-ignore respected');
  assert.ok(!texts.some((m) => m.includes('developer facing')), 'Error() message skipped');
  assert.ok(!by('hardcoded').some((f) => f.where.startsWith('js/good.js')), 'clean file has no findings');
});

test('static-html: flags visible text with no catalogue entry, accepts catalogued text and ignored subtrees', () => {
  const { by } = lint(['--only', 'static-html']);
  const msgs = by('static-html').map((f) => f.message);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /Static text here/);
});

test('t-scope: detects a local binding that shadows t()', () => {
  const { by } = lint(['--only', 't-scope']);
  assert.equal(by('t-scope').length, 1);
  assert.match(by('t-scope')[0].message, /shadows/);
});

test('missing-key: key used in code but absent from en.json', () => {
  const { by } = lint(['--only', 'missing-key']);
  assert.deepEqual(by('missing-key').map((f) => f.message.match(/"(.*)"/)[1]), ['Not in the catalogue']);
});

test('plural: Russian needs few/many in addition to one/other; zh needs only other', () => {
  const { by } = lint(['--only', 'plural']);
  const msgs = by('plural').map((f) => f.message).join('\n');
  assert.match(msgs, /item_few/);
  assert.match(msgs, /item_many/);
  assert.ok(by('plural').every((f) => f.where.includes('ru.json')), 'only ru is incomplete');
});

test('script: Traditional characters in zh-CN and Simplified characters in zh-TW', () => {
  const { by } = lint(['--only', 'script']);
  const where = by('script').map((f) => f.where).sort();
  assert.deepEqual(where, ['locales/zh-CN.json', 'locales/zh-TW.json']);
});

test('syntax: single-brace interpolation is rejected', () => {
  const { by } = lint(['--only', 'syntax']);
  assert.ok(by('syntax').some((f) => /single-brace/.test(f.message)));
});

test('unused: reported as warning, escalated to error with --strict', () => {
  const normal = lint(['--only', 'unused']);
  assert.ok(normal.by('unused').some((f) => f.message.includes('Never used anywhere')));
  assert.ok(normal.by('unused').every((f) => f.severity === 'warning'));
  assert.equal(normal.status, 0);
  const strict = lint(['--only', 'unused', '--strict']);
  assert.ok(strict.by('unused').every((f) => f.severity === 'error'));
  assert.equal(strict.status, 1);
});

test('the real project passes with zero errors', () => {
  const out = execFileSync(process.execPath, [LINT, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(JSON.parse(out).errors, 0);
});
