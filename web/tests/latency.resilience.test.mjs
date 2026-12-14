/**
 * A failed or empty latency refresh must not blank every sparkline.
 * (state/latencyRowsGuard.js + the explicit failure reporting in services/dataService.js)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
const guard = await load('state/latencyRowsGuard.js');
const { createDataService } = await load('services/dataService.js');

const good = { 11: [{ latency_avg_ms: 10 }], 12: [{ latency_avg_ms: 20 }] };

// ---- guard --------------------------------------------------------------------------------------

test('hasLatencySamples: objects and Maps, empty series do not count', () => {
  assert.equal(guard.hasLatencySamples(good), true);
  assert.equal(guard.hasLatencySamples({}), false);
  assert.equal(guard.hasLatencySamples({ 11: [], 12: [] }), false);
  assert.equal(guard.hasLatencySamples(new Map([[11, [{ a: 1 }]]])), true);
  assert.equal(guard.hasLatencySamples(new Map([[11, []]])), false);
  assert.equal(guard.hasLatencySamples(null), false);
  assert.equal(guard.hasLatencySamples(undefined), false);
});

test('a failed refresh keeps the previous samples instead of blanking every sparkline', () => {
  const r = guard.reconcileLatencyRows({ previous: good, incoming: {}, failed: true, staleTicks: 0 });
  assert.strictEqual(r.rows, good);
  assert.equal(r.kept, 'failed');
  assert.equal(r.staleTicks, 1);
});

test('an empty but successful response is bridged too, within a tighter limit', () => {
  const r = guard.reconcileLatencyRows({ previous: good, incoming: {}, staleTicks: 0 });
  assert.strictEqual(r.rows, good);
  assert.equal(r.kept, 'empty');

  const atLimit = guard.reconcileLatencyRows({ previous: good, incoming: {}, staleTicks: guard.MAX_STALE_TICKS_ON_EMPTY });
  assert.deepEqual(atLimit.rows, {}, 'after the limit, genuinely empty data is shown');
  assert.equal(atLimit.kept, false);
});

test('a failure is bridged for a bounded number of refreshes, then the empty state is shown', () => {
  let state = { rows: good, staleTicks: 0 };
  const seen = [];
  for (let i = 0; i < guard.MAX_STALE_TICKS_ON_FAILURE + 2; i++) {
    const r = guard.reconcileLatencyRows({ previous: state.rows, incoming: {}, failed: true, staleTicks: state.staleTicks });
    seen.push(r.kept);
    state = r;
  }
  assert.deepEqual(seen.slice(0, guard.MAX_STALE_TICKS_ON_FAILURE), Array(guard.MAX_STALE_TICKS_ON_FAILURE).fill('failed'));
  assert.deepEqual(seen.slice(guard.MAX_STALE_TICKS_ON_FAILURE), [false, false]);
  assert.equal(guard.hasLatencySamples(state.rows), false);
});

test('a good response is always accepted and resets the counter', () => {
  const fresh = { 11: [{ latency_avg_ms: 99 }] };
  const r = guard.reconcileLatencyRows({ previous: good, incoming: fresh, staleTicks: 4 });
  assert.strictEqual(r.rows, fresh);
  assert.equal(r.staleTicks, 0);
  assert.equal(r.kept, false);
});

test('with nothing to fall back on, the incoming placeholder is used as is', () => {
  const r = guard.reconcileLatencyRows({ previous: {}, incoming: {}, failed: true });
  assert.deepEqual(r.rows, {});
  assert.equal(r.kept, false);
  assert.deepEqual(guard.reconcileLatencyRows({ previous: undefined, incoming: undefined }).rows, {});
});

// ---- data service ---------------------------------------------------------------------------------

function service(latencyImpl) {
  const calls = { latency: 0 };
  const endpoints = {
    async getIntervals() { return { interval: 60, timespan_hours: 1, max_blocks: 12 }; },
    async getEntitiesTree() { return [{ id: 1, name: 'G', is_enabled: true, entities: [{ id: 11, name: 'A' }] }]; },
    async getStatusBlocksBatchTimespan() { return { 11: [] }; },
    async getLatencySeriesBatchTimespan(...args) { calls.latency++; return latencyImpl(calls.latency, ...args); },
  };
  return { calls, svc: createDataService({ endpoints, latencyRetryDelayMs: 1 }) };
}

test('a transient latency failure is retried once and the data arrives', async () => {
  const { svc, calls } = service((n) => { if (n === 1) throw new Error('net::ERR_FAILED'); return good; });
  const data = await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });
  assert.equal(calls.latency, 2);
  assert.equal(data.latencyFailed, false);
  assert.deepEqual(data.latencyRows, good);
});

test('two failures in a row are reported as failed, not as "no samples"', async () => {
  const origError = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const { svc, calls } = service(() => { throw new Error('HTTP 500'); });
    const data = await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });
    assert.equal(calls.latency, 2, 'one retry, no more');
    assert.equal(data.latencyFailed, true);
    assert.deepEqual(data.latencyRows, {});
    assert.ok(logged.some((l) => l.includes('latency fetch failed')), 'the failure is logged with the cause');
  } finally {
    console.error = origError;
  }
});

test('an empty successful response is not a failure', async () => {
  const { svc } = service(() => ({}));
  const data = await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });
  assert.equal(data.latencyFailed, false);
});

test('an aborted request is never retried and still rejects', async () => {
  const { svc, calls } = service(() => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; });
  await assert.rejects(svc.loadGroupedData({ groupOrder: [], cardOrder: [] }), (e) => e.name === 'AbortError');
  assert.equal(calls.latency, 1);
});

test('aborting during the retry delay rejects at once', async () => {
  const ctrl = new AbortController();
  const endpoints = {
    async getIntervals() { return { interval: 60, timespan_hours: 1, max_blocks: 12 }; },
    async getEntitiesTree() { return [{ id: 1, name: 'G', is_enabled: true, entities: [{ id: 11, name: 'A' }] }]; },
    async getStatusBlocksBatchTimespan() { return { 11: [] }; },
    async getLatencySeriesBatchTimespan() { setTimeout(() => ctrl.abort(), 5); throw new Error('boom'); },
  };
  const svc = createDataService({ endpoints, latencyRetryDelayMs: 10_000 });
  const started = Date.now();
  await assert.rejects(svc.loadGroupedData({ signal: ctrl.signal, groupOrder: [], cardOrder: [] }), (e) => e.name === 'AbortError');
  assert.ok(Date.now() - started < 2000, 'did not wait for the full retry delay');
});

test('fetchLatencySeries keeps its original contract (rows object, {} on failure)', async () => {
  const origError = console.error; console.error = () => {};
  try {
    const { svc } = service(() => { throw new Error('x'); });
    assert.deepEqual(await svc.fetchLatencySeries([{ id: 11 }]), {});
    assert.deepEqual(await svc.fetchLatencySeries([]), {});
  } finally { console.error = origError; }
});
