/**
 * Page-load performance guards (Phase 0):
 *  - loadGroupedData requests intervals and the groups tree concurrently, and only once;
 *  - status blocks / latency still wait for the intervals (they use timespan_hours / max_blocks);
 *  - the session snapshot keeps latency rows, degrades under quota pressure and coalesces writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
const { createDataService } = await load('services/dataService.js');

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Endpoint stubs that record the order in which requests start and finish. */
function makeEndpoints({ intervalsDelay = 20, groupsDelay = 20 } = {}) {
  const log = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    log,
    endpoints: {
      async getIntervals() {
        log.push('intervals:start');
        await wait(intervalsDelay);
        log.push('intervals:end');
        return { interval: 60, timespan_hours: 3, max_blocks: 36 };
      },
      async getEntitiesTree() {
        log.push('groups:start');
        await wait(groupsDelay);
        log.push('groups:end');
        return [{ id: 1, name: 'G', is_enabled: true, entities: [{ id: 11, name: 'A' }] }];
      },
      async getStatusBlocksBatchTimespan(ids, timespan, maxBlocks) {
        log.push(`blocks:${timespan}:${maxBlocks}`);
        return { 11: [] };
      },
      async getLatencySeriesBatchTimespan(ids, timespan) {
        log.push(`latency:${timespan}`);
        return { 11: [{ latency_avg_ms: 10 }] };
      },
    },
  };
}

test('loadGroupedData starts intervals and groups together and fetches intervals once', async () => {
  const { endpoints, log } = makeEndpoints();
  const svc = createDataService({ endpoints });
  const data = await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });

  assert.deepEqual(log.slice(0, 2).sort(), ['groups:start', 'intervals:start'], 'both requests start before either ends');
  assert.equal(log.filter((e) => e === 'intervals:start').length, 1);
  assert.equal(log.filter((e) => e === 'groups:start').length, 1);
  assert.equal(data.intervals.timespan_hours, 3, 'intervals are returned for callers to reuse');
});

test('status blocks and latency use the freshly loaded intervals, even if groups finish first', async () => {
  // groups resolve long before intervals: the history requests must still wait for the intervals
  const { endpoints, log } = makeEndpoints({ intervalsDelay: 40, groupsDelay: 1 });
  const svc = createDataService({ endpoints });
  await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });

  const iEnd = log.indexOf('intervals:end');
  assert.ok(log.indexOf('blocks:3:36') > iEnd, `blocks must start after intervals: ${log}`);
  assert.ok(log.indexOf('latency:3') > iEnd, `latency must start after intervals: ${log}`);
  assert.ok(!log.some((e) => e.startsWith('blocks:6:')), 'default 6h timespan must not leak into the requests');
});

test('a failing intervals request still fails the load (no silent fallback)', async () => {
  const { endpoints } = makeEndpoints();
  endpoints.getIntervals = async () => {
    throw new Error('boom');
  };
  const svc = createDataService({ endpoints });
  await assert.rejects(svc.loadGroupedData({ groupOrder: [], cardOrder: [] }), /boom/);
});

// --- snapshot cache -------------------------------------------------------------------------------

function fakeSessionStorage({ quota = Infinity } = {}) {
  const map = new Map();
  const writes = [];
  return {
    map,
    writes,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      writes.push(v.length);
      if (v.length > quota) throw new DOMException('quota', 'QuotaExceededError');
      map.set(k, v);
    },
  };
}

async function freshCache(storage) {
  globalThis.sessionStorage = storage;
  // cache-busting query: the module keeps module-level pending state
  return import(`${pathToFileURL(path.join(SRC, 'state/cache.js')).href}?t=${Math.random()}`);
}

const grouped = [{ id: 1, items: [{ id: 11 }] }];

test('snapshot keeps latency rows and is written off the calling stack', async () => {
  const storage = fakeSessionStorage();
  const { writeCachedSnapshot, readCachedSnapshot } = await freshCache(storage);

  writeCachedSnapshot(grouped, { interval: 60 }, { 11: [{ latency_avg_ms: 5 }] });
  assert.equal(storage.writes.length, 0, 'serialization must not run synchronously in the render path');

  await tick();
  await tick();
  const snap = readCachedSnapshot();
  assert.deepEqual(snap.latencyRows, { 11: [{ latency_avg_ms: 5 }] });
  assert.deepEqual(snap.svrConfig, { interval: 60 });
  assert.equal(snap.grouped.length, 1);
});

test('rapid successive snapshots are coalesced and the latest wins', async () => {
  const storage = fakeSessionStorage();
  const { writeCachedSnapshot, readCachedSnapshot } = await freshCache(storage);

  writeCachedSnapshot(grouped, null, { 11: [1] });
  writeCachedSnapshot(grouped, null, { 11: [2] });
  writeCachedSnapshot(grouped, null, { 11: [3] });
  await tick();
  await tick();

  assert.equal(storage.writes.length, 1, 'one storage write for three requests');
  assert.deepEqual(readCachedSnapshot().latencyRows, { 11: [3] });
});

test('over quota: degrades to a status-only snapshot instead of caching nothing', async () => {
  const bigLatency = { 11: Array.from({ length: 5000 }, (_, i) => ({ i, latency_avg_ms: i })) };
  const storage = fakeSessionStorage({ quota: 2000 });
  const { writeCachedSnapshot, readCachedSnapshot } = await freshCache(storage);

  writeCachedSnapshot(grouped, null, bigLatency);
  await tick();
  await tick();

  const snap = readCachedSnapshot();
  assert.ok(snap, 'status snapshot survives');
  assert.equal(snap.grouped.length, 1);
  assert.ok(!snap.latencyRows, 'latency rows dropped when they do not fit');
});

test('storage failure never throws into the caller', async () => {
  const storage = fakeSessionStorage({ quota: 0 });
  const { writeCachedSnapshot, readCachedSnapshot } = await freshCache(storage);
  assert.doesNotThrow(() => writeCachedSnapshot(grouped, null, {}));
  await tick();
  await tick();
  assert.equal(readCachedSnapshot(), null);
});
