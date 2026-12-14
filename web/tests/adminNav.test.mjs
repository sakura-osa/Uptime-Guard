/**
 * admin.html navigation: state resolution (canonical and legacy URLs), history policy, unsaved-edit protection
 * and reload rules. Design: design/Information Architecture & Navigation Design.md, sections 5, 6 and 10.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { RESOLVE_TABLE, state } from './helpers/adminUrls.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src', 'admin.html'), 'utf8');

// i18n.js (imported by the controller) needs DOM globals at import time.
const boot = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent', 'HTMLElement']) {
  globalThis[k] = boot.window[k];
}
Object.defineProperty(globalThis, 'navigator', { value: boot.window.navigator, configurable: true });

const model = await import('../src/js/admin/adminNavModel.js');
const { createAdminNav } = await import('../src/js/admin/adminNav.js');
const { resolveAdminState, toAdminSearch, sectionFromSearch } = model;

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- state resolution


for (const [search, expected] of RESOLVE_TABLE) {
  test(`resolve ${search || '(empty)'}`, () => {
    assert.deepEqual(resolveAdminState(search), expected);
  });
}

test('history deep-link parameters are kept for the history view only', () => {
  assert.deepEqual(
    resolveAdminState('?tab=events&entity_id=7&incident_id=abc&foo=1'),
    state('administration', 'notifications', 'history', { entity_id: '7', incident_id: 'abc' }),
  );
  assert.deepEqual(
    resolveAdminState('?section=administration&tab=notifications&view=setup&entity_id=7'),
    state('administration', 'notifications', 'setup'),
  );
  assert.deepEqual(resolveAdminState('?section=administration&tab=groups&entity_id=7'), state('administration', 'groups'));
});

test('the canonical query string round-trips through the resolver', () => {
  for (const [, expected] of RESOLVE_TABLE) {
    assert.deepEqual(resolveAdminState(toAdminSearch(expected)), expected);
  }
  assert.equal(
    toAdminSearch(state('administration', 'notifications', 'history', { entity_id: '7' })),
    '?section=administration&tab=notifications&view=history&entity_id=7',
  );
});

test('every settings group lists real cards and every card is in exactly one group', () => {
  const cardsInHtml = [...html.matchAll(/data-ops-card="(\w+)"/g)].map((m) => m[1]);
  const grouped = Object.values(model.SETTINGS_GROUP_CARDS).flat();
  assert.deepEqual([...grouped].sort(), [...new Set(cardsInHtml)].sort());
  assert.equal(new Set(grouped).size, grouped.length);
});

// ---------------------------------------------------------------- inline <head> script agrees with the resolver

test('the inline head script picks the same section as the resolver', () => {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('data-admin-section'));
  assert.ok(script, 'head script present');
  const urls = RESOLVE_TABLE.map(([search]) => search).concat(['?tab=foo', '?section=settings&tab=alerting&x=1']);
  for (const search of urls) {
    const dom = new JSDOM('<!doctype html><html><head><title>t</title></head><body></body></html>', {
      url: `http://localhost/admin.html${search}`,
      runScripts: 'outside-only',
    });
    dom.window.eval(script);
    const section = dom.window.document.documentElement.getAttribute('data-admin-section');
    assert.equal(section, sectionFromSearch(search), `section for ${search || '(empty)'}`);
    assert.equal(dom.window.document.title === 'Uptime Guard · Settings', section === 'settings');
  }
});

// ---------------------------------------------------------------- controller

function setup(search = '') {
  const dom = new JSDOM(html, { url: `http://localhost/admin.html${search}`, pretendToBeVisual: true });
  const calls = [];
  const sim = { dirty: false, failSave: false };
  const apps = {
    entities: { reload: () => calls.push('entities.reload') },
    groups: { reload: () => calls.push('groups.reload') },
    settings: {
      reload: () => calls.push('settings.reload'),
      showGroup: (group) => calls.push(`settings.showGroup:${group}`),
      hasPendingOpsSaves: () => sim.dirty,
      flushPendingOpsSaves: async () => {
        calls.push('settings.flush');
        if (!sim.failSave) sim.dirty = false;
      },
    },
    data: {
      reload: () => calls.push('data.reload'),
      setView: (view) => calls.push(`data.setView:${view}`),
      deactivate: () => calls.push('data.deactivate'),
    },
    events: {
      reload: () => calls.push('events.reload'),
      applyDeepLink: (params) => calls.push(`events.deepLink:${JSON.stringify(params)}`),
    },
  };
  const win = dom.window;
  const doc = win.document;
  const nav = createAdminNav({ apps, win, doc });
  const visiblePanels = () =>
    ['entities', 'groups', 'notifications', 'events', 'settings', 'data'].filter(
      (id) => !doc.getElementById(`panel-${id}`).classList.contains('hidden'),
    );
  const visibleTabs = () =>
    [...doc.querySelectorAll('[data-nav-tab]')].filter((b) => !b.classList.contains('hidden')).map((b) => b.dataset.navTab);
  const activeTab = () => doc.querySelector('[data-nav-tab].tab-active')?.dataset.navTab;
  return { win, doc, nav, calls, sim, visiblePanels, visibleTabs, activeTab, url: () => win.location.pathname + win.location.search };
}

test('start: a legacy events URL is rewritten in place and shows the history view with its parameters', async () => {
  const t = setup('?tab=events&entity_id=7');
  await t.nav.start();
  assert.equal(t.url(), '/admin.html?section=administration&tab=notifications&view=history&entity_id=7');
  assert.equal(t.win.history.length, 1, 'canonicalisation replaces, never pushes');
  assert.deepEqual(t.visiblePanels(), ['events']);
  assert.deepEqual(t.visibleTabs(), ['targets', 'groups', 'notifications', 'data']);
  assert.equal(t.activeTab(), 'notifications');
  assert.equal(t.doc.getElementById('notifications-view-bar').classList.contains('hidden'), false);
  assert.equal(t.doc.querySelector('[data-nav-view].tab-active').dataset.navView, 'history');
  assert.equal(t.doc.documentElement.getAttribute('data-admin-section'), 'administration');
  assert.deepEqual(t.calls.filter((c) => c.startsWith('events.')), ['events.deepLink:{"entity_id":"7"}', 'events.reload']);
  assert.ok(t.calls.includes('data.deactivate'));
});

test('start: invalid values fall back to defaults', async () => {
  const t = setup('?section=settings&tab=bogus');
  await t.nav.start();
  assert.equal(t.url(), '/admin.html?section=settings&tab=general');
  assert.deepEqual(t.visiblePanels(), ['settings']);
  assert.deepEqual(t.visibleTabs(), ['general', 'monitoring', 'alerting', 'time-windows']);
  assert.ok(t.calls.includes('settings.showGroup:general'));
  assert.equal(t.doc.getElementById('notifications-view-bar').classList.contains('hidden'), true);
});

test('a tab click pushes one history entry; the same tab again pushes none', async () => {
  const t = setup('?section=administration&tab=targets');
  await t.nav.start();
  t.doc.getElementById('tab-groups').click();
  await tick();
  assert.equal(t.url(), '/admin.html?section=administration&tab=groups');
  assert.equal(t.win.history.length, 2);
  assert.deepEqual(t.visiblePanels(), ['groups']);
  assert.equal(t.doc.getElementById('tab-groups').getAttribute('aria-selected'), 'true');
  assert.equal(t.doc.getElementById('tab-entities').getAttribute('aria-selected'), 'false');
  t.doc.getElementById('tab-groups').click();
  await tick();
  assert.equal(t.win.history.length, 2);
});

test('Setup and Notification History are two views of one tab', async () => {
  const t = setup('?section=administration&tab=notifications');
  await t.nav.start();
  assert.deepEqual(t.visiblePanels(), ['notifications']);
  t.doc.querySelector('[data-nav-view="history"]').click();
  await tick();
  assert.equal(t.url(), '/admin.html?section=administration&tab=notifications&view=history');
  assert.deepEqual(t.visiblePanels(), ['events']);
  assert.equal(t.calls.filter((c) => c === 'events.reload').length, 1);
  t.doc.querySelector('[data-nav-view="setup"]').click();
  await tick();
  assert.deepEqual(t.visiblePanels(), ['notifications']);
  assert.equal(t.win.history.length, 3);
});

test('reload rules: entering a destination reloads it; switching Settings groups does not', async () => {
  const t = setup('?section=settings');
  await t.nav.start();
  assert.equal(t.calls.filter((c) => c === 'settings.reload').length, 1);
  t.doc.querySelector('[data-nav-tab="monitoring"]').click();
  await tick();
  t.doc.querySelector('[data-nav-tab="time-windows"]').click();
  await tick();
  assert.deepEqual(t.calls.filter((c) => c.startsWith('settings.showGroup')), [
    'settings.showGroup:general',
    'settings.showGroup:monitoring',
    'settings.showGroup:time-windows',
  ]);
  assert.equal(t.calls.filter((c) => c === 'settings.reload').length, 1, 'no reload while switching groups');
  assert.equal(t.doc.documentElement.getAttribute('data-admin-section'), 'settings');
  assert.equal(t.doc.title, 'Uptime Guard · Settings');

  await t.nav.go(state('administration', 'targets'));
  assert.ok(t.calls.includes('entities.reload'));
  assert.equal(t.doc.title, 'Uptime Guard · Administration');
});

test('Data Management: entering loads once, switching views does not, leaving stops it', async () => {
  const t = setup('?section=administration&tab=data&view=backups');
  await t.nav.start();
  assert.ok(t.calls.includes('data.setView:backups'));
  assert.equal(t.calls.filter((c) => c === 'data.reload').length, 1);
  await t.nav.go(state('administration', 'data', 'policy'));
  assert.equal(t.url(), '/admin.html?section=administration&tab=data&view=policy');
  assert.equal(t.calls.filter((c) => c === 'data.reload').length, 1);
  t.calls.length = 0;
  await t.nav.go(state('administration', 'groups'));
  assert.ok(t.calls.includes('data.deactivate'));
});

test('unsaved Settings edits are saved before navigating, by tab, section switch and menu link', async () => {
  const t = setup('?section=settings&tab=general');
  await t.nav.start();

  t.sim.dirty = true;
  t.calls.length = 0;
  t.doc.querySelector('[data-nav-tab="alerting"]').click();
  await tick();
  assert.equal(t.calls[0], 'settings.flush', 'saved before anything else happens');
  assert.equal(t.url(), '/admin.html?section=settings&tab=alerting');

  // the level-1 menu link to this page is intercepted and saved first, not a page load
  t.sim.dirty = true;
  t.calls.length = 0;
  const link = t.doc.querySelector('a[href="/admin.html?section=administration"]');
  const clickEvent = new t.win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  link.dispatchEvent(clickEvent);
  await tick();
  assert.equal(clickEvent.defaultPrevented, true);
  assert.equal(t.calls[0], 'settings.flush');
  assert.equal(t.url(), '/admin.html?section=administration&tab=targets');
});

test('a failed save cancels the navigation', async () => {
  const t = setup('?section=settings&tab=general');
  await t.nav.start();
  t.sim.dirty = true;
  t.sim.failSave = true;
  const before = t.win.history.length;
  t.doc.querySelector('[data-nav-tab="monitoring"]').click();
  await tick();
  assert.equal(t.url(), '/admin.html?section=settings&tab=general');
  assert.equal(t.win.history.length, before);
  assert.equal(t.activeTab(), 'general');
  assert.equal(await t.nav.go(state('administration', 'groups')), false);
  assert.deepEqual(t.visiblePanels(), ['settings']);
});

test('Back and Forward re-apply states without pushing; a failed save undoes the move', async () => {
  const t = setup('?section=administration&tab=targets');
  await t.nav.start();
  await t.nav.go(state('administration', 'groups'));
  await t.nav.go(state('administration', 'data', 'overview'));
  assert.equal(t.win.history.length, 3);

  t.win.history.back();
  await tick(60);
  assert.equal(t.url(), '/admin.html?section=administration&tab=groups');
  assert.deepEqual(t.visiblePanels(), ['groups']);
  assert.equal(t.win.history.length, 3, 'Back never pushes');

  t.win.history.back();
  await tick(60);
  assert.deepEqual(t.visiblePanels(), ['entities']);

  t.win.history.forward();
  await tick(60);
  assert.deepEqual(t.visiblePanels(), ['groups']);

  // unsaved edits that cannot be saved: Back is undone
  await t.nav.go(state('settings', 'general'));
  t.sim.dirty = true;
  t.sim.failSave = true;
  t.win.history.back();
  await tick(60);
  assert.equal(t.url(), '/admin.html?section=settings&tab=general');
  assert.deepEqual(t.visiblePanels(), ['settings']);
});

test('modified and external clicks are left to the browser', async () => {
  const t = setup('?section=administration&tab=targets');
  await t.nav.start();
  const link = t.doc.querySelector('a[href="/admin.html?section=settings"]');
  const ctrlClick = new t.win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
  link.addEventListener('click', (e) => e.preventDefault()); // keep jsdom from "navigating"
  link.dispatchEvent(ctrlClick);
  await tick();
  assert.equal(t.url(), '/admin.html?section=administration&tab=targets', 'ctrl-click does not navigate in place');

  const other = t.doc.querySelector('a[href="/reports.html"]');
  other.addEventListener('click', (e) => e.preventDefault());
  other.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  await tick();
  assert.equal(t.url(), '/admin.html?section=administration&tab=targets');
});

test('closing the tab asks first only while Settings edits are unsaved', async () => {
  const t = setup('?section=settings');
  await t.nav.start();
  const clean = new t.win.Event('beforeunload', { cancelable: true });
  t.win.dispatchEvent(clean);
  assert.equal(clean.defaultPrevented, false);
  t.sim.dirty = true;
  const dirty = new t.win.Event('beforeunload', { cancelable: true });
  t.win.dispatchEvent(dirty);
  assert.equal(dirty.defaultPrevented, true);
});

test('the main-menu mark follows in-page navigation between Settings and Administration', async () => {
  const t = setup('?section=settings');
  await t.nav.start();
  const mark = () => ({
    nav: t.doc.documentElement.getAttribute('data-nav'),
    current: [...t.doc.querySelectorAll('a[data-nav-key][aria-current="page"]')].map((a) => a.dataset.navKey),
  });
  assert.deepEqual(mark(), { nav: 'settings', current: ['settings'] });

  await t.nav.go(state('administration', 'targets')); // menu click, tab click or Back: the same call
  assert.deepEqual(mark(), { nav: 'administration', current: ['administration'] });

  await t.nav.go(state('settings', 'alerting'));
  assert.deepEqual(mark(), { nav: 'settings', current: ['settings'] });

  t.win.history.back();
  await tick(60);
  assert.deepEqual(mark(), { nav: 'administration', current: ['administration'] }, 'Back restores the mark too');
});

test('a legacy ?tab=settings URL marks Settings, not Administration', async () => {
  const t = setup('?tab=settings');
  await t.nav.start();
  assert.equal(t.doc.documentElement.getAttribute('data-nav'), 'settings');
  assert.deepEqual([...t.doc.querySelectorAll('a[data-nav-key][aria-current="page"]')].map((a) => a.dataset.navKey), ['settings']);
});
