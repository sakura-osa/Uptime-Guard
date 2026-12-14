/**
 * utils/virtualAggregateList.js mounted in jsdom with a small fake layout engine (jsdom has none):
 * row heights differ (55px vs 75px), and the list must keep rows where the user expects them.
 * Real-browser versions of the same checks live in tests/browser/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const N = 150;
const VIEW_H = 800;
const LIST_DOC_TOP = 300; // header etc. above the list
let uniform = null; // phone-sized cards: every row the same, and far from the 56px default estimate
const heightOf = (n) => uniform ?? (n <= N / 2 ? 55 : 75);
const trueTotal = Array.from({ length: N }, (_, i) => (i + 1 <= N / 2 ? 55 : 75)).reduce((a, b) => a + b, 0);

// ---- jsdom + fake layout -------------------------------------------------------------------
const dom = new JSDOM('<!doctype html><body><div id="app"></div></body>', { pretendToBeVisual: false });
const { window } = dom;
for (const k of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'CSS']) {
  if (window[k] !== undefined) Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true });
}
let scrollY = 0;
let hidden = false;
let pending = [];
Object.defineProperty(window, 'scrollY', { get: () => scrollY, configurable: true });
Object.defineProperty(window.document.documentElement, 'clientHeight', { get: () => VIEW_H, configurable: true });
window.innerHeight = VIEW_H;
globalThis.requestAnimationFrame = (cb) => { pending.push(cb); return pending.length; };
globalThis.cancelAnimationFrame = () => {};
window.requestAnimationFrame = globalThis.requestAnimationFrame;
window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
const flush = () => { for (let i = 0; i < 20 && pending.length; i += 1) { const run = pending; pending = []; run.forEach((cb) => cb()); } };
let scrollAdjustments = 0;
window.scrollBy = (a, b) => { const d = typeof a === 'object' ? a.top : b; scrollY += d; scrollAdjustments += 1; };

const rowNumber = (row) => Number(/Target (\d+)/.exec(row.textContent)?.[1]);
const px = (v) => parseFloat(v) || 0;
const rect = (top, height) => ({ top, height, bottom: top + height, left: 0, right: 1000, width: 1000 });

window.Element.prototype.getClientRects = function () { return hidden && this.closest?.('.ug-virtual-list') ? [] : [{}]; };
window.Element.prototype.getBoundingClientRect = function () {
  if (this.classList?.contains('ug-virtual-list')) {
    return rect(LIST_DOC_TOP - scrollY, px(this.querySelector('[data-ug-virtual-space]').style.height));
  }
  if (this.hasAttribute?.('data-ug-virtual-window')) {
    const list = this.parentElement.getBoundingClientRect();
    const dy = px(/translateY\(([-\d.]+)px\)/.exec(this.style.transform || '')?.[1]);
    return rect(list.top + dy, [...this.children].reduce((s, r) => s + heightOf(rowNumber(r)), 0));
  }
  if (this.parentElement?.hasAttribute?.('data-ug-virtual-window')) {
    const top = this.parentElement.getBoundingClientRect().top;
    let y = 0;
    for (const sib of this.parentElement.children) { if (sib === this) break; y += heightOf(rowNumber(sib)); }
    return rect(top + y, heightOf(rowNumber(this)));
  }
  return rect(0, 0);
};

const { createVirtualAggregateList, bindVirtualAggregateLists, pruneVirtualAggregateSpecs } =
  await import(pathToFileURL(path.join(SRC, 'utils/virtualAggregateList.js')).href);

const items = Array.from({ length: N }, (_, i) => ({ item: { id: i + 1, name: `Target ${i + 1}`, url: `https://example.com/${i + 1}`, check_type: 'http' }, d: { entity_id: i + 1 } }));

function mountList(listKey = 'g-test') {
  const app = window.document.getElementById('app');
  const { html } = createVirtualAggregateList(items, { rowCtx: { groupId: listKey, registerStatusBar: () => 'sb' } });
  app.innerHTML = html;
  bindVirtualAggregateLists(app, {});
  flush();
  return app.querySelector('.ug-virtual-list');
}

const snap = (list) => {
  const win = list.querySelector('[data-ug-virtual-window]');
  const rows = {};
  for (const r of win.children) rows[rowNumber(r)] = r.getBoundingClientRect().top;
  const w = win.getBoundingClientRect();
  const l = list.getBoundingClientRect();
  return { rows, winTop: w.top, winBottom: w.bottom, listBottom: l.bottom, listH: l.height, count: win.children.length };
};

function scrollTo(list, y) {
  const before = scrollY;
  scrollY = y;
  window.dispatchEvent(new window.Event('scroll'));
  flush();
  return y - before;
}

function assertCovers(list, label) {
  const s = snap(list);
  const visTop = Math.max(0, LIST_DOC_TOP - scrollY);
  const visBottom = Math.min(VIEW_H, s.listBottom);
  assert.ok(s.winTop <= visTop + 1, `${label}: window starts above the viewport (${s.winTop} vs ${visTop})`);
  assert.ok(s.winBottom >= visBottom - 1, `${label}: window reaches the viewport bottom (${s.winBottom} vs ${visBottom})`);
  assert.ok(s.winBottom <= s.listBottom + 1, `${label}: window stays inside the list box`);
}

test('scrolling down: window always covers the viewport, no row moves except by the scroll itself, total converges to the real height', () => {
  pruneVirtualAggregateSpecs();
  const list = mountList('down');
  let prev = snap(list);
  for (let y = 0; y <= trueTotal + LIST_DOC_TOP; y += 250) {
    const asked = scrollTo(list, y);
    const cur = snap(list);
    assertCovers(list, `y=${y}`);
    for (const [n, top] of Object.entries(cur.rows)) {
      if (n in prev.rows) assert.ok(Math.abs(top - prev.rows[n] + asked) <= 1.01, `row ${n} jumped at y=${y}`);
    }
    prev = cur;
  }
  scrollTo(list, trueTotal);
  assert.equal(Math.round(snap(list).listH), trueTotal, 'spacer equals the sum of real heights once everything was measured');
});

test('jumping to the bottom and scrolling back up does not shift rows (rows above were never measured)', () => {
  pruneVirtualAggregateSpecs();
  const list = mountList('up');
  scrollTo(list, trueTotal);
  assertCovers(list, 'bottom');
  let y = scrollY;
  let prev = snap(list);
  let compensated = 0;
  while (y > 0) {
    const before = scrollAdjustments;
    const asked = scrollTo(list, Math.max(0, y - 250));
    compensated += scrollAdjustments - before;
    y = scrollY - 0; // compensation may have moved it; continue from the requested position
    y = Math.max(0, y);
    const cur = snap(list);
    assertCovers(list, `up y=${y}`);
    for (const [n, top] of Object.entries(cur.rows)) {
      if (n in prev.rows) assert.ok(Math.abs(top - prev.rows[n] + asked) <= 1.01, `row ${n} jumped scrolling up`);
    }
    prev = cur;
    if (asked === 0) break;
  }
});

test('a re-render (refresh tick) starts from the remembered heights: same spacer, no layout reset', () => {
  pruneVirtualAggregateSpecs();
  const first = mountList('tick');
  for (let y = 0; y <= trueTotal; y += 400) scrollTo(first, y);
  scrollTo(first, 2000);
  const heightBefore = snap(first).listH;
  const second = mountList('tick'); // what applyFilterAndRender does on every refresh
  assert.equal(Math.round(snap(second).listH), Math.round(heightBefore));
  assertCovers(second, 'after re-render');
});

test('a collapsed (display:none) list is left alone instead of being remounted at the end', () => {
  pruneVirtualAggregateSpecs();
  const list = mountList('hidden');
  const win = list.querySelector('[data-ug-virtual-window]');
  const firstBefore = rowNumber(win.firstElementChild);
  hidden = true;
  scrollTo(list, 5000);
  hidden = false;
  assert.equal(rowNumber(win.firstElementChild), firstBefore);
});

test('phone-sized rows: the estimate is re-based from the first rows, and a re-render keeps the visible row on screen', () => {
  pruneVirtualAggregateSpecs();
  uniform = 158;
  try {
    const first = mountList('phone');
    // After the first measured rows the unmeasured rows are estimated near 158, not the 56 default.
    assert.ok(snap(first).listH > N * 120, `spacer should be near ${N * 158}, got ${snap(first).listH}`);

    for (let y = 0; y <= 3000; y += 250) scrollTo(first, y);
    const topRow = (list) => Object.entries(snap(list).rows).map(([n, top]) => [Number(n), top]).find(([, top]) => top + 158 > 0);
    const [rowNumberBefore, topBefore] = topRow(first);

    const second = mountList('phone'); // what a refresh does: a brand-new element for the same list
    const [rowNumberAfter, topAfter] = topRow(second);
    assert.equal(rowNumberAfter, rowNumberBefore, 'the same row is at the top of the screen');
    assert.ok(Math.abs(topAfter - topBefore) <= 1, `row moved ${topAfter - topBefore}px across the re-render`);
    assertCovers(second, 'after phone re-render');
  } finally {
    uniform = null;
  }
});
