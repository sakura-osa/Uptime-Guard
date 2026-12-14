/**
 * views/filterPipeline.js refreshStatusBars(): a status bar that has no width (the other of desktop row /
 * phone card, or a collapsed group) is not drawn; it is drawn as soon as it has a width and the bars are
 * refreshed (resize / group expansion do that).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>');
const { window } = dom;
for (const k of ['window', 'document', 'HTMLElement', 'Element', 'Node']) {
  Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true });
}
// jsdom has no layout: clientWidth comes from a data attribute the test controls.
Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get() { return Number(this.dataset.w || 0); }, configurable: true });
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

const { createFilterPipeline } = await import(pathToFileURL(path.join(SRC, 'views/filterPipeline.js')).href);

const blocks = Array.from({ length: 20 }, () => ({ status: 1, count: 4, bucket_start: '2026-01-01T00:00:00Z' }));
const store = {
  getStatusBar: (id) => (id === 'sb1' ? { blocks, compact: false } : null),
  getStatusBarDensity: () => ({}),
  getPreviewWidth: () => 0,
};

function setup() {
  const app = window.document.getElementById('app');
  app.innerHTML = `<div class="status-container" data-status-id="sb1" data-w="300"></div>
                   <div class="status-container" data-status-id="sb1" data-w="0"></div>`;
  const pipeline = createFilterPipeline({ store, getAppEl: () => app, getGrouped: () => [], getLatencyRows: () => ({}), getUnbindEvents: () => null, getStatusBarDensityControl: () => null });
  return { app, pipeline, [Symbol.for('c')]: app.querySelectorAll('.status-container') };
}

test('only the container that is displayed gets a bar; the hidden one stays empty', () => {
  const { app, pipeline } = setup();
  pipeline.refreshStatusBars(app);
  const [shown, hidden] = app.querySelectorAll('.status-container');
  assert.ok(shown.querySelectorAll('.status-block').length > 0, 'visible bar is drawn');
  assert.equal(hidden.childNodes.length, 0, 'hidden bar is not drawn');
});

test('the hidden container is drawn once it has a width and the bars are refreshed', () => {
  const { app, pipeline } = setup();
  pipeline.refreshStatusBars(app);
  const hidden = app.querySelectorAll('.status-container')[1];
  hidden.dataset.w = '300'; // breakpoint crossed
  pipeline.refreshStatusBars(app);
  assert.ok(hidden.querySelectorAll('.status-block').length > 0);
});
