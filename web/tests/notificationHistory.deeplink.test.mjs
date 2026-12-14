/**
 * Notification history view: deep-link parameters (URL model) and the filters they fill,
 * driven through the real admin.html in jsdom with a fake backend behind fetch.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const html = fs.readFileSync(path.join(SRC, 'admin.html'), 'utf8');
const mod = (...p) => import(pathToFileURL(path.join(SRC, 'js', ...p)).href);
const settle = async (n = 6) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 3));
};

let resolveAdminState;
let toAdminSearch;
let i18n;
let createNotificationEventsApp;
let doc;
let requests;
let app;

before(async () => {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const w = dom.window;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'sessionStorage', 'CustomEvent', 'HTMLElement']) {  
    globalThis[k] = w[k];
  }
  // The API client waits for an access token (api/apiAuth.js); without one every request blocks on the sign-in prompt.
  w.sessionStorage.setItem('UG_API_Auth_Token', 'test');
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('http://api.test')) {
      requests.push(new URL(u));
      return new Response(JSON.stringify({ total: 0, items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const file = path.join(SRC, u);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  doc = w.document;
  i18n = await mod('i18n.js');
  await i18n.initI18n();
  ({ resolveAdminState, toAdminSearch } = await mod('admin', 'adminNavModel.js'));
  ({ createNotificationEventsApp } = await mod('admin', 'notificationEventsApp.js'));
});

beforeEach(async () => {
  await i18n.setLanguage('en');
  requests = [];
  // clean slate: a clone has none of the listeners a previous test's controller attached
  const panel = doc.getElementById('panel-events');
  panel.replaceWith(panel.cloneNode(true));
  for (const id of ['ne-filter-status', 'ne-filter-type', 'ne-filter-reason', 'ne-filter-hours']) {
    doc.getElementById(id).value = '';
  }
  for (const o of doc.querySelectorAll('#ne-filter-hours option[data-extra]')) o.remove();
  app = createNotificationEventsApp({
    apiBase: 'http://api.test',
    getToken: async () => 'test-token',
  });
  await app.start({});
  await settle();
  requests = [];
});

const lastQuery = () => Object.fromEntries(requests.at(-1).searchParams);

// ---- URL model ---------------------------------------------------------------

test('history view keeps status / event_type / reason_class / hours from the URL', () => {
  const search = '?section=administration&tab=notifications&view=history&status=suppressed&reason_class=blocked&hours=6&event_type=failure&entity_id=7';
  const state = resolveAdminState(search);
  assert.deepEqual(state.params, { entity_id: '7', status: 'suppressed', event_type: 'failure', reason_class: 'blocked', hours: '6' });
  assert.equal(resolveAdminState(toAdminSearch(state)).params.reason_class, 'blocked');
});

test('the new parameters are ignored outside the history view', () => {
  const state = resolveAdminState('?section=administration&tab=notifications&view=setup&status=failed&hours=6');
  assert.deepEqual(state.params, {});
});

// ---- filters -----------------------------------------------------------------

test('deep link from the Alerts card fills status, reason class and window, then loads them', async () => {
  app.applyDeepLink({ status: 'suppressed', reason_class: 'blocked', hours: '6' });
  assert.equal(doc.getElementById('ne-filter-status').value, 'suppressed');
  assert.equal(doc.getElementById('ne-filter-reason').value, 'blocked');
  assert.equal(doc.getElementById('ne-filter-hours').value, '6');

  await app.reload();
  assert.equal(requests.length, 1);
  assert.equal(lastQuery().status, 'suppressed');
  assert.equal(lastQuery().reason_class, 'blocked');
  assert.equal(lastQuery().hours, '6');
});

test('a dashboard timespan that is not a preset becomes its own option', async () => {
  app.applyDeepLink({ status: 'failed', hours: '12' });
  const sel = doc.getElementById('ne-filter-hours');
  assert.equal(sel.value, '12');
  assert.equal(sel.selectedOptions[0].textContent, 'Last 12 hours');
  await app.reload();
  assert.equal(lastQuery().hours, '12');
});

test('a reason class in the link also narrows Status to suppressed', () => {
  app.applyDeepLink({ reason_class: 'throttled' });
  assert.equal(doc.getElementById('ne-filter-status').value, 'suppressed');
});

test('unknown or malformed link values are ignored', async () => {
  app.applyDeepLink({ status: 'bogus', event_type: 'nope', reason_class: 'x', hours: '-3' });
  for (const id of ['ne-filter-status', 'ne-filter-type', 'ne-filter-reason', 'ne-filter-hours']) {
    assert.equal(doc.getElementById(id).value, '', id);
  }
  await app.reload();
  const q = lastQuery();
  assert.ok(!('status' in q) && !('reason_class' in q) && !('hours' in q));
});

test('picking a reason class by hand switches Status to suppressed and reloads', async () => {
  const status = doc.getElementById('ne-filter-status');
  status.value = 'sent';
  const reason = doc.getElementById('ne-filter-reason');
  reason.value = 'blocked';
  reason.dispatchEvent(new doc.defaultView.Event('change'));
  await settle();
  assert.equal(status.value, 'suppressed');
  assert.equal(lastQuery().status, 'suppressed');
  assert.equal(lastQuery().reason_class, 'blocked');
});

test('changing the time range reloads with hours; All time drops it', async () => {
  const sel = doc.getElementById('ne-filter-hours');
  sel.value = '24';
  sel.dispatchEvent(new doc.defaultView.Event('change'));
  await settle();
  assert.equal(lastQuery().hours, '24');

  sel.value = '';
  sel.dispatchEvent(new doc.defaultView.Event('change'));
  await settle();
  assert.ok(!('hours' in lastQuery()));
});
