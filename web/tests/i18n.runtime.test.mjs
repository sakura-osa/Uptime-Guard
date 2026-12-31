/**
 * Runtime tests for src/js/i18n.js (i18next wrapper) in a jsdom environment.
 * Run with: npm test
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

let i18n;
let footer;

before(async () => {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Uptime Guard · Administration</title></head><body>
      <div class="dashboard-header"><div></div><div id="right"></div></div>
      <h1 id="h">Save</h1>
      <button id="b" title="Pause" data-i18n="[aria-label]Close;Resume">x</button>
      <span id="ignored" data-i18n-ignore>Save</span>
      <div id="panel-settings">
        <label id="lang-slot" class="form-control" data-ug-language-settings data-i18n-ignore>
          <span data-ug-language-label>Language</span>
          <p data-i18n-note="Language help text">Language help text</p>
        </label>
      </div>
      <span id="version"></span>
      <table><thead><tr><th id="th-dnd" data-i18n-context="column">DND Exempt</th></tr></thead></table>
    </body></html>`,
    { url: 'http://localhost/', pretendToBeVisual: true }
  );
  const w = dom.window;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent']) {
    globalThis[k] = w[k];
  }
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, url);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  i18n = await import(pathToFileURL(path.join(SRC, 'js', 'i18n.js')).href);
  footer = await import(pathToFileURL(path.join(SRC, 'js', 'utils', 'footer.js')).href);
  await i18n.initI18n();
});

test('initialises in English with all manifest languages', () => {
  assert.equal(i18n.getLanguage(), 'en');
  assert.deepEqual(i18n.getSupportedLanguages().map((l) => l.code), ['en', 'zh-CN', 'zh-TW', 'ja']);
});

test('t(): lookup, interpolation, plurals, fallbacks', () => {
  assert.equal(i18n.t('Save'), 'Save');
  assert.equal(i18n.t('{{n}} targets', { n: 5 }), '5 targets');
  assert.equal(i18n.t('entity_count', { count: 1 }), '1 target');
  assert.equal(i18n.t('entity_count', { count: 3 }), '3 targets');
  assert.equal(i18n.t('No such key {{x}}', { x: 1 }), 'No such key 1');
  assert.equal(i18n.t('No such key', 'Fallback text'), 'Fallback text');
  assert.equal(i18n.t('No such key', {}, 'Fallback text'), 'Fallback text');
});


test('setLanguage(): translates DOM, persists, updates <html>, fires event', async () => {
  let eventLanguage = null;
  window.addEventListener('ug:languagechange', (e) => { eventLanguage = e.detail.language; }, { once: true });
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(i18n.getLanguage(), 'zh-CN');
  assert.equal(eventLanguage, 'zh-CN');
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(localStorage.getItem('UG_Language'), 'zh-CN');
  assert.equal(i18n.t('Save'), '保存');
  assert.equal(document.getElementById('h').textContent, '保存');
  assert.equal(document.getElementById('b').getAttribute('title'), '暂停');
  assert.equal(document.getElementById('b').getAttribute('aria-label'), '关闭');
  assert.equal(document.getElementById('ignored').textContent, 'Save', 'data-i18n-ignore subtree untouched');
});

test('dynamically inserted nodes are translated; app rewrites are not clobbered', async () => {
  const p = document.createElement('p');
  p.textContent = 'Pause';
  document.body.append(p);
  await tick();
  assert.equal(p.textContent, '暂停');
  p.firstChild.nodeValue = 'custom text';
  await tick();
  await i18n.setLanguage('zh-TW');
  await tick();
  assert.equal(p.textContent, 'custom text');
  assert.equal(document.getElementById('h').textContent, '儲存');
});

test('switching back to English restores the original source text', async () => {
  await i18n.setLanguage('en');
  await tick();
  assert.equal(document.getElementById('h').textContent, 'Save');
  assert.equal(document.getElementById('b').getAttribute('title'), 'Pause');
});

test('document <title> follows the language', async () => {
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(document.title, 'Uptime Guard · 管理');
  await i18n.setLanguage('en');
  await tick();
  assert.equal(document.title, 'Uptime Guard · Administration');
});

test('language controls are installed exactly once', () => {
  assert.equal(document.querySelectorAll('[data-ug-language-menu]').length, 1);
  assert.equal(document.querySelectorAll('[data-ug-language-settings]').length, 1);
});

test('language select lives in the Appearance slot (first form control), styled like its siblings', () => {
  const slot = document.getElementById('lang-slot');
  const select = slot.querySelector('[data-ug-language-select]');
  assert.ok(select, 'select injected into the declared slot');
  assert.equal(select.nextElementSibling?.getAttribute('data-i18n-note'), 'Language help text', 'help text appears immediately below the selector');
  assert.match(select.className, /select-sm/);
  assert.match(select.className, /w-full/);
  assert.equal(document.querySelectorAll('#panel-settings > [data-ug-language-settings]').length, 1, 'no extra wrapper is prepended');
  assert.equal(select.hasAttribute('name'), false, 'must never be collected into the saved config');
});

test('footer text is repainted when the language changes', async () => {
  footer.applyFooterVersion({ version: '1.0', db_mode: 'sqlite' });
  assert.equal(document.getElementById('version').textContent, 'V1.0 - db: sqlite');
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(document.getElementById('version').textContent, 'V1.0 - 数据库:sqlite');
  await i18n.setLanguage('zh-TW');
  await tick();
  assert.equal(document.getElementById('version').textContent, 'V1.0 - 資料庫:sqlite');
  await i18n.setLanguage('en');
  await tick();
  assert.equal(document.getElementById('version').textContent, 'V1.0 - db: sqlite');
});

test('context translation: table header "DND Exempt" is shorter than the label elsewhere', async () => {
  await i18n.setLanguage('zh-CN');
  assert.equal(i18n.t('DND Exempt'), '忽略免打扰');
  assert.equal(i18n.t('DND Exempt', { context: 'column' }), '免打扰');
  await i18n.setLanguage('zh-TW');
  assert.equal(i18n.t('DND Exempt'), '忽略勿擾');
  assert.equal(i18n.t('DND Exempt', { context: 'column' }), '勿擾');
  await i18n.setLanguage('en');
  assert.equal(i18n.t('DND Exempt', { context: 'column' }), 'DND Exempt');
});

test('getSourceText returns the English source even after the DOM layer translated the node', async () => {
  await i18n.setLanguage('zh-CN');
  await tick();
  const th = document.getElementById('th-dnd');
  assert.notEqual(th.textContent, 'DND Exempt', 'the DOM layer translated it');
  assert.equal(i18n.getSourceText(th), 'DND Exempt');
  await i18n.setLanguage('en');
});

test('pager wording: Rows / Rows per page', async () => {
  await i18n.setLanguage('zh-CN');
  assert.equal(i18n.t('Rows'), '行数'); // Mainland: 行 = row
  assert.equal(i18n.t('Rows per page'), '每页行数');
  await i18n.setLanguage('zh-TW');
  assert.equal(i18n.t('Rows'), '列數'); // Taiwan: 列 = row, 欄 = column
  assert.equal(i18n.t('Rows per page'), '每頁列數');
  await i18n.setLanguage('en');
});

test('backend check-type descriptions are translated', async () => {
  await i18n.setLanguage('zh-TW');
  assert.equal(i18n.t('TCP port accepts connections'), 'TCP 連接埠可接受連線');
  await i18n.setLanguage('en');
});

test('sortable header pattern (admin tables): capture English source once, re-render on language change', async () => {
  // Mirrors updateSortHeaders() in admin/entitiesApp.js and groupsApp.js
  document.body.insertAdjacentHTML('beforeend', '<table><thead id="sort-thead"><tr><th data-sort="check_enabled">Check</th><th data-sort="dnd_exempt" data-i18n-context="column">DND Exempt</th></tr></thead></table>');
  const thead = document.getElementById('sort-thead');
  const paint = () =>
    thead.querySelectorAll('[data-sort]').forEach((th) => {
      if (!th.dataset.label) th.dataset.label = i18n.getSourceText(th).replace(/[\s▲▼]+$/g, '').trim();
      const label = i18n.t(th.dataset.label, th.dataset.i18nContext ? { context: th.dataset.i18nContext } : {});
      th.innerHTML = `${label}<span class="text-muted"></span>`;
    });
  window.addEventListener('ug:languagechange', paint);
  await i18n.setLanguage('zh-CN');
  await tick();
  paint();
  const labels = () => [...thead.querySelectorAll('th')].map((th) => th.textContent);
  assert.deepEqual(labels(), ['检查', '免打扰']);
  assert.equal(thead.querySelectorAll('th')[0].dataset.label, 'Check', 'dataset keeps the English source');
  await i18n.setLanguage('zh-TW');
  await tick();
  assert.deepEqual(labels(), ['檢查', '勿擾']);
  await i18n.setLanguage('en');
  await tick();
  assert.deepEqual(labels(), ['Check', 'DND Exempt']);
  window.removeEventListener('ug:languagechange', paint);
});

test('filter label with data-i18n + context follows the language like the table header', async () => {
  document.body.insertAdjacentHTML('beforeend', `<span id="flt" data-i18n="DND Exempt" data-i18n-opts='{"context":"column"}'>DND Exempt</span>`);
  const flt = document.getElementById('flt');
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(flt.textContent, '免打扰');
  await i18n.setLanguage('zh-TW');
  await tick();
  assert.equal(flt.textContent, '勿擾');
  await i18n.setLanguage('en');
  await tick();
  assert.equal(flt.textContent, 'DND Exempt');
});

test('data-i18n: a sentence containing ";" is one key; "[attr]key;text key" still splits', async () => {
  document.body.insertAdjacentHTML('beforeend', '<p id="semi" data-i18n="First part; second part">First part; second part</p><button id="multi" data-i18n="[title]Pause;Resume">x</button>');
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(document.getElementById('semi').textContent, 'First part; second part', 'unknown key is left whole, not split');
  assert.equal(document.getElementById('multi').getAttribute('title'), '暂停');
  assert.equal(document.getElementById('multi').textContent, '恢复');
  await i18n.setLanguage('en');
});

test('login screen uses the shared language menu and follows language changes', async () => {
  const { requestApiLogin } = await import(
    pathToFileURL(path.join(SRC, 'js', 'auth', 'loginPage.js')).href
  );
  const hadGlassOptIn = document.body.classList.contains('ug-glass');
  const login = requestApiLogin({ invalid: true });
  const overlay = document.querySelector('[data-api-login]');
  assert.ok(overlay);
  assert.ok(document.body.classList.contains('ug-glass'));
  assert.ok(overlay.classList.contains('modal'));
  assert.ok(overlay.classList.contains('modal-open'));
  assert.ok(overlay.querySelector('section').classList.contains('modal-box'));
  assert.ok(overlay.querySelector('form').classList.contains('flex'));
  assert.ok(overlay.querySelector('#api-login-token').classList.contains('input-sm'));
  const remember = overlay.querySelector('#api-login-remember');
  assert.ok(remember);
  assert.ok(remember.parentElement.classList.contains('form-control'));
  assert.equal(remember.checked, false);
  assert.equal(remember.nextElementSibling.textContent, 'Keep me logged in');
  assert.deepEqual(
    [...overlay.querySelectorAll('[data-ug-language-option]')].map((option) => option.dataset.ugLanguageOption),
    ['en', 'zh-CN', 'zh-TW', 'ja'],
  );

  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(overlay.querySelector('h1').textContent, '登录 Uptime Guard');
  assert.equal(overlay.querySelector('#api-login-username').previousElementSibling.textContent, '用户名');
  assert.equal(remember.nextElementSibling.textContent, '保持登录状态');
  assert.match(overlay.querySelector('[role="alert"]').textContent, /令牌无效/);
  remember.checked = true;
  remember.dispatchEvent(new window.Event('change'));
  assert.equal(
    overlay.querySelector('#api-login-note').textContent,
    '选择后，API 令牌会保存在此浏览器中，关闭浏览器后仍可使用。',
  );

  await i18n.setLanguage('zh-TW');
  await tick();
  assert.equal(overlay.querySelector('h1').textContent, '登入 Uptime Guard');
  assert.equal(remember.nextElementSibling.textContent, '保持登入狀態');

  const token = overlay.querySelector('#api-login-token');
  token.value = 'test-token';
  overlay.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(await login, 'test-token');
  assert.equal(document.body.classList.contains('ug-glass'), hadGlassOptIn);
  await i18n.setLanguage('en');
});
