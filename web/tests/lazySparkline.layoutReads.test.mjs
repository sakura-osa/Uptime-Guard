/**
 * utils/lazySparkline.js: all host positions are read before any host is painted.
 * Painting replaces nodes, so a read after a write forces a layout per host (hundreds of ms on a long list).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
const { window } = dom;
for (const k of ['window', 'document', 'HTMLElement', 'Element', 'Node']) {
  Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true });
}
window.innerHeight = 800;
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };

let dirty = false;
let forcedLayouts = 0;
const proto = window.Element.prototype;
const nativeReplace = proto.replaceWith;
const nativeOuter = Object.getOwnPropertyDescriptor(proto, 'outerHTML');
proto.getBoundingClientRect = function () {
  if (dirty) { forcedLayouts += 1; dirty = false; }
  return { top: 10, bottom: 40, left: 0, right: 100, width: 100, height: 30 };
};
// Any DOM write marks layout dirty (what a real engine does).
const mark = () => { dirty = true; };
proto.replaceWith = function (...a) { mark(); return nativeReplace.apply(this, a); };
Object.defineProperty(proto, 'outerHTML', { ...nativeOuter, set(v) { mark(); nativeOuter.set.call(this, v); } });
const nativeInner = Object.getOwnPropertyDescriptor(proto, 'innerHTML');
Object.defineProperty(proto, 'innerHTML', { ...nativeInner, set(v) { mark(); nativeInner.set.call(this, v); } });

const { bindLazySparklines } = await import(pathToFileURL(path.join(SRC, 'utils/lazySparkline.js')).href);

test('in-view hosts are measured first and painted afterwards (no forced layout per host)', () => {
  const root = window.document.getElementById('root');
  root.innerHTML = Array.from({ length: 30 }, (_, i) =>
    `<div data-latency-lazy="1" data-latency-entity="${i}" data-latency-key="entity-${i}"></div>`).join('');
  dirty = false; forcedLayouts = 0;
  bindLazySparklines(root, { 1: [{ latency_avg_ms: 10 }, { latency_avg_ms: 20 }] });
  assert.ok(forcedLayouts <= 1, `expected at most one layout flush, got ${forcedLayouts}`);
});
