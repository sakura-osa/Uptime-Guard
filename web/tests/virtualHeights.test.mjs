/**
 * utils/virtualHeights.js: the variable-row-height model behind the aggregate virtual list.
 * The old list assumed one height for every row; these tests pin the properties that fixed
 * the scroll jumps (offsets are prefix sums of real heights, not an average).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const { createHeightModel, createHeightStore } = await import(pathToFileURL(path.join(SRC, 'utils/virtualHeights.js')).href);

test('unmeasured rows use the frozen estimate; measured rows use their real height', () => {
  const m = createHeightModel(4, { estimate: 50 });
  assert.equal(m.total(), 200);
  assert.equal(m.set(1, 80), true);
  assert.equal(m.offsetOf(0), 0);
  assert.equal(m.offsetOf(2), 130, 'row 1 is 80px, row 0 is still the estimate');
  assert.equal(m.total(), 230);
});

test('offsets of earlier rows never depend on later rows (no averaging)', () => {
  const m = createHeightModel(100, { estimate: 56 });
  const before = m.offsetOf(10);
  for (let i = 10; i < 100; i += 1) m.set(i, 120);
  assert.equal(m.offsetOf(10), before);
  assert.equal(m.total(), before + 90 * 120);
});

test('set() ignores unusable and equal heights and reports real changes', () => {
  const m = createHeightModel(3, { estimate: 56 });
  assert.equal(m.set(0, 0), false, 'display:none row reads as 0');
  assert.equal(m.set(0, NaN), false);
  assert.equal(m.set(5, 70), false, 'out of range');
  assert.equal(m.set(0, 56.2), false, 'equal to the estimate within tolerance');
  assert.equal(m.set(0, 70), true);
  assert.equal(m.set(0, 70.3), false);
  assert.equal(m.set(0, 90), true);
});

test('indexAt / rangeIn find rows by position with mixed heights', () => {
  const m = createHeightModel(5, { estimate: 10, initial: (i) => [10, 30, 10, 50, 10][i] }); // tops 0,10,40,50,100
  assert.equal(m.total(), 110);
  assert.equal(m.indexAt(0), 0);
  assert.equal(m.indexAt(39.9), 1);
  assert.equal(m.indexAt(40), 2);
  assert.equal(m.indexAt(9999), 4);
  assert.deepEqual(m.rangeIn(5, 45), { start: 0, end: 3 });
  assert.deepEqual(m.rangeIn(50, 100), { start: 3, end: 4 }, 'band ends exactly at the next row top');
  assert.deepEqual(m.rangeIn(-200, -1), { start: 0, end: 0 }, 'band above the list');
  assert.deepEqual(m.rangeIn(500, 900), { start: 0, end: 0 }, 'band below the list');
  assert.deepEqual(m.rangeIn(-50, 9999), { start: 0, end: 5 });
});

test('forgetOutside keeps the mounted rows and re-bases the estimate', () => {
  const m = createHeightModel(6, { estimate: 50, initial: () => 90 });
  m.forgetOutside(2, 4, 60);
  assert.equal(m.isMeasured(1), false);
  assert.equal(m.isMeasured(2), true);
  assert.equal(m.estimate, 60);
  assert.equal(m.total(), 60 * 4 + 90 * 2);
});

test('an empty list is safe', () => {
  const m = createHeightModel(0);
  assert.equal(m.total(), 0);
  assert.deepEqual(m.rangeIn(0, 100), { start: 0, end: 0 });
  assert.equal(m.indexAt(10), 0);
});

test('store: heights survive between renders, and are dropped when the width or layout changes', () => {
  const s = createHeightStore();
  assert.equal(s.validate('g1', 1000, 'a'), false);
  s.write('g1', 'entity-1', 75);
  s.write('g1', 'entity-2', 55);
  assert.equal(s.read('g1', 'entity-1'), 75);
  assert.equal(s.mean('g1'), 65);
  assert.equal(s.validate('g1', 1000.5, 'a'), false, 'sub-pixel width noise keeps the heights');
  assert.equal(s.validate('g1', 700, 'a'), true, 'width changed: rows reflow');
  assert.equal(s.read('g1', 'entity-1'), undefined);
  s.write('g1', 'entity-1', 90);
  assert.equal(s.validate('g1', 700, 'b'), true, 'layout signature changed');
});

test('store: overwriting a row keeps the mean correct; bad values are ignored; lists are LRU-bounded', () => {
  const s = createHeightStore({ maxLists: 2 });
  s.write('a', 'r', 50); s.write('a', 'r', 70); s.write('a', 'x', NaN);
  assert.equal(s.mean('a'), 70);
  s.write('b', 'r', 10); s.write('c', 'r', 10);
  assert.equal(s.read('a', 'r'), undefined, 'oldest list evicted');
  assert.equal(s.meanAll(), 10);
});

test('setEstimate re-bases only unmeasured rows', () => {
  const m = createHeightModel(5, { estimate: 56 });
  m.set(0, 158);
  m.setEstimate(158.2);
  assert.equal(m.heightOf(0), 158);
  assert.equal(m.heightOf(4), 158.2);
  assert.ok(Math.abs(m.total() - (158 + 4 * 158.2)) < 1e-6);
  m.setEstimate(NaN);
  assert.equal(m.estimate, 158.2);
});
