/**
 * API client and service of the Data tab: token header, structured errors, downloads, idempotency keys.
 * Pure modules: no DOM needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
const { createDataMgmtClient, DataMgmtError, MODULE_DISABLED, NETWORK_ERROR } = await load('api/dataMgmtClient.js');
const { createDataMgmtService, newIdempotencyKey } = await load('services/dataMgmtService.js');

function recorder(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, fetchImpl };
}
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(handler, token = 'tok-123') {
  const r = recorder(handler);
  return { ...r, api: createDataMgmtClient({ baseUrl: 'http://api.test:8087/', getToken: () => token, fetchImpl: r.fetchImpl }) };
}

test('requests carry the bearer token and are built under /api/v1/data-mgmt', async () => {
  const { api, calls } = client(() => json({ ok: 1 }));
  assert.deepEqual(await api.json('/overview'), { ok: 1 });
  assert.equal(calls[0].url, 'http://api.test:8087/api/v1/data-mgmt/overview');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-123');
});

test('no token, no Authorization header; a JSON body sets the content type', async () => {
  const { api, calls } = client(() => json({}), '');
  await api.json('/backups', { method: 'POST', body: { note: 'x' } });
  assert.equal('Authorization' in calls[0].init.headers, false);
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.body, '{"note":"x"}');
});

test('query parameters skip empty values and are encoded', async () => {
  const { api, calls } = client(() => json({}));
  await api.json('/backups', { query: { status: '', q: 'a b&c', limit: 25, trigger: undefined, x: null } });
  assert.equal(calls[0].url, 'http://api.test:8087/api/v1/data-mgmt/backups?q=a+b%26c&limit=25');
});

test('a structured error becomes a DataMgmtError with its code, status and task id', async () => {
  const { api } = client(() => json({ detail: { code: 'worker_unavailable', message: 'down', task_id: 'T9' } }, 503, { 'retry-after': '7' }));
  await assert.rejects(api.json('/backups', { method: 'POST' }), (e) => {
    assert.ok(e instanceof DataMgmtError);
    assert.deepEqual([e.status, e.code, e.message, e.taskId, e.retryAfter], [503, 'worker_unavailable', 'down', 'T9', 7]);
    return true;
  });
});

test('FastAPI "Not Found" means the module is switched off', async () => {
  const { api } = client(() => json({ detail: 'Not Found' }, 404));
  await assert.rejects(api.json('/overview'), (e) => e.code === MODULE_DISABLED && e.status === 404);
});

test('other failures keep their HTTP status as the code', async () => {
  const a = client(() => new Response('<html>bad gateway</html>', { status: 502 }));
  await assert.rejects(a.api.json('/overview'), (e) => e.code === 'http_502' && e.status === 502);
  const b = client(() => json({ detail: [{ msg: 'validation' }] }, 422));
  await assert.rejects(b.api.json('/backups'), (e) => e.code === 'http_422');
});

test('a network failure is reported as such; an abort is passed through untouched', async () => {
  const a = client(() => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(a.api.json('/overview'), (e) => e.code === NETWORK_ERROR);
  const b = client(() => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  });
  await assert.rejects(b.api.json('/overview'), (e) => e.name === 'AbortError');
});

test('blob downloads use fetch with the token header, never a URL token', async () => {
  const { api, calls } = client(() => new Response(new Blob(['PGDMP']), { status: 200 }));
  const blob = await api.blob('/backups/b1/download');
  assert.equal(await blob.text(), 'PGDMP');
  assert.ok(!calls[0].url.includes('tok-123'));
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-123');
});

test('a base URL is required', () => {
  assert.throws(() => createDataMgmtClient({ getToken: () => '' }), /baseUrl/);
});

// ---- service --------------------------------------------------------------------------------------------------
function svc() {
  const r = client(() => json({ id: 'x' }));
  return { ...r, service: createDataMgmtService({ client: r.api }) };
}

test('createBackup posts the body with the idempotency key', async () => {
  const { service, calls } = svc();
  await service.createBackup({ note: '', quiesce: 1 }, 'key-12345678');
  const c = calls[0];
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers['Idempotency-Key'], 'key-12345678');
  assert.deepEqual(JSON.parse(c.init.body), { note: null, quiesce: true, include_seed: false });
});

test('deleteBackup sends DELETE with confirm=<id>, the key, and an encoded id', async () => {
  const { service, calls } = svc();
  await service.deleteBackup('a.b-c_1', 'key-87654321');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.ok(calls[0].url.endsWith('/backups/a.b-c_1?confirm=a.b-c_1'));
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'key-87654321');
  await service.getBackup('x/../y');
  assert.ok(calls[1].url.endsWith('/backups/x%2F..%2Fy'));
});

test('each service method hits the documented route and verb', async () => {
  const { service, calls } = svc();
  await service.overview();
  await service.listBackups({ status: 'completed', limit: 25, offset: 0 });
  await service.verifyBackup('b1');
  await service.listTasks({ limit: 20 });
  await service.getTask('t1');
  await service.cancelTask('t1');
  await service.auditEvents({ limit: 50 });
  await service.state();
  await service.setMaintenance(true, 'disk swap');
  const seen = calls.map((c) => `${c.init.method} ${c.url.replace('http://api.test:8087/api/v1/data-mgmt', '')}`);
  assert.deepEqual(seen, [
    'GET /overview',
    'GET /backups?status=completed&limit=25&offset=0',
    'POST /backups/b1/verify',
    'GET /tasks?limit=20',
    'GET /tasks/t1',
    'POST /tasks/t1/cancel',
    'GET /audit-events?limit=50',
    'GET /state',
    'POST /state/maintenance',
  ]);
  assert.deepEqual(JSON.parse(calls[8].init.body), { enabled: true, note: 'disk swap' });
});

test('idempotency keys are unique, match the server rule, and have a fallback', () => {
  const rule = /^[A-Za-z0-9_-]{8,64}$/;
  const a = newIdempotencyKey();
  assert.match(a, rule);
  assert.notEqual(a, newIdempotencyKey());
  const fallback = newIdempotencyKey({ getRandomValues: (b) => b.fill(7) });
  assert.match(fallback, rule);
  assert.match(newIdempotencyKey(null), rule);
});

test('a refused schedule keeps its structured detail and is described with the limit', async () => {
  const { describeError } = await load('utils/dataMgmtFormat.js');
  const { createDataMgmtService } = await load('services/dataMgmtService.js');
  const detail = { code: 'cron_too_frequent', field: 'expression', min_interval_minutes: 60, job: 'backup' };
  const { api } = client(() => new Response(JSON.stringify({ detail }), { status: 400, headers: { 'content-type': 'application/json' } }));
  const service = createDataMgmtService({ client: api });
  await assert.rejects(() => service.putPolicy({ backup: { cron: '*/10 * * * *' } }), (err) => {
    assert.equal(err.code, 'cron_too_frequent');
    assert.deepEqual(err.detail, detail);
    assert.equal(describeError(err), 'Triggers must be at least 60 minutes apart.');
    return true;
  });
});

test('previewSchedule posts the expression to the data-management preview route', async () => {
  const { createDataMgmtService } = await load('services/dataMgmtService.js');
  const { api, calls } = client(() => new Response(JSON.stringify({ valid: true, next: [] }), { status: 200, headers: { 'content-type': 'application/json' } }));
  await createDataMgmtService({ client: api }).previewSchedule('0 2 * * *');
  assert.ok(calls[0].url.endsWith('/api/v1/data-mgmt/schedule/preview'));
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { cron: '0 2 * * *' });
});
