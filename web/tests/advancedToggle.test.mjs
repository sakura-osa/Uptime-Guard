/**
 * Settings "Advanced" toggle (bug: the button never showed which mode was active).
 * Real admin.html markup and real i18n runtime in jsdom.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const importSrc = (...p) => import(pathToFileURL(path.join(SRC, ...p)).href);
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let i18n;
let bindAdvancedToggle;
let doc;

before(async () => {
  const html = fs.readFileSync(path.join(SRC, 'admin.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/admin.html', pretendToBeVisual: true });
  const w = dom.window;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent', 'HTMLElement']) globalThis[k] = w[k];
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, url);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  i18n = await importSrc('js', 'i18n.js');
  await i18n.initI18n();
  ({ bindAdvancedToggle } = await importSrc('js', 'admin', 'advancedToggle.js'));
  doc = w.document;
});

beforeEach(async () => {
  await i18n.setLanguage('en');
  await tick();
});

const button = () => doc.getElementById('btn-settings-advanced');
const advancedItems = () => [...doc.querySelectorAll('[data-advanced-setting]')];
const shown = () => advancedItems().filter((el) => !el.classList.contains('hidden')).length;

test('the page has advanced-only settings for the button to reveal', () => {
  assert.ok(advancedItems().length > 0);
});

test('the static markup already says the mode is off', () => {
  const markup = fs.readFileSync(path.join(SRC, 'admin.html'), 'utf8');
  assert.match(markup, /id="btn-settings-advanced"[^>]*aria-pressed="false"[^>]*>Advanced: Off</);
});

test('Off: label, aria-pressed and look say so, and advanced settings are hidden', () => {
  const toggle = bindAdvancedToggle({ button: button() });
  assert.equal(button().textContent.trim(), 'Advanced: Off');
  assert.equal(button().getAttribute('aria-pressed'), 'false');
  assert.equal(button().classList.contains('btn-active'), false);
  assert.equal(button().classList.contains('text-primary'), false);
  assert.equal(shown(), 0);
  toggle.dispose();
});

test('On: label, aria-pressed and look say so, and advanced settings are shown; clicking again turns it off', () => {
  const toggle = bindAdvancedToggle({ button: button() });
  button().click();
  assert.equal(button().textContent.trim(), 'Advanced: On');
  assert.equal(button().getAttribute('aria-pressed'), 'true');
  assert.equal(button().classList.contains('btn-active'), true);
  assert.equal(button().classList.contains('text-primary'), true);
  assert.equal(shown(), advancedItems().length);
  assert.equal(toggle.isOn(), true);

  button().click();
  assert.equal(button().textContent.trim(), 'Advanced: Off');
  assert.equal(button().getAttribute('aria-pressed'), 'false');
  assert.equal(button().classList.contains('btn-active'), false);
  assert.equal(shown(), 0);
  toggle.dispose();
});

test('the label follows the language without losing the mode', async () => {
  const toggle = bindAdvancedToggle({ button: button() });
  button().click();
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(button().textContent.trim(), '高级：开');
  assert.equal(button().getAttribute('aria-pressed'), 'true');

  button().click();
  assert.equal(button().textContent.trim(), '高级：关');

  await i18n.setLanguage('zh-TW');
  await tick();
  assert.equal(button().textContent.trim(), '進階：關');
  await i18n.setLanguage('en');
  await tick();
  assert.equal(button().textContent.trim(), 'Advanced: Off');
  toggle.dispose();
});

test('a missing button is tolerated and dispose stops reacting', () => {
  assert.equal(bindAdvancedToggle({ button: null }), null);
  const toggle = bindAdvancedToggle({ button: button() });
  toggle.dispose();
  button().click();
  assert.equal(button().textContent.trim(), 'Advanced: Off');
});
