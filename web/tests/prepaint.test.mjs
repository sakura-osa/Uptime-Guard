/**
 * First paint must already show the right page. Three things used to depend on JS that runs several network
 * round-trips after the first paint, and flashed a wrong state until then:
 *   1. admin.html showed Targets before Settings (or any other destination),
 *   2. every page showed the sun (light) theme icon before the real one,
 *   3. the main menu did not (or wrongly) mark the current page.
 * The state is now applied by inline scripts / CSS keyed on <html> attributes; these tests check that state without
 * running any module, and that it equals what the navigation controller renders afterwards.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { RESOLVE_TABLE } from './helpers/adminUrls.mjs';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const adminHtml = read('admin.html');
const inlineScripts = (html) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

// the controller (and i18n.js behind it) needs DOM globals at import time
const boot = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent', 'HTMLElement']) {
  globalThis[k] = boot.window[k];
}
Object.defineProperty(globalThis, 'navigator', { value: boot.window.navigator, configurable: true });
const { createAdminNav } = await import('../src/js/admin/adminNav.js');

const PANELS = ['entities', 'groups', 'notifications', 'events', 'settings', 'data'];

/** What a visitor would see of the admin chrome. */
function snapshot(doc) {
  const visible = (el) => !el.classList.contains('hidden');
  return {
    section: doc.documentElement.getAttribute('data-admin-section'),
    nav: doc.documentElement.getAttribute('data-nav'),
    title: doc.title,
    panels: PANELS.filter((id) => visible(doc.getElementById(`panel-${id}`))),
    tabs: [...doc.querySelectorAll('[data-nav-tab]')].filter(visible).map((b) => b.dataset.navTab),
    activeTab: [...doc.querySelectorAll('[data-nav-tab].tab-active')].map((b) => b.dataset.navTab),
    selectedTabs: [...doc.querySelectorAll('[data-nav-tab][aria-selected="true"]')].map((b) => b.dataset.navTab),
    viewBarShown: visible(doc.getElementById('notifications-view-bar')),
    activeView: [...doc.querySelectorAll('[data-nav-view].tab-active')].map((b) => b.dataset.navView),
    cards: [...doc.querySelectorAll('[data-ops-card]')].filter(visible).map((c) => c.dataset.opsCard),
    current: [...doc.querySelectorAll('a[data-nav-key][aria-current="page"]')].map((a) => a.dataset.navKey),
  };
}

/** The page as the browser paints it: static markup plus the inline scripts, no modules. */
function firstPaint(search) {
  const dom = new JSDOM(adminHtml, { url: `http://localhost/admin.html${search}`, runScripts: 'outside-only' });
  for (const script of inlineScripts(adminHtml).filter((s) => s.includes('data-admin-section'))) dom.window.eval(script);
  return snapshot(dom.window.document);
}

/** The page after adminNav.start(), i.e. once the modules have loaded. */
async function afterController(search) {
  const dom = new JSDOM(adminHtml, { url: `http://localhost/admin.html${search}` });
  const nav = createAdminNav({ apps: {}, win: dom.window, doc: dom.window.document });
  await nav.start();
  return snapshot(dom.window.document);
}

// ---------------------------------------------------------------- admin.html

test('the static markup shows no panel, no tab and no active mark until the URL has been applied', () => {
  const doc = new JSDOM(adminHtml).window.document;
  const snap = snapshot(doc);
  assert.deepEqual(snap.panels, []);
  assert.deepEqual(snap.tabs, []);
  assert.deepEqual(snap.activeTab, []);
  assert.deepEqual(snap.selectedTabs, []);
  assert.deepEqual(snap.current, []);
});

for (const [search] of RESOLVE_TABLE) {
  test(`first paint equals the rendered page for ${search || '(empty)'}`, async () => {
    assert.deepEqual(firstPaint(search), await afterController(search));
  });
}

test('a Settings URL paints Settings, never Targets, on the first frame', () => {
  for (const search of ['?section=settings', '?tab=settings', '?section=settings&tab=alerting']) {
    const first = firstPaint(search);
    assert.deepEqual(first.panels, ['settings'], search);
    assert.equal(first.nav, 'settings');
    assert.deepEqual(first.current, ['settings']);
    assert.equal(first.tabs.includes('targets'), false);
  }
  assert.deepEqual(firstPaint('?section=settings&tab=monitoring').cards, ['checkers', 'connection', 'scheduler']);
});

test('deep links paint their own destination, not the Targets default', () => {
  assert.deepEqual(firstPaint('?tab=events&entity_id=7').panels, ['events']);
  assert.deepEqual(firstPaint('?section=administration&tab=data&view=backups').panels, ['data']);
  assert.deepEqual(firstPaint('?section=administration&tab=groups').panels, ['groups']);
  assert.deepEqual(firstPaint('').panels, ['entities']);
});

// ---------------------------------------------------------------- main menu mark

test('every page marks its own main-menu entry before any JS runs', () => {
  const expected = { 'index.html': 'dashboard', 'reports.html': 'analytics', 'system.html': 'system' };
  for (const [file, key] of Object.entries(expected)) {
    const doc = new JSDOM(read(file)).window.document;
    assert.equal(doc.documentElement.getAttribute('data-nav'), key, `${file}: <html data-nav>`);
    assert.deepEqual(
      [...doc.querySelectorAll('a[data-nav-key][aria-current="page"]')].map((a) => a.dataset.navKey),
      [key],
      `${file}: exactly one menu entry is current`,
    );
  }
});

test('the CSS marks the entry named by <html data-nav> for every main-menu key', () => {
  const css = read('css/input.css');
  for (const key of ['dashboard', 'settings', 'administration', 'analytics', 'system']) {
    assert.match(css, new RegExp(`html\\[data-nav="${key}"\\] a\\[data-nav-key="${key}"\\]`), `rule for ${key}`);
  }
});

test('no code outside the CSS decides which menu entry is highlighted (the old i18n.js function is gone)', () => {
  assert.equal(read('js/i18n.js').includes('highlightMainNav'), false);
});

// ---------------------------------------------------------------- theme icon

const THEME_PAGES = ['index.html', 'admin.html', 'reports.html', 'system.html'];

function themeAttribute(file, stored) {
  const html = read(file);
  const dom = new JSDOM(html, { url: `http://localhost/${file}`, runScripts: 'outside-only' });
  for (const [key, value] of Object.entries(stored)) dom.window.localStorage.setItem(key, value);
  for (const script of inlineScripts(html).filter((s) => s.includes('UG_ThemeSelection'))) dom.window.eval(script);
  return dom.window.document.documentElement.getAttribute('data-theme-selection');
}

test('the head script of every page picks the icon from the stored selection, else from the last visit', () => {
  for (const file of THEME_PAGES) {
    assert.equal(themeAttribute(file, {}), null, `${file}: nothing stored, the markup default stays`);
    assert.equal(themeAttribute(file, { UG_ThemeSelection: 'dark' }), 'dark', file);
    assert.equal(themeAttribute(file, { UG_ThemeEffective: 'auto' }), 'auto', `${file}: site default of the last visit`);
    assert.equal(themeAttribute(file, { UG_ThemeSelection: 'light', UG_ThemeEffective: 'auto' }), 'light', `${file}: the user's choice wins`);
    assert.equal(themeAttribute(file, { UG_ThemeSelection: 'neon' }), null, `${file}: unknown values are ignored`);
  }
});

test('the CSS has an icon rule for each theme selection the menu offers', () => {
  const css = read('css/input.css');
  const modes = new Set([...read('index.html').matchAll(/data-icon-for="(\w+)"/g)].map((m) => m[1]));
  assert.deepEqual([...modes].sort(), ['auto', 'dark', 'light', 'system']);
  for (const mode of modes) {
    assert.match(css, new RegExp(`html\\[data-theme-selection="${mode}"\\] \\.theme-mode-icon\\[data-icon-for="${mode}"\\]`), mode);
  }
  assert.match(css, /html\[data-theme-selection\] \.theme-mode-icon\s*\{\s*display:\s*none/);
});

test('bindTheme keeps the attribute and the cache in step with the icon it paints', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'http://localhost/index.html' });
  const { window } = dom;
  for (const k of ['window', 'document', 'localStorage', 'Node', 'Element', 'CustomEvent', 'HTMLElement']) globalThis[k] = window[k];
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.matchMedia = window.matchMedia;
  const { bindTheme } = await import('../src/js/events/theme.js');

  // site default only: the cache records it for the next visit
  bindTheme({ config: { default_theme: 'dark' } })();
  assert.equal(window.document.documentElement.getAttribute('data-theme-selection'), 'dark');
  assert.equal(window.localStorage.getItem('UG_ThemeEffective'), 'dark');
  const shown = [...window.document.querySelectorAll('.theme-mode-icon')].filter((i) => !i.classList.contains('hidden')).map((i) => i.dataset.iconFor);
  assert.deepEqual(shown, ['dark']);

  // the user picks a mode from the menu
  const unbind = bindTheme({ config: { default_theme: 'dark' } });
  window.document.querySelector('.theme-mode-option[data-theme-mode="light"]').click();
  assert.equal(window.document.documentElement.getAttribute('data-theme-selection'), 'light');
  assert.equal(window.localStorage.getItem('UG_ThemeEffective'), 'light');
  assert.equal(window.localStorage.getItem('UG_ThemeSelection'), 'light');
  unbind();
});

// ---------------------------------------------------------------- cascade

/** Brace depth at a character offset, ignoring comments: 0 = not inside any @layer / @media / rule. */
function braceDepthAt(css, index) {
  let depth = 0;
  for (let i = 0; i < index; i++) {
    if (css.startsWith('/*', i)) i = css.indexOf('*/', i) + 1;
    else if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
  }
  return depth;
}

test('the pre-paint icon and menu rules are unlayered, so they beat the .hidden utility and daisyUI menu rules', () => {
  // A rule inside @layer base loses to `.hidden` (utilities layer): the dark icon, hidden in the static markup,
  // would never show before JS runs. Only unlayered CSS wins over every layer.
  const css = read('css/input.css');
  for (const rule of ['html[data-theme-selection] .theme-mode-icon {', 'html[data-theme-selection="dark"] .theme-mode-icon[data-icon-for="dark"]', 'html[data-nav="dashboard"] a[data-nav-key="dashboard"]']) {
    const at = css.indexOf(rule);
    assert.ok(at > 0, `rule present: ${rule}`);
    assert.equal(braceDepthAt(css, at), 0, `${rule} must not sit inside a @layer`);
  }
});
