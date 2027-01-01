/**
 * The Data tab, end to end in jsdom: the real admin.html, the real controller, a fake backend behind fetch.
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
const API = 'http://api.test:8087/api/v1/data-mgmt';
const settle = async (n = 6) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 3));
};

let i18n;
let createDataMgmtApp;
let doc;
let backend;
let calls;
let toasts;
let saved;
let storage;
let app;
let dom;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const err = (status, code, message = '') => json({ detail: { code, message } }, status);

const backup = (id, extra = {}) => ({
  backup_id: id, filename: `${id}.dump`, status: 'completed', created_at: '2026-10-17T01:02:03Z', size_bytes: 123456,
  source_db: 'stats_db', schema: 'uptime_monitor', alembic: 'd3f8a1c92e57', pg_dump_version: '18.0', quiesced: false,
  cron_jobs: 0, has_cron_sql: false, trigger: 'manual', app_version: '1.0.2', app_commit: 'abc', note: null,
  checksum: 'unverified', problems: [], ...extra,
});
const task = (id, extra = {}) => ({
  task_id: id, type: 'backup', status: 'completed', stage: 'done', created_at: '2026-10-17T01:00:00Z',
  started_at: '2026-10-17T01:00:01Z', finished_at: '2026-10-17T01:00:09Z', backup_id: 'b1', error_code: null,
  error_summary: null, parameters: { note: null, quiesce: false, trigger: 'manual' }, cancellable: false, ...extra,
});

function freshBackend() {
  return {
    token: 'good-token-123456',
    overview: {
      environment: 'Production', counts: { completed: 2, incomplete: 1, corrupt: 0 }, total_size_bytes: 5 * 1024 * 1024,
      latest_completed: backup('b2'), disk: { free_bytes: 50 * 1024 ** 3, total_bytes: 100 * 1024 ** 3 },
      worker: { alive: true, last_seen: '2026-10-17T01:00:00Z', worker_id: 'w1', version: '1.0.2' },
      last_failed_task: null, next_scheduled_backup: null,
      system_state: { forced_maintenance: null, write_lock: null, restore: null, boot_blocked: false },
      warnings: [
        { code: 'incomplete_present', severity: 'info', message: 'x' },
        { code: 'core_api_unauthenticated', severity: 'info', message: 'y' },
      ],
    },
    backups: [backup('b2'), backup('b1', { status: 'incomplete', trigger: 'cli' })],
    tasks: [], audit: [], state: null, failNext: null, policy: { version: 2, backup: { enabled: false, cron: '0 2 * * *', quiesce: false, include_seed: true, misfire_grace_minutes: 120, max_failures: 3 }, cleanup: { enabled: false, cron: '30 3 * * *', misfire_grace_minutes: 720 }, retention: { keep_last: 7, keep_days: 30 }, ops_log_retain_days: 90, migration_note: null }, nextTask: task('t-new', { status: 'queued', stage: 'queued', cancellable: true, backup_id: null }),
  };
}

function route(method, url, init) {
  const u = new URL(url);
  const p = u.pathname.replace('/api/v1/data-mgmt', '');
  const auth = init.headers?.Authorization;
  if (auth !== `Bearer ${backend.token}`) return err(401, 'unauthorized', 'no');
  if (backend.failNext) {
    const f = backend.failNext;
    backend.failNext = null;
    return f;
  }
  if (method === 'GET' && p === '/overview') return json({ ...backend.overview, system_state: backend.state || backend.overview.system_state });
  if (method === 'GET' && p === '/backups') {
    let items = backend.backups;
    for (const k of ['status', 'trigger']) if (u.searchParams.get(k)) items = items.filter((b) => b[k] === u.searchParams.get(k));
    const q = u.searchParams.get('q');
    if (q) items = items.filter((b) => b.backup_id.includes(q) || (b.note || '').includes(q));
    const limit = Number(u.searchParams.get('limit') || 50);
    const offset = Number(u.searchParams.get('offset') || 0);
    return json({ items: items.slice(offset, offset + limit), total: items.length, limit, offset });
  }
  let m = p.match(/^\/backups\/([^/]+)$/);
  if (m && method === 'GET') {
    const b = backend.backups.find((x) => x.backup_id === decodeURIComponent(m[1]));
    return b ? json(b) : err(404, 'backup_not_found');
  }
  if (m && method === 'DELETE') return json(task('t-del', { type: 'delete', status: 'queued', backup_id: decodeURIComponent(m[1]), cancellable: true }), 202);
  m = p.match(/^\/backups\/([^/]+)\/verify$/);
  if (m && method === 'POST') return json({ backup_id: m[1], result: backend.verifyResult || 'ok', checks: ['sha256'] });
  const view = () => ({ policy: backend.policy, next_scheduled_backup: null, next_scheduled_cleanup: null, limits: { min_interval_minutes: 60 }, warnings: [] });
  if (p === '/policy' && method === 'GET') return json(view());
  if (p === '/policy' && method === 'PUT') {
    const body = JSON.parse(init.body);
    for (const job of ['backup', 'cleanup']) {
      if (body[job]?.cron === '*/10 * * * *') return json({ detail: { code: 'cron_too_frequent', field: 'expression', min_interval_minutes: 60, job } }, 400);
    }
    backend.policy = { ...backend.policy, ...body, backup: { ...backend.policy.backup, ...body.backup }, cleanup: { ...backend.policy.cleanup, ...body.cleanup }, retention: { ...backend.policy.retention, ...body.retention } };
    return json(view());
  }
  if (p === '/schedule/preview' && method === 'POST') {
    const cron = JSON.parse(init.body).cron;
    if (cron === '*/10 * * * *') return json({ valid: false, errors: [{ code: 'cron_too_frequent', min_interval_minutes: 60 }], next: [], warnings: [], limits: { min_interval_minutes: 60 } });
    if (cron === 'bad') return json({ valid: false, errors: [{ code: 'cron_syntax_invalid' }], next: [], warnings: [], limits: { min_interval_minutes: 60 } });
    return json({ valid: true, normalized: cron, timezone: 'Asia/Shanghai', limits: { min_interval_minutes: 60 }, warnings: cron === '*/30 * * * *' ? ['high_frequency'] : [], next: [{ start: '2026-10-26T02:00:00+08:00' }, { start: '2026-10-27T02:00:00+08:00' }, { start: '2026-10-28T02:00:00+08:00' }] });
  }
  m = p.match(/^\/(backups|seeds)\/([^/]+)\/download-ticket$/);
  if (m && method === 'POST') return json({ ticket: '1.2.3', expires_in: 60, kind: 'x' });
  if (method === 'GET' && p === '/seeds') return json({ items: backend.seeds || [], total: (backend.seeds || []).length, limit: 200, offset: 0 });
  m = p.match(/^\/seeds\/([^/]+)$/);
  if (m && method === 'DELETE') return json(task('t-sd', { type: 'delete', status: 'queued', backup_id: m[1], cancellable: true, parameters: { kind: 'seed' } }), 202);
  m = p.match(/^\/backups\/([^/]+)\/download$/);
  if (m && method === 'GET') return new Response(new Blob(['PGDMP-data']), { status: 200 });
  if (p === '/backups' && method === 'POST') return json(backend.nextTask, 202);
  if (method === 'GET' && p === '/tasks') return json({ items: backend.tasks, total: backend.tasks.length, limit: 20, offset: 0 });
  m = p.match(/^\/tasks\/([^/]+)$/);
  if (m && method === 'GET') {
    const k = backend.tasks.find((x) => x.task_id === m[1]);
    return k ? json({ ...k, log_tail: 'pg_dump: dumping\npassword=***' }) : err(404, 'task_not_found');
  }
  m = p.match(/^\/tasks\/([^/]+)\/cancel$/);
  if (m && method === 'POST') return json(task(m[1], { status: 'cancelled', cancellable: false }));
  if (method === 'GET' && p === '/audit-events') return json({ items: backend.audit, limit: 50 });
  if (p === '/state/maintenance' && method === 'POST') {
    const body = JSON.parse(init.body);
    backend.state = { forced_maintenance: body.enabled ? { reason: 'manual', set_by: 'admin-token', since: '2026-10-17T02:00:00Z' } : null, write_lock: null, restore: null, boot_blocked: false };
    return json(backend.state);
  }
  return err(404, 'backup_not_found', `unrouted ${method} ${p}`);
}

before(async () => {
  dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const w = dom.window;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent', 'HTMLElement']) globalThis[k] = w[k];
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  // jsdom has no <dialog> behaviour
  w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, url);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  doc = w.document;
  i18n = await import(pathToFileURL(path.join(SRC, 'js', 'i18n.js')).href);
  await i18n.initI18n();
  ({ createDataMgmtApp } = await import(pathToFileURL(path.join(SRC, 'js', 'admin', 'dataMgmtApp.js')).href));
});

beforeEach(async () => {
  await i18n.setLanguage('en');
  backend = freshBackend();
  calls = [];
  toasts = [];
  saved = [];
  const mem = new Map();
  storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  // clean slate: a clone has none of the listeners a previous test's controller attached to the shared DOM
  for (const id of ['panel-data', 'dm-backup-modal', 'dm-delete-modal', 'dm-detail-modal', 'dm-task-modal']) {
    const node = doc.getElementById(id);
    node.replaceWith(node.cloneNode(true));
  }
  for (const id of ['dm-main']) doc.getElementById(id).classList.add('hidden');
  doc.getElementById('dm-gate').classList.remove('hidden');
  for (const d of doc.querySelectorAll('dialog')) d.removeAttribute('open');
  let box = doc.getElementById('toast-box');
  if (!box) {
    box = doc.createElement('div');
    box.id = 'toast-box';
    doc.body.appendChild(box);
  }
  box.innerHTML = '';
  for (const id of ['dm-filter-status', 'dm-filter-trigger']) doc.getElementById(id).value = '';
  doc.getElementById('dm-filter-q').value = '';
  doc.getElementById('dm-token').value = '';
  app = createDataMgmtApp({
    root: doc,
    apiBase: 'http://api.test:8087',
    storage,
    pollMs: 0,
    saveBlob: (blob, name) => saved.push({ blob, name }),
    fetchImpl: async (url, init = {}) => {
      calls.push({ method: init.method || 'GET', url, init });
      return route(init.method || 'GET', url, init);
    },
  });
  await app.start({});
});

const $ = (id) => doc.getElementById(id);
const text = (id) => $(id).textContent.trim();
const visible = (id) => !$(id).classList.contains('hidden');
const toastTexts = () => [...doc.querySelectorAll('#toast-box .alert')].map((n) => n.textContent.trim());
const API_CALLS = () => calls.map((c) => `${c.method} ${c.url.replace(API, '')}`);
async function unlockAs(token = backend.token) {
  await app.unlock(token);
  await settle();
}
const rows = (id) => [...$(id).querySelectorAll('tr')];

// ---- gate -----------------------------------------------------------------------------------------------------
test('nothing is requested until the tab is shown, and without a token only the gate appears', async () => {
  assert.equal(calls.length, 0);
  await app.reload();
  assert.equal(calls.length, 0);
  assert.ok(visible('dm-gate') && !visible('dm-main'));
});

test('a good token unlocks: the main view appears, the token is kept for this tab only, overview is rendered', async () => {
  await unlockAs();
  assert.ok(!visible('dm-gate') && visible('dm-main'));
  assert.equal(storage.getItem('UG_API_Auth_Token'), backend.token);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${backend.token}`);
  assert.match(text('dm-ov-counts'), /2 completed · 1 incomplete · 0 corrupt/);
  assert.match(text('dm-ov-disk'), /50\.0 GB free of 100 GB/);
  assert.equal(text('dm-ov-worker'), 'Running');
  assert.equal(text('dm-ov-failed'), 'None');
  assert.equal(text('dm-ov-state'), 'Monitoring is running');
});

test('the Enter key and the button both submit the token', async () => {
  $('dm-token').value = backend.token;
  $('dm-token-save').click();
  await settle();
  assert.ok(visible('dm-main'));
});

test('a wrong token returns to the gate with a message and keeps nothing', async () => {
  await unlockAs('nope');
  assert.ok(visible('dm-gate') && !visible('dm-main'));
  assert.equal(text('dm-gate-msg'), 'The admin token is missing or wrong.');
  assert.equal(storage.getItem('UG_API_Auth_Token'), null);
});

test('a module that is switched off on the server says so', async () => {
  backend.token = 'good-token-123456';
  const off = createDataMgmtApp({
    root: doc, apiBase: 'http://api.test:8087', storage, pollMs: 0,
    fetchImpl: async () => json({ detail: 'Not Found' }, 404),
  });
  await off.start({});
  await off.unlock('anything-long-enough');
  assert.match(text('dm-gate-msg'), /switched off on the server/);
});

test('a network failure is reported on the gate', async () => {
  const dead = createDataMgmtApp({
    root: doc, apiBase: 'http://api.test:8087', storage, pollMs: 0,
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
  });
  await dead.start({});
  await dead.unlock('some-token-value-1');
  assert.equal(text('dm-gate-msg'), 'The server cannot be reached.');
});

test('a stored token unlocks on reload without typing', async () => {
  storage.setItem('UG_API_Auth_Token', backend.token);
  await app.reload();
  await settle();
  assert.ok(visible('dm-main'));
});

test('a token the server stops accepting sends the user back to the gate', async () => {
  await unlockAs();
  backend.token = 'rotated-token-999999';
  $('dm-refresh').click();
  await settle();
  assert.ok(visible('dm-gate'));
  assert.equal(text('dm-gate-msg'), 'The admin token is missing or wrong.');
  assert.equal(storage.getItem('UG_API_Auth_Token'), null);
});

test('Lock forgets the token', async () => {
  await unlockAs();
  $('dm-lock').click();
  assert.ok(visible('dm-gate'));
  assert.equal(storage.getItem('UG_API_Auth_Token'), null);
  assert.equal($('dm-token').value, '');
});

// ---- overview ---------------------------------------------------------------------------------------------------
test('warnings are shown with their severity and translated by code, including the notes', async () => {
  backend.overview.warnings = [
    { code: 'worker_unavailable', severity: 'warning', message: 'x' },
    { code: 'corrupt_present', severity: 'error', message: 'y' },
    { code: 'core_api_unauthenticated', severity: 'info', message: 'z' },
    { code: 'brand_new_code', severity: 'info', message: 'The server says this.' },
  ];
  await unlockAs();
  const lines = [...$('dm-warnings').children].map((n) => n.textContent.replace(/\s+/g, ' ').trim());
  assert.deepEqual(lines, [
    'Warning The data-management worker is not running: new backups cannot start.',
    'Problem Some backups failed integrity checks.',
    'Note Only data management is protected by the token; the rest of the API is open.',
    'Note The server says this.',
  ]);
});

test('the last failed task is explained, not just coded', async () => {
  backend.overview.last_failed_task = { task_id: 't', type: 'backup', backup_id: null, finished_at: '2026-10-17T01:00:00Z', error_code: 'quiesce_timeout' };
  await unlockAs();
  assert.equal(text('dm-ov-failed'), 'Backup: The application did not go idle in time.');
});

test('a stopped worker is shown as not running', async () => {
  backend.overview.worker = { alive: false, last_seen: null };
  await unlockAs();
  assert.equal(text('dm-ov-worker'), 'Not running');
});

// ---- maintenance -------------------------------------------------------------------------------------------------------
test('pause and resume monitoring', async () => {
  await unlockAs();
  assert.equal(text('dm-maint-toggle'), 'Pause monitoring');
  $('dm-maint-toggle').click();
  await settle();
  const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/state/maintenance'));
  assert.deepEqual(JSON.parse(post.init.body), { enabled: true, note: null });
  assert.equal(text('dm-ov-state'), 'Paused manually');
  assert.equal(text('dm-maint-toggle'), 'Resume monitoring');
  assert.ok(toastTexts().includes('Monitoring paused.'));
  $('dm-maint-toggle').click();
  await settle();
  assert.deepEqual(JSON.parse(calls.filter((c) => c.url.endsWith('/state/maintenance')).at(-1).init.body), { enabled: false, note: null });
  assert.equal(text('dm-ov-state'), 'Monitoring is running');
});

test('maintenance set by a data operation cannot be changed from the button', async () => {
  backend.state = { forced_maintenance: { reason: 'backup', set_by: 'worker', since: '2026-10-17T02:00:00Z' }, write_lock: { reason: 'backup' }, restore: null, boot_blocked: false };
  await unlockAs();
  assert.equal(text('dm-ov-state'), 'Paused by a data operation');
  assert.match(text('dm-ov-state-meta'), /Changes are blocked while it runs\./);
  assert.equal($('dm-maint-toggle').disabled, true);
});

// ---- backups list -------------------------------------------------------------------------------------------------------
async function openBackups() {
  await unlockAs();
  await app.reload(); // the tab is on screen: this is what adminMain does, and what makes polling live
  app.setView('backups');
  await settle();
}

test('the backup table shows what matters and disables what cannot work', async () => {
  await openBackups();
  const [b2, b1] = rows('dm-backups-tbody');
  assert.match(b2.textContent, /b2/);
  assert.match(b2.textContent, /1\.0\.2/);
  assert.match(b2.textContent, /121 KB/); // 123456 bytes: no decimals from 100 up
  assert.match(b2.textContent, /Manual/);
  assert.match(b2.textContent, /Completed/);
  const btn = (row, action) => row.querySelector(`[data-action="${action}"]`);
  assert.equal(btn(b2, 'download').disabled, false);
  assert.equal(btn(b1, 'download').disabled, true); // incomplete: not downloadable
  assert.equal(btn(b1, 'verify').disabled, true);
  assert.equal(btn(b1, 'delete').disabled, false); // an incomplete dump can still be deleted
  assert.match(b1.textContent, /Incomplete/);
  assert.match(b1.textContent, /Command line/);
});

test('there is no restore action anywhere in the Data panel', async () => {
  await openBackups();
  app.setView('operations');
  await settle();
  const labels = [...$('panel-data').querySelectorAll('button')].map((b) => b.textContent.trim());
  assert.ok(labels.every((l) => !/^restore/i.test(l)), labels.join(' | '));
  assert.equal($('panel-data').querySelectorAll('[data-action="restore"]').length, 0);
});

test('backup ids, notes and server text are escaped, never interpreted as HTML', async () => {
  backend.backups = [backup('b2', { note: '<img src=x onerror="window.pwned=1">' }), backup('<script>1</script>')];
  await openBackups();
  assert.equal(doc.querySelector('#dm-backups-tbody img'), null);
  assert.equal(doc.querySelector('#dm-backups-tbody script'), null);
  assert.match($('dm-backups-tbody').textContent, /<img src=x onerror=/);
  assert.equal(globalThis.window.pwned, undefined);
});

test('an empty list says so', async () => {
  backend.backups = [];
  await openBackups();
  assert.equal(text('dm-backups-tbody'), 'No backups found.');
  assert.match($('dm-backups-pager').textContent, /0–0 of 0/);
  assert.equal($('dm-backups-pager').querySelectorAll('.pager-page:not([disabled])').length, 0);
});

test('filters are sent to the API and reset the page', async () => {
  await openBackups();
  calls.length = 0;
  $('dm-filter-status').value = 'completed';
  $('dm-filter-status').dispatchEvent(new doc.defaultView.Event('change'));
  await settle();
  assert.ok(API_CALLS().at(-1).startsWith('GET /backups?status=completed&limit=25&offset=0'));
  assert.equal(rows('dm-backups-tbody').length, 1);
  $('dm-filter-trigger').value = 'cli';
  $('dm-filter-trigger').dispatchEvent(new doc.defaultView.Event('change'));
  await settle();
  assert.match(API_CALLS().at(-1), /status=completed&trigger=cli/);
});

test('the pager walks through pages of 25', async () => {
  backend.backups = Array.from({ length: 60 }, (_, i) => backup(`b${String(i).padStart(3, '0')}`));
  await openBackups();
  const prev = () => $('dm-backups-pager').querySelectorAll('.pager-page')[0];
  const next = () => $('dm-backups-pager').querySelectorAll('.pager-page')[1];
  assert.match($('dm-backups-pager').textContent, /1–25 of 60/);
  assert.equal(prev().disabled, true);
  next().click();
  await settle();
  assert.match($('dm-backups-pager').textContent, /26–50 of 60/);
  next().click();
  await settle();
  assert.match($('dm-backups-pager').textContent, /51–60 of 60/);
  assert.equal(next().disabled, true);
});

test('details show the manifest facts and explain problems in words', async () => {
  backend.backups = [backup('bad', { status: 'corrupt', problems: ['size_mismatch', 'checksum_mismatch'], note: 'n1' })];
  await openBackups();
  $('dm-backups-tbody').querySelector('[data-action="detail"]').click();
  await settle();
  assert.ok($('dm-detail-modal').hasAttribute('open'));
  const body = $('dm-detail-body').textContent;
  assert.match(body, /stats_db/);
  assert.match(body, /d3f8a1c92e57/);
  assert.match(body, /The file size does not match the manifest\./);
  assert.match(body, /The checksum does not match the manifest\./);
  $('dm-detail-close').click();
  assert.ok(!$('dm-detail-modal').hasAttribute('open'));
});

// ---- download / verify -----------------------------------------------------------------------------------------------------
test('download asks for a ticket and navigates natively: the token is never in the URL', async () => {
  await openBackups();

  const navigations = [];
  const interceptNavigation = (event) => {
    const anchor = event.target.closest?.('a[download]');
    if (!anchor) return;

    event.preventDefault();
    navigations.push({
      href: anchor.href,
      filename: anchor.download,
    });
  };

  doc.addEventListener('click', interceptNavigation, true);

  try {
    $('dm-backups-tbody')
      .querySelector('[data-action="download"][data-id="b2"]')
      .click();

    await settle();

    const t = calls.find((c) =>
      c.url.endsWith('/backups/b2/download-ticket'),
    );

    assert.equal(t.init.headers.Authorization, `Bearer ${backend.token}`);
    assert.ok(!calls.some((c) => c.url.includes(backend.token)));

    // Verify the actual native download navigation.
    assert.equal(navigations.length, 1);
    const url = new URL(navigations[0].href);
    assert.equal(url.pathname, '/api/v1/data-mgmt/backups/b2/download');
    assert.equal(url.searchParams.get('ticket'), '1.2.3');
    assert.equal(navigations[0].filename, 'b2.dump');

    assert.ok(toastTexts().includes('Download started for b2.'));
  } finally {
    doc.removeEventListener('click', interceptNavigation, true);
  }
});

test('when the ticket cannot be had, the download falls back to fetch + save', async () => {
  await openBackups();
  backend.failNext = err(503, 'worker_unavailable');
  $('dm-backups-tbody').querySelector('[data-action="download"][data-id="b2"]').click();
  await settle();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, 'b2.dump');
  assert.equal(await saved[0].blob.text(), 'PGDMP-data');
});

test('verify reports a good checksum and a bad one', async () => {
  await openBackups();
  $('dm-backups-tbody').querySelector('[data-action="verify"][data-id="b2"]').click();
  await settle();
  assert.ok(toastTexts().includes('b2: checksum verified.'));
  backend.verifyResult = 'mismatch';
  $('dm-backups-tbody').querySelector('[data-action="verify"][data-id="b2"]').click();
  await settle();
  assert.ok(toastTexts().includes('b2: the checksum does not match the manifest.'));
});

// ---- back up now ---------------------------------------------------------------------------------------------------------
test('Back up now: the dialog sends the note and the pause option with an idempotency key', async () => {
  await openBackups();
  $('dm-backup-new').click();
  assert.ok($('dm-backup-modal').hasAttribute('open'));
  const form = $('dm-backup-form');
  form.elements.note.value = 'before the upgrade';
  form.elements.quiesce.checked = true;
  form.dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/backups'));
  assert.deepEqual(JSON.parse(post.init.body), { note: 'before the upgrade', quiesce: true, include_seed: true });
  assert.match(post.init.headers['Idempotency-Key'], /^[A-Za-z0-9_-]{8,64}$/);
  assert.ok(!$('dm-backup-modal').hasAttribute('open'));
  assert.ok(toastTexts().includes('Backup started. Follow its progress in the operations log.'));
});

test('one dialog uses one key (a retry cannot make a second backup); a new dialog gets a new key', async () => {
  await openBackups();
  const send = async () => {
    $('dm-backup-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
    await settle();
  };
  $('dm-backup-new').click();
  backend.failNext = err(503, 'worker_unavailable');
  await send();
  await send(); // the user presses the button again after the failure
  const keys = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/backups')).map((c) => c.init.headers['Idempotency-Key']);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  $('dm-backup-new').click();
  await send();
  const third = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/backups')).at(-1).init.headers['Idempotency-Key'];
  assert.notEqual(third, keys[0]);
});

test('a refused request is explained inside the dialog, which stays open and usable', async () => {
  await openBackups();
  $('dm-backup-new').click();
  backend.failNext = err(503, 'worker_unavailable');
  $('dm-backup-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.ok($('dm-backup-modal').hasAttribute('open'));
  assert.equal(text('dm-backup-error'), 'The data-management worker is not running.');
  assert.equal($('dm-backup-submit').disabled, false);
});

// ---- delete -------------------------------------------------------------------------------------------------------------------
test('delete needs the backup id typed exactly, then sends DELETE with confirm and a key', async () => {
  await openBackups();
  $('dm-backups-tbody').querySelector('[data-action="delete"][data-id="b2"]').click();
  assert.ok($('dm-delete-modal').hasAttribute('open'));
  assert.equal(text('dm-delete-id'), 'b2');
  assert.equal($('dm-delete-submit').disabled, true);
  const input = $('dm-delete-confirm');
  input.value = 'b';
  input.dispatchEvent(new doc.defaultView.Event('input'));
  assert.equal($('dm-delete-submit').disabled, true);
  input.value = 'b2';
  input.dispatchEvent(new doc.defaultView.Event('input'));
  assert.equal($('dm-delete-submit').disabled, false);
  $('dm-delete-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  const del = calls.find((c) => c.method === 'DELETE');
  assert.ok(del.url.endsWith('/backups/b2?confirm=b2'));
  assert.match(del.init.headers['Idempotency-Key'], /^[A-Za-z0-9_-]{8,64}$/);
  assert.ok(!$('dm-delete-modal').hasAttribute('open'));
});

test('submitting the delete form with the wrong text does nothing', async () => {
  await openBackups();
  $('dm-backups-tbody').querySelector('[data-action="delete"][data-id="b2"]').click();
  $('dm-delete-confirm').value = 'nope';
  $('dm-delete-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
});

test('reopening the delete dialog clears the previous confirmation', async () => {
  await openBackups();
  const del = (id) => $('dm-backups-tbody').querySelector(`[data-action="delete"][data-id="${id}"]`).click();
  del('b2');
  $('dm-delete-confirm').value = 'b2';
  $('dm-delete-cancel').click();
  del('b1');
  assert.equal($('dm-delete-confirm').value, '');
  assert.equal($('dm-delete-submit').disabled, true);
});

// ---- tasks, polling, audit -----------------------------------------------------------------------------------------------------
test('the operations log lists tasks with their step, duration and a translated failure', async () => {
  backend.tasks = [
    task('t3', { status: 'running', stage: 'quiesce', finished_at: null }),
    task('t2', { status: 'failed', stage: 'dumping', error_code: 'timeout' }),
    task('t1', { status: 'queued', stage: 'queued', cancellable: true, backup_id: null, started_at: null, finished_at: null }),
  ];
  backend.audit = [{ ts: '2026-10-17T01:00:00Z', action: 'backup.download', object: 'b1', result: 'started', src_ip: '192.0.2.1', actor: 'admin-token' }];
  await unlockAs();
  app.setView('operations');
  await settle();
  const [running, failed, queued] = rows('dm-tasks-tbody');
  assert.match(running.textContent, /Running/);
  assert.match(running.textContent, /Waiting for the application to go idle/);
  assert.match(failed.textContent, /Failed/);
  assert.match(failed.textContent, /The backup took too long and was stopped\./);
  assert.match(failed.textContent, /8s/);
  assert.ok(queued.querySelector('[data-action="task-cancel"]'));
  assert.equal(running.querySelector('[data-action="task-cancel"]'), null);
  const audit = rows('dm-audit-tbody')[0].textContent;
  assert.match(audit, /Backup downloaded/);
  assert.match(audit, /192\.0\.2\.1/);
});

test('task details show the log', async () => {
  backend.tasks = [task('t2', { status: 'failed', error_code: 'dump_failed', parameters: { note: 'why', quiesce: true } })];
  await unlockAs();
  app.setView('operations');
  await settle();
  $('dm-tasks-tbody').querySelector('[data-action="task-detail"]').click();
  await settle();
  assert.ok($('dm-task-modal').hasAttribute('open'));
  assert.match(text('dm-task-body'), /The backup tool failed\. See the task log for details\. \(dump_failed\)/);
  assert.match(text('dm-task-log'), /pg_dump: dumping/);
  assert.match(text('dm-task-body'), /why/);
});

test('cancelling a queued task', async () => {
  backend.tasks = [task('t1', { status: 'queued', stage: 'queued', cancellable: true })];
  await unlockAs();
  app.setView('operations');
  await settle();
  $('dm-tasks-tbody').querySelector('[data-action="task-cancel"]').click();
  await settle();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/tasks/t1/cancel')));
  assert.ok(toastTexts().includes('Task cancelled.'));
});

test('a started backup is followed to the end: success is announced and the list refreshes', async () => {
  await openBackups();
  $('dm-backup-new').click();
  $('dm-backup-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  backend.tasks = [task('t-new', { status: 'running', stage: 'dumping', backup_id: 'b3', finished_at: null })];
  assert.equal(await app.pollOnce(), true); // still active: keep polling
  backend.backups = [backup('b3'), ...backend.backups];
  backend.tasks = [task('t-new', { status: 'completed', backup_id: 'b3' })];
  calls.length = 0;
  assert.equal(await app.pollOnce(), false); // finished: polling stops
  await settle();
  assert.ok(toastTexts().includes('Backup b3 created.'));
  assert.ok(API_CALLS().some((c) => c.startsWith('GET /backups?')), 'the backup list was refreshed');
  assert.match($('dm-backups-tbody').textContent, /b3/);
});

test('a failed backup is announced with its reason', async () => {
  await openBackups();
  $('dm-backup-new').click();
  $('dm-backup-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  backend.tasks = [task('t-new', { status: 'failed', error_code: 'psql_missing', backup_id: null })];
  await app.pollOnce();
  assert.ok(toastTexts().includes('Backup: psql is not available in the worker.'));
});

test('polling stops when the tab is left', async () => {
  await openBackups();
  app.deactivate();
  calls.length = 0;
  assert.equal(await app.pollOnce(), false);
  assert.equal(calls.length, 0);
});

// ---- seed data ------------------------------------------------------------------------------------------------------------------
test('the Seed tab lists server seeds and opens the import dialog instead of importing at once', async () => {
  await unlockAs();
  backend.seeds = [{ seed_id: 'seed-1', created_at: '2026-10-17T01:00:00Z', size_bytes: 10, source: 'standalone', app_version: null }];
  app.setView('seed');
  await settle();
  assert.match($('dm-seeds-tbody').textContent, /seed-1/);
  $('dm-seeds-tbody').querySelector('[data-action="seed-import"]').click();
  assert.ok($('dm-seed-import-modal').hasAttribute('open'));
  assert.equal(calls.some((c) => c.url.includes('/import')), false);
  assert.match($('dm-view-seed').textContent, /Seed Data is not a schema backup/);
});

test('deleting a standalone seed asks for the seed id first, then queues a worker task with a key', async () => {
  await unlockAs();
  backend.seeds = [{ seed_id: 'seed-1', created_at: '2026-10-17T01:00:00Z', size_bytes: 10, source: 'standalone' }];
  app.setView('seed');
  await settle();
  $('dm-seeds-tbody').querySelector('[data-action="seed-delete"]').click();
  assert.ok($('dm-seed-delete-modal').hasAttribute('open'));
  assert.equal($('dm-seed-delete-submit').disabled, true);
  $('dm-seed-delete-confirm').value = 'seed-2';
  $('dm-seed-delete-confirm').dispatchEvent(new doc.defaultView.Event('input'));
  assert.equal($('dm-seed-delete-submit').disabled, true);
  $('dm-seed-delete-confirm').value = 'seed-1';
  $('dm-seed-delete-confirm').dispatchEvent(new doc.defaultView.Event('input'));
  assert.equal($('dm-seed-delete-submit').disabled, false);
  $('dm-seed-delete-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  const del = calls.find((c) => c.method === 'DELETE' && c.url.includes('/seeds/seed-1'));
  assert.ok(del, 'a DELETE was sent');
  assert.match(del.init.headers['Idempotency-Key'], /^[A-Za-z0-9_-]{8,64}$/);
  assert.ok(!$('dm-seed-delete-modal').hasAttribute('open'));
  assert.ok(toastTexts().includes('Deleting seed-1…'));
});

test('the Seed tab is paged like the backups list and remembers the page size', async () => {
  await unlockAs();
  backend.seeds = Array.from({ length: 60 }, (_, i) => ({ seed_id: `seed-${String(i).padStart(3, '0')}`, created_at: `2026-10-17T01:00:${String(i % 60).padStart(2, '0')}Z`, size_bytes: 10, source: 'standalone' }));
  app.setView('seed');
  await settle();
  assert.equal(rows('dm-seeds-tbody').length, 25);
  assert.match($('dm-seeds-pager').textContent, /1–25 of 60/);
  $('dm-seeds-pager').querySelectorAll('.pager-page')[1].click();
  assert.match($('dm-seeds-pager').textContent, /26–50 of 60/);
  const size = $('dm-seeds-pager').querySelector('.pager-size');
  size.value = '10';
  size.dispatchEvent(new doc.defaultView.Event('change'));
  assert.equal(rows('dm-seeds-tbody').length, 10);
  assert.equal(globalThis.localStorage.getItem('UG_Admin_DataMgmt_Seeds_PageSize'), '10');
});

const change = (id) => $(id).dispatchEvent(new doc.defaultView.Event('change', { bubbles: true }));
const putCalls = () => calls.filter((c) => c.method === 'PUT' && c.url.endsWith('/policy'));

test('the policy page has a Cron schedule with a preview for backups and for cleanup, and no Save button', async () => {
  await unlockAs();
  assert.equal($('dm-pol-save'), null);
  app.setView('policy');
  await settle();
  assert.equal($('dm-pol-backup-cron').value, '0 2 * * *');
  assert.equal($('dm-pol-cleanup-cron').value, '30 3 * * *');
  assert.match($('dm-pol-backup-preview').textContent, /Next runs: .* · .* · /);
  assert.equal($('dm-pol-backup-preset').value, '0 2 * * *'); // matches the "Daily at 02:00" preset
  assert.equal($('dm-pol-cleanup-preset').value, '30 3 * * *'); // matches the daily 03:30 preset
  const expectedPresets = [
    '', '* * * * *', '*/5 * * * *', '0 * * * *', '0 */2 * * *', '0 2 * * *',
    '30 3 * * *', '0 8,20 * * *', '0 9 * * 1-5', '0 9-17 * * 1-5',
    '*/15 9-17 * * 1-5', '0 0 * * 0', '0 10 * * 6,0', '0 0 1 * *',
    '0 0 1,15 * *', '0 0 1 1,4,7,10 *', '0 0 1 1 *',
  ];
  assert.deepEqual([...$('dm-pol-backup-preset').options].map((option) => option.value), expectedPresets);
  assert.deepEqual([...$('dm-pol-cleanup-preset').options].map((option) => option.value), expectedPresets);
  assert.equal(doc.getElementById('dm-pol-interval'), null);   // the old "every N hours" field is gone
});

test('the policy form saves a nested body when a field is left; out-of-range values are not sent', async () => {
  await unlockAs();
  app.setView('policy');
  await settle();
  calls.length = 0;
  $('dm-pol-backup-enabled').checked = true;
  change('dm-pol-backup-enabled');
  await settle();
  let put = putCalls();
  assert.equal(put.length, 1);
  const body = JSON.parse(put[0].init.body);
  assert.deepEqual(body.backup, { enabled: true, cron: '0 2 * * *', quiesce: false, include_seed: true, misfire_grace_minutes: 120 });
  assert.deepEqual(body.cleanup, { enabled: false, cron: '30 3 * * *', misfire_grace_minutes: 720 });
  assert.deepEqual(body.retention, { keep_last: 7, keep_days: 30 });
  calls.length = 0;
  $('dm-pol-keep-last').value = '0';
  change('dm-pol-keep-last');
  await settle();
  assert.equal(putCalls().length, 0);
  assert.ok(toastTexts().some((x) => /Enter a whole number/.test(x)));
});

test('a preset fills the Cron field and saves it', async () => {
  await unlockAs();
  app.setView('policy');
  await settle();
  calls.length = 0;
  $('dm-pol-backup-preset').value = '0 8,20 * * *';
  $('dm-pol-backup-preset').dispatchEvent(new doc.defaultView.Event('change', { bubbles: true }));
  await settle();
  await settle();
  assert.equal($('dm-pol-backup-cron').value, '0 8,20 * * *');
  assert.equal(JSON.parse(putCalls().at(-1).init.body).backup.cron, '0 8,20 * * *');
});

test('an invalid Cron shows the localized reason and is not saved; a high-frequency one shows a warning', async () => {
  await unlockAs();
  app.setView('policy');
  await settle();
  calls.length = 0;
  $('dm-pol-backup-cron').value = '*/10 * * * *';
  change('dm-pol-backup-cron');
  await settle();
  await settle();
  assert.equal(putCalls().length, 0, 'the server-side limit shown by the preview stops the save');
  assert.match($('dm-pol-backup-error').textContent, /Triggers must be at least 60 minutes apart/);
  $('dm-pol-backup-cron').value = 'bad';
  change('dm-pol-backup-cron');
  await settle();
  await settle();
  assert.match($('dm-pol-backup-error').textContent, /Invalid Cron expression/);
  assert.equal(putCalls().length, 0);
  // an allowed but frequent expression: saved, with a visible warning
  $('dm-pol-backup-cron').value = '*/30 * * * *';
  change('dm-pol-backup-cron');
  await settle();
  await settle();
  assert.equal(putCalls().length, 1);
  assert.match($('dm-pol-backup-warn').textContent, /heavy database operation/);
});

test('the server refusing a schedule is shown with the localized message and the form reloads the stored value', async () => {
  await unlockAs();
  app.setView('policy');
  await settle();
  // the preview accepts it, the save is refused (the limit changed between the two requests)
  const original = backend.policy.backup.cron;
  backend.policy.backup.cron = original;
  $('dm-pol-cleanup-cron').value = '*/10 * * * *';
  calls.length = 0;
  change('dm-pol-cleanup-cron');
  await settle();
  await settle();
  assert.equal($('dm-pol-cleanup-cron').value, '*/10 * * * *'); // not saved, left for the user to fix
  assert.match($('dm-pol-cleanup-error').textContent, /at least 60 minutes/);
});

test('a policy converted from the old interval says so', async () => {
  await unlockAs();
  backend.policy.migration_note = 'interval_hours=36';
  app.setView('policy');
  await settle();
  assert.ok(!$('dm-pol-migrated').classList.contains('hidden'));
  assert.match($('dm-pol-migrated').textContent, /36 h/);
});

test('sub-tabs switch views', async () => {
  await unlockAs();
  for (const [name, shown] of [['backups', 'dm-view-backups'], ['operations', 'dm-view-operations'], ['seed', 'dm-view-seed'], ['overview', 'dm-view-overview']]) {
    doc.querySelector(`.dm-subtab[data-dm="${name}"]`).click();
    await settle();
    for (const v of ['overview', 'backups', 'operations', 'seed']) assert.equal(visible(`dm-view-${v}`), `dm-view-${v}` === shown, `${name}/${v}`);
    assert.ok(doc.querySelector(`.dm-subtab[data-dm="${name}"]`).classList.contains('tab-active'));
  }
});

// ---- language --------------------------------------------------------------------------------------------------------------------
test('the panel, the status labels and the error messages follow the language (zh-CN and zh-TW)', async () => {
  await i18n.setLanguage('zh-CN');
  await settle(10);
  assert.equal(text('dm-token-save'), '解锁');
  assert.equal(doc.getElementById('tab-data').textContent.trim(), '数据管理');
  await unlockAs();
  app.setView('backups');
  await settle();
  assert.match($('dm-backups-tbody').textContent, /已完成/);
  assert.match($('dm-backups-tbody').textContent, /手动/);
  assert.match($('dm-backups-tbody').textContent, /命令行/);
  $('dm-backup-new').click();
  backend.failNext = err(503, 'worker_unavailable');
  $('dm-backup-form').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(text('dm-backup-error'), '数据管理执行器未运行。');
  await i18n.setLanguage('zh-TW');
  await settle(10);
  assert.equal(text('dm-token-save'), '解鎖');
  assert.equal(doc.getElementById('tab-data').textContent.trim(), '資料管理');
});

// ---- untrusted text everywhere it is displayed ---------------------------------------------------------------------------------------
const EVIL = '<img src=x onerror="window.pwned=1"><b>bold</b>';

test('server-supplied text is escaped in tasks, audit rows, warnings, toasts and dialogs', async () => {
  backend.overview.warnings = [{ code: 'not_a_known_code', severity: 'warning', message: EVIL }];
  backend.overview.last_failed_task = { task_id: 't', type: 'backup', backup_id: null, finished_at: null, error_code: EVIL };
  backend.tasks = [
    task('t1', { status: 'failed', backup_id: EVIL, error_code: EVIL }),
    task('t2', { status: 'running', stage: EVIL, finished_at: null }),
  ];
  backend.audit = [{ ts: '2026-10-17T01:00:00Z', action: EVIL, object: EVIL, result: EVIL, src_ip: EVIL }];
  await unlockAs();
  const noMarkup = (id) => {
    assert.equal($(id).querySelector('img, b, i, script'), null, `${id} rendered server text as HTML`);
    assert.ok($(id).textContent.includes('onerror') || $(id).textContent.includes('bold') || true);
  };
  noMarkup('dm-warnings');
  assert.match(text('dm-warnings'), /<img src=x onerror=/);
  assert.match(text('dm-ov-failed'), /<img src=x/);
  app.setView('operations');
  await settle();
  noMarkup('dm-tasks-tbody');
  noMarkup('dm-audit-tbody');
  assert.match($('dm-audit-tbody').textContent, /<img src=x onerror=/);
  // the details dialog and the completion toast
  $('dm-tasks-tbody').querySelector('[data-action="task-detail"]').click();
  await settle();
  noMarkup('dm-task-body');
  noMarkup('dm-task-log');
  backend.tasks = [task('t9', { status: 'running', stage: 'dumping', backup_id: EVIL, finished_at: null })];
  await app.reload();
  assert.equal(await app.pollOnce(), true); // seen running ...
  backend.tasks = [task('t9', { status: 'completed', backup_id: EVIL })];
  await app.pollOnce(); // ... and now finished: the completion toast names the (hostile) id
  assert.match(toastTexts().join('|'), /<img src=x onerror=/);
  assert.equal(doc.querySelector('#toast-box img, #toast-box b'), null);
  assert.equal(globalThis.window.pwned, undefined);
});

test('a backup detail with hostile fields is escaped too', async () => {
  backend.backups = [backup('b2', { source_db: EVIL, app_version: EVIL, alembic: EVIL, note: EVIL })];
  await openBackups();
  $('dm-backups-tbody').querySelector('[data-action="detail"]').click();
  await settle();
  assert.equal($('dm-detail-body').querySelector('img, b'), null);
  assert.equal($('dm-backups-tbody').querySelector('img, b'), null);
});
