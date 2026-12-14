/**
 * Settings page saves, end to end in jsdom: the real admin.html and settingsApp, a fake backend that enforces
 * the global settings generation like the real one (every PATCH bumps it; time_windows must send the current
 * value or gets 409 stale_generation).
 *
 * Regression: editing a field and then going straight to another control (this used to be "Save All") without
 * clicking anywhere else first. The click blurs the field (auto-save of its card starts) and a second save
 * follows; the two overlapping saves used to race on the generation and the user got "Settings were changed
 * elsewhere". Every edit now saves on its own (blur, leaving the card, navigation) and saves never overlap.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (ms = 250) => sleep(ms);

let i18n;
let createSettingsApp;
let doc;
let win;
let server;
let app;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function freshServer() {
  return {
    generation: 5,
    latencyMs: 25,
    patches: [], // { ns, body, expected, status }
    settings: {
      scheduler: { interval: 120, timespan_hours: 6 },
      checkers: { timeout: 10, max_concurrency: 20 },
      ui: {},
      time_windows: { maintenance: { enabled: false, rules: [] }, dnd: { enabled: false, rules: [] } },
    },
  };
}

async function fakeFetch(url, init = {}) {
  const u = new URL(String(url));
  const method = (init.method || 'GET').toUpperCase();
  if (method === 'GET') {
    if (u.pathname === '/api/v1/config/settings') return json({ ...structuredClone(server.settings), _generation: server.generation });
    if (u.pathname === '/api/v1/config/public') return json({ generation: server.generation });
    return json([]);
  }
  const m = u.pathname.match(/^\/api\/v1\/config\/settings\/([a-z_]+)$/);
  if (method === 'PATCH' && m) {
    const ns = m[1];
    const expected = u.searchParams.has('expected_generation') ? Number(u.searchParams.get('expected_generation')) : null;
    const body = JSON.parse(init.body || '{}');
    await sleep(server.latencyMs); // the write takes a moment: overlapping requests interleave
    if (server.failNext) {
      server.failNext = false;
      return json({ detail: 'boom' }, 500);
    }
    if (expected != null && expected !== server.generation) {
      server.patches.push({ ns, body, expected, status: 409 });
      return json({ detail: { code: 'stale_generation', expected, current: server.generation } }, 409);
    }
    server.settings[ns] = { ...server.settings[ns], ...body };
    server.generation += 1;
    server.patches.push({ ns, body, expected, status: 200 });
    return json({ ok: true, generation: server.generation });
  }
  return json({});
}

before(async () => {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  win = dom.window;
  for (const k of [
    'window',
    'document',
    'Node',
    'Element',
    'MutationObserver',
    'localStorage',
    'CustomEvent',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
  ]) {
    globalThis[k] = win[k];
  }
  Object.defineProperty(win.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(win.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, String(url));
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  doc = win.document;
  i18n = await mod('i18n.js');
  await i18n.initI18n();
  ({ createSettingsApp } = await mod('admin', 'settingsApp.js'));
});

beforeEach(async () => {
  await i18n.setLanguage('en');
  server = freshServer();
  // clean slate: a clone has none of the listeners a previous test's app attached
  for (const id of ['ops-settings-form']) {
    const node = doc.getElementById(id);
    node.replaceWith(node.cloneNode(true));
  }
  doc.getElementById('toast-box').innerHTML = '';
  app = createSettingsApp({
    apiBase: 'http://api.test',
    fetchImpl: fakeFetch,
    getToken: async () => 'test-token',
  });
  await app.start({});
  await settle(100);
  doc.getElementById('toast-box').innerHTML = '';
  server.patches.length = 0;
});

const field = (name) => doc.querySelector(`[name="${name}"]`);
const errors = () => [...doc.querySelectorAll('#toast-box .alert-error')].map((n) => n.textContent.trim());
const form = () => doc.getElementById('ops-settings-form');
const Ev = (type, init = {}) => new win.Event(type, { bubbles: true, cancelable: true, ...init });

/** What a browser does when the pointer goes down on another control while a text field has focus. */
function editAndLeaveField(name, value) {
  const input = field(name);
  input.focus();
  input.value = String(value);
  input.dispatchEvent(Ev('input'));
  input.dispatchEvent(Ev('change'));
  input.blur(); // focusout, nothing receives the focus (relatedTarget null)
}

const submitForm = () => form().dispatchEvent(Ev('submit'));

test('edit a field then submit the form straight away (Enter): no conflict toast, the value is saved', async () => {
  editAndLeaveField('scheduler.interval', 90);
  submitForm();
  await settle();

  assert.deepEqual(errors(), []);
  assert.equal(server.settings.scheduler.interval, 90);
  assert.ok(server.patches.every((p) => p.status === 200), JSON.stringify(server.patches));
});

test('two cards saving back to back do not overlap: the maintenance save carries the new generation', async () => {
  editAndLeaveField('scheduler.interval', 80); // scheduler save starts and bumps the generation
  const box = field('time_windows.maintenance.enabled');
  box.focus();
  box.checked = true;
  box.dispatchEvent(Ev('input'));
  box.dispatchEvent(Ev('change'));
  box.blur(); // maintenance save starts while the first is still in flight
  await settle();

  assert.deepEqual(errors(), []);
  const tw = server.patches.filter((p) => p.ns === 'time_windows');
  assert.equal(tw.length, 1);
  assert.equal(tw[0].status, 200);
  assert.equal(server.settings.scheduler.interval, 80);
  assert.equal(server.settings.time_windows.maintenance.enabled, true);
});

test('a field edited while its card is already saving is saved afterwards, not dropped', async () => {
  editAndLeaveField('scheduler.interval', 70); // card save starts (25 ms latency)
  editAndLeaveField('scheduler.timespan_hours', 12); // edited while that save is in flight
  await settle(400);

  assert.deepEqual(errors(), []);
  assert.equal(server.settings.scheduler.interval, 70);
  assert.equal(server.settings.scheduler.timespan_hours, 12);
});

test('leaving the page area (flush before navigation) after an edit saves it once', async () => {
  const input = field('scheduler.interval');
  input.focus();
  input.value = '95';
  input.dispatchEvent(Ev('input'));
  await app.flushPendingOpsSaves();

  assert.equal(server.settings.scheduler.interval, 95);
  assert.equal(app.hasPendingOpsSaves(), false);
  assert.deepEqual(errors(), []);
});

test('a failed save keeps the card pending and does not block the saves queued behind it', async () => {
  server.failNext = true;
  editAndLeaveField('scheduler.interval', 33); // fails
  await settle(150);
  assert.equal(app.hasPendingOpsSaves(), true, 'still unsaved');
  assert.equal(server.settings.scheduler.interval, 120);
  assert.equal(errors().length, 1);

  doc.getElementById('toast-box').innerHTML = '';
  await app.flushPendingOpsSaves(); // what leaving the tab does: retries and succeeds
  assert.equal(server.settings.scheduler.interval, 33);
  assert.equal(app.hasPendingOpsSaves(), false);
  assert.deepEqual(errors(), []);
});

test('there is no Save All button or hint: settings save themselves', () => {
  assert.equal(form().querySelector('[type="submit"]'), null);
  assert.equal(doc.getElementById('ops-save-hint'), null);
  assert.ok(!form().textContent.includes('Save All'));
});

test('submitting the form never reloads the page and flushes what is still pending', async () => {
  const input = field('scheduler.interval');
  input.focus();
  input.value = '61';
  input.dispatchEvent(Ev('input')); // dirty, not saved yet
  const ev = Ev('submit');
  form().dispatchEvent(ev);
  await settle();

  assert.equal(ev.defaultPrevented, true);
  assert.equal(server.settings.scheduler.interval, 61);
  assert.equal(app.hasPendingOpsSaves(), false);
});
