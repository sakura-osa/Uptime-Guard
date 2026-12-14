/**
 * components/latencyChartCache.js: the light half of the latency chart popup.
 * The sparkline calls cacheLatencySeries() on every render, so this module must stay cheap and must
 * not statically depend on the heavy chart code (that is covered by bundle.test.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const cache = await import(pathToFileURL(path.join(SRC, 'components/latencyChartCache.js')).href);

const point = (i) => ({ time: `2026-11-09T0${i}:00:00Z`, avg: 10 + i, last: 10, max: 20, status: 1, index: i });

test('series payloads are cached as given (falsy entries dropped)', () => {
  cache.cacheLatencySeries('entity-1', { series: [point(1), null, point(2)], title: 'A', timeSpan: '6h' });
  const entry = cache.getCachedLatency('entity-1');
  assert.equal(entry.series.length, 2);
  assert.equal(entry.title, 'A');
  assert.equal(entry.timeSpan, '6h');
});

test('sparkline slots keep only real points', () => {
  cache.cacheLatencySeries('entity-2', { slots: [null, point(1), null, point(2)] });
  assert.equal(cache.getCachedLatency('entity-2').series.length, 2);
});

test('API rows are converted to a series', () => {
  cache.cacheLatencySeries('entity-3', {
    rows: [{ bucket_start: '2026-11-09T01:00:00Z', status: 1, latency_avg_ms: 12, latency_max_ms: 30, latency_last_ms: 11, count: 3 }],
  });
  assert.equal(cache.getCachedLatency('entity-3').series.length, 1);
});

test('keys are normalized to strings; empty keys are ignored', () => {
  cache.cacheLatencySeries(42, { series: [point(1)] });
  assert.ok(cache.getCachedLatency('42'));
  assert.ok(cache.getCachedLatency(42));
  cache.cacheLatencySeries('', { series: [point(1)] });
  cache.cacheLatencySeries(null, { series: [point(1)] });
  assert.equal(cache.getCachedLatency(''), undefined);
});

test('fetchedAt falls back to the dashboard clock, and an explicit value wins', () => {
  cache.setLatencyFetchedAt(1700000000000);
  assert.equal(cache.getLatencyFetchedAt(), 1700000000000);
  cache.cacheLatencySeries('entity-4', { series: [point(1)] });
  assert.equal(cache.getCachedLatency('entity-4').fetchedAt, 1700000000000);
  cache.cacheLatencySeries('entity-5', { series: [point(1)], fetchedAt: 5 });
  assert.equal(cache.getCachedLatency('entity-5').fetchedAt, 5);
  cache.setLatencyFetchedAt('nope');
  assert.equal(cache.getLatencyFetchedAt(), null);
});

test('the binder remembers the live reports data getter and binds a root only once', () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const root = dom.window.document.getElementById('root');
  const getter = () => ({ fetchStatusSegments: async () => ({}) });

  cache.bindLatencyChartModal(root, { getReportsData: getter });
  assert.strictEqual(cache.getReportsDataGetter(), getter);

  const added = [];
  const orig = root.addEventListener.bind(root);
  root.addEventListener = (...a) => { added.push(a[0]); return orig(...a); };
  cache.bindLatencyChartModal(root, {});
  assert.deepEqual(added, [], 'binding the same root again adds no second click listener');
});

test('clicks that are not on a latency chart are left alone', () => {
  const dom = new JSDOM('<!doctype html><div id="root"><button id="b">x</button></div>');
  const { document, MouseEvent, Element } = dom.window;
  globalThis.Element = Element; // the binder checks `instanceof Element`
  const root = document.getElementById('root');
  cache.bindLatencyChartModal(root, {});
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
  document.getElementById('b').dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, false);
  delete globalThis.Element;
});

test('a click on a chart is claimed at once and opens the modal through the lazy import', async () => {
  const dom = new JSDOM(
    '<!doctype html><div id="root"><div class="latency-sparkline" data-latency-key="entity-9"><svg data-latency-chart id="c"></svg></div></div>',
    { pretendToBeVisual: true }
  );
  const { document, MouseEvent } = dom.window;
  // jsdom has no <dialog>.showModal(); the real browsers do
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  const globals = { window: dom.window, document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement };
  Object.assign(globalThis, globals);
  try {
    cache.cacheLatencySeries('entity-9', { series: [point(1), point(2), point(3)], title: 'Proxy', timeSpan: '6h' });
    const root = document.getElementById('root');
    cache.bindLatencyChartModal(root, {});

    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    document.getElementById('c').dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true, 'preventDefault must not wait for the lazy import');
    assert.equal(document.getElementById('latency-chart-modal'), null, 'the heavy code has not run yet');

    for (let i = 0; i < 200 && !document.getElementById('latency-chart-modal'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const dlg = document.getElementById('latency-chart-modal');
    assert.ok(dlg, 'the modal is created once the lazily imported code has loaded');
    assert.ok(dlg.hasAttribute('open'));
    assert.match(dlg.querySelector('[data-role="title"]').textContent, /Proxy/);
  } finally {
    for (const k of Object.keys(globals)) delete globalThis[k];
  }
});

test('the light module has no static import of the heavy chart code', () => {
  const src = fs.readFileSync(path.join(SRC, 'components/latencyChartCache.js'), 'utf8');
  const staticImports = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gms)].map((m) => m[1]);
  for (const spec of staticImports) {
    assert.ok(!/reports\/|LatencyChartModal/.test(spec), `static import of "${spec}" would pull the charts back into first paint`);
  }
  assert.match(src, /import\("\.\/LatencyChartModal\.js"\)/, 'the heavy half stays reachable through a dynamic import');
});
