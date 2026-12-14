/**
 * Boot-chain guards (Phase 2):
 *  - requests started by index.html are handed to the first real caller once, while fresh;
 *  - the API client uses them only for GETs made with the real fetch;
 *  - the inline head script starts the API calls and the locale files from the right URLs;
 *  - timer refreshes reuse the groups tree + intervals, every other load fetches them again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(WEB, 'src', 'js', rel)).href);
const { takeEarlyResponse, EARLY_MAX_AGE_MS } = await load('api/earlyRequests.js');
const { createApiClient } = await load('api/client.js');
const { createDataService } = await load('services/dataService.js');

const okResp = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

// --- earlyRequests ------------------------------------------------------------------------------

test('an early response is one-shot', async () => {
  const store = { t: 0, p: { k: Promise.resolve(okResp({ a: 1 })) } };
  const first = await takeEarlyResponse('k', { now: () => 1000, store });
  assert.deepEqual(await first.json(), { a: 1 });
  assert.equal(await takeEarlyResponse('k', { now: () => 1000, store }), null);
});

test('stale, rejected, non-2xx and missing early responses all fall back to null', async () => {
  const mk = (p) => ({ t: 0, p: { k: p } });
  assert.equal(await takeEarlyResponse('k', { now: () => EARLY_MAX_AGE_MS + 1, store: mk(Promise.resolve(okResp({}))) }), null, 'expired');
  assert.equal(await takeEarlyResponse('k', { now: () => 1, store: mk(Promise.reject(new Error('net'))) }), null, 'rejected');
  assert.equal(await takeEarlyResponse('k', { now: () => 1, store: mk(Promise.resolve(new Response('x', { status: 500 }))) }), null, '500');
  assert.equal(await takeEarlyResponse('nope', { now: () => 1, store: mk(Promise.resolve(okResp({}))) }), null, 'missing');
  assert.equal(await takeEarlyResponse('k', { store: undefined }), null, 'no store at all');
});

test('entries created later by the head script are awaited through `ready`', async () => {
  const store = { t: 0, p: {}, ready: null };
  store.ready = new Promise((r) => setTimeout(() => { store.p['locale:en'] = Promise.resolve(okResp({ hi: 1 })); r(); }, 5));
  const resp = await takeEarlyResponse('locale:en', { now: () => 1, store });
  assert.deepEqual(await resp.json(), { hi: 1 });
});

test('a missing API prefetch does not wait for locale prefetch setup', async () => {
  let readyAccessed = false;
  const store = {
    t: Date.now(),
    p: {},
    get ready() {
      readyAccessed = true;
      return Promise.resolve();
    },
  };
  assert.equal(await takeEarlyResponse('http://api/x', { store }), null);
  assert.equal(readyAccessed, false);
});

// --- API client ---------------------------------------------------------------------------------

test('the client uses an early GET once with the real fetch, then makes real requests', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(url); return okResp({ via: 'network' }); };
  globalThis.window = { __ugEarly: { t: Date.now(), p: { 'http://api/x': Promise.resolve(okResp({ via: 'early' })) } } };
  try {
    const client = createApiClient({ baseUrl: 'http://api' });
    assert.deepEqual(await client.get('/x'), { via: 'early' });
    assert.deepEqual(await client.get('/x'), { via: 'network' }, 'second call is a real request');
    assert.deepEqual(calls, ['http://api/x']);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.window;
  }
});

test('the client ignores early requests for injected fetch implementations and for non-GET calls', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(`${init.method} ${url}`); return okResp({ via: 'injected' }); };
  globalThis.window = { __ugEarly: { t: Date.now(), p: { 'http://api/x': Promise.resolve(okResp({ via: 'early' })) } } };
  try {
    const client = createApiClient({ baseUrl: 'http://api', fetchImpl });
    assert.deepEqual(await client.get('/x'), { via: 'injected' });
    await client.post?.('/x', {});
    assert.ok(calls.every((c) => !c.includes('early')));
  } finally {
    delete globalThis.window;
  }
});

test('an already-aborted request does not consume the early response', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_u, init) => { if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError'); return okResp({}); };
  const early = Promise.resolve(okResp({ via: 'early' }));
  globalThis.window = { __ugEarly: { t: Date.now(), p: { 'http://api/x': early } } };
  try {
    const ac = new AbortController(); ac.abort();
    await assert.rejects(createApiClient({ baseUrl: 'http://api' }).get('/x', { signal: ac.signal }), /abort/i);
    assert.ok(globalThis.window.__ugEarly.p['http://api/x'], 'still available for the next caller');
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.window;
  }
});

// --- inline script in index.html ------------------------------------------------------------------

function runHeadScript({ config, storedLanguage = '', storedApiToken = '', navigatorLanguages = ['en-US'] }) {
  const html = fs.readFileSync(path.join(WEB, 'src', 'index.html'), 'utf8');
  const script = html.split('<script>').map((s) => s.split('</script>')[0]).find((s) => s.includes('__ugEarly'));
  assert.ok(script, 'index.html has the early-request script');
  const requested = [];
  const requests = [];
  const manifest = { languages: { en: {}, 'zh-CN': {}, 'zh-TW': {} } };
  const fetchStub = (url, init) => {
    requested.push(url);
    requests.push({ url, init });
    return Promise.resolve(okResp(url.endsWith('manifest.json') ? manifest : {}));
  };
  const win = { configPromise: Promise.resolve(config) };
  const ctx = vm.createContext({
    window: win, fetch: fetchStub, Date, Promise, String, Object, Array,
    navigator: { languages: navigatorLanguages, language: navigatorLanguages[0] },
    localStorage: { getItem: (k) => (k === 'UG_Language' && storedLanguage ? storedLanguage : null) },
    sessionStorage: { getItem: (k) => (k === 'UG_API_Auth_Token' ? storedApiToken : null) },
  });
  vm.runInContext(script, ctx);
  return { requested, requests, win };
}

test('head script: skips protected API prefetch without a saved bearer token', async () => {
  const { requested, win } = runHeadScript({ config: { api_base_url: 'https://api.example.com/' } });
  await win.__ugEarly.ready; await new Promise((r) => setTimeout(r, 5));
  assert.ok(requested.includes('https://api.example.com/api/v1/config/public'));
  assert.ok(!requested.includes('https://api.example.com/api/v1/config/intervals'));
  assert.ok(!requested.includes('https://api.example.com/api/v1/entities/tree'));
  assert.ok(requested.includes('/locales/manifest.json'));
});

test('head script: sends the saved bearer token with protected prefetches', async () => {
  const { requests, requested, win } = runHeadScript({
    config: { api_base_url: 'https://api.example.com/' },
    storedApiToken: 'test-token',
  });
  await win.__ugEarly.ready; await new Promise((r) => setTimeout(r, 5));
  assert.ok(requested.includes('https://api.example.com/api/v1/config/public'));
  for (const path of ['/api/v1/config/intervals', '/api/v1/entities/tree']) {
    const request = requests.find(({ url }) => url === `https://api.example.com${path}`);
    assert.ok(request, `${path} should be prefetched`);
    assert.equal(request.init.headers.Authorization, 'Bearer test-token');
    assert.ok(Object.keys(win.__ugEarly.p).includes(`https://api.example.com${path}`));
  }
  assert.equal(
    requests.find(({ url }) => url.endsWith('/api/v1/config/public')).init,
    undefined,
    'public config does not need a bearer token',
  );
});

test('head script: no API base means no API prefetch (the app would fail on it too)', async () => {
  const { requested, win } = runHeadScript({ config: { api_base_url: '' } });
  await win.__ugEarly.ready;
  assert.ok(!requested.some((u) => u.includes('/api/v1/')));
});

test('head script: locale choice mirrors i18n.js (stored choice, aliases, English fallback)', async () => {
  const run = async (opts) => { const r = runHeadScript({ config: {}, ...opts }); await r.win.__ugEarly.ready; return r.requested.filter((u) => /locales\/(?!manifest)/.test(u)).sort(); };
  assert.deepEqual(await run({ navigatorLanguages: ['en-US'] }), ['/locales/en.json']);
  assert.deepEqual(await run({ navigatorLanguages: ['zh-HK'] }), ['/locales/en.json', '/locales/zh-TW.json']);
  assert.deepEqual(await run({ navigatorLanguages: ['zh'] }), ['/locales/en.json', '/locales/zh-CN.json'], 'bare zh -> first zh-* catalogue');
  assert.deepEqual(await run({ storedLanguage: 'zh-CN', navigatorLanguages: ['en-US'] }), ['/locales/en.json', '/locales/zh-CN.json'], 'stored choice wins');
  assert.deepEqual(await run({ navigatorLanguages: ['fr-FR'] }), ['/locales/en.json'], 'unsupported language: English only, no 404s');
});

// --- structure reuse on timer ticks -----------------------------------------------------------------

function counting() {
  const n = { intervals: 0, tree: 0, blocks: 0 };
  return {
    n,
    endpoints: {
      async getIntervals() { n.intervals += 1; return { interval: 60, timespan_hours: 3, max_blocks: 36 }; },
      async getEntitiesTree() { n.tree += 1; return [{ id: 1, name: 'G', is_enabled: true, entities: [{ id: 11, name: 'A' }] }]; },
      async getStatusBlocksBatchTimespan() { n.blocks += 1; return { 11: [] }; },
      async getLatencySeriesBatchTimespan() { return { 11: [{ latency_avg_ms: 10 }] }; },
    },
  };
}

test('reuseStructure reuses the groups tree only; intervals are always refetched (a changed scheduler.interval must reach the UI)', async () => {
  const { n, endpoints } = counting();
  const svc = createDataService({ endpoints });
  await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });
  const tick = await svc.loadGroupedData({ groupOrder: [], cardOrder: [], reuseStructure: true });
  assert.deepEqual([n.intervals, n.tree, n.blocks], [2, 1, 2], 'tick refetched intervals, reused the tree, fetched blocks');
  assert.equal(tick.intervals.timespan_hours, 3);
  assert.equal(tick.groups[0].name, 'G');
  await svc.loadGroupedData({ groupOrder: [], cardOrder: [] });
  assert.deepEqual([n.intervals, n.tree], [3, 2], 'edits / manual reloads / tab return refetch the tree too');
});

test('reuseStructure on the very first load still fetches, and an expired structure is refetched', async () => {
  const { n, endpoints } = counting();
  const svc = createDataService({ endpoints });
  await svc.loadGroupedData({ groupOrder: [], cardOrder: [], reuseStructure: true });
  assert.deepEqual([n.intervals, n.tree], [1, 1]);
  const realNow = Date.now;
  Date.now = () => realNow() + 6 * 60 * 1000;
  try {
    await svc.loadGroupedData({ groupOrder: [], cardOrder: [], reuseStructure: true });
  } finally { Date.now = realNow; }
  assert.deepEqual([n.intervals, n.tree], [2, 2]);
});

test('only the refresh timer asks for structure reuse', () => {
  const life = fs.readFileSync(path.join(WEB, 'src/js/lifecycle/refreshLifecycle.js'), 'utf8');
  assert.equal((life.match(/reuseStructure: true/g) || []).length, 1);
  assert.match(life.split('setInterval(')[1].split('}, refreshInterval')[0], /reuseStructure: true/);
});

// --- first-load skeleton ------------------------------------------------------------------------------

test('first load shows the page skeleton instead of the full-screen overlay', () => {
  const html = fs.readFileSync(path.join(WEB, 'src/index.html'), 'utf8');
  assert.match(html, /<div id="app"[^>]*>\s*<!--[^>]*-->\s*<div id="app-skeleton"/, 'skeleton lives inside #app so the first render replaces it');
  assert.match(html, /id="app-skeleton"[^>]*min-h-\[100svh\]/, 'tall enough that the footer is not pulled into view (layout shift)');
  const app = fs.readFileSync(path.join(WEB, 'src/js/app.js'), 'utf8');
  assert.match(app, /overlay:\s*false,\s*\}\);/, 'start() opts out of the overlay');
  assert.match(app, /showLoadingFlag && opts\.overlay !== false/, 'load() honours the opt-out');
});
