/**
 * utils/virtualAggregateList.js: planning of window updates while scrolling.
 * A quick flick must only mount the rows that enter (keeping the rest), so a slow main thread does not
 * fall behind the compositor and show the bare page background.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const { planWindowUpdate, adaptiveOverscan } = await import(pathToFileURL(path.join(SRC, 'utils/virtualAggregateList.js')).href);

const size = ([a, b]) => Math.max(0, b - a);
const range = (from, to) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);

/** Applies a plan to the set of mounted item indexes, the way the list does it. */
function apply(mounted, plan, next) {
  if (plan.mode === 'rebuild') return new Set(range(next.start, next.end));
  const out = new Set(mounted);
  for (const [a, b] of [plan.removeBefore, plan.removeAfter]) for (const i of range(a, b)) out.delete(i);
  for (const [a, b] of [plan.addBefore, plan.addAfter]) for (const i of range(a, b)) out.add(i);
  return out;
}

test('first update and non-overlapping jumps rebuild the window', () => {
  assert.equal(planWindowUpdate(null, { start: 0, end: 20 }).mode, 'rebuild');
  assert.equal(planWindowUpdate({ start: 0, end: 0 }, { start: 5, end: 25 }).mode, 'rebuild');
  assert.equal(planWindowUpdate({ start: 0, end: 20 }, { start: 20, end: 40 }).mode, 'rebuild', 'touching but disjoint');
  assert.equal(planWindowUpdate({ start: 50, end: 70 }, { start: 0, end: 20 }).mode, 'rebuild');
});

test('an unchanged range is a no-op', () => {
  assert.equal(planWindowUpdate({ start: 3, end: 23 }, { start: 3, end: 23 }).mode, 'same');
});

test('scrolling down by two rows renders only the two entering rows and drops the two leaving ones', () => {
  const plan = planWindowUpdate({ start: 10, end: 30 }, { start: 12, end: 32 });
  assert.equal(plan.mode, 'incremental');
  assert.deepEqual(plan.removeBefore, [10, 12]);
  assert.deepEqual(plan.addAfter, [30, 32]);
  assert.equal(size(plan.addBefore), 0, 'nothing added above');
  assert.equal(size(plan.removeAfter), 0, 'nothing removed below');
});

test('scrolling up mirrors that', () => {
  const plan = planWindowUpdate({ start: 12, end: 32 }, { start: 10, end: 30 });
  assert.equal(plan.mode, 'incremental');
  assert.deepEqual(plan.addBefore, [10, 12]);
  assert.deepEqual(plan.removeAfter, [30, 32]);
});

test('growing the overscan only adds rows (nothing is torn down)', () => {
  const plan = planWindowUpdate({ start: 10, end: 30 }, { start: 6, end: 36 });
  assert.deepEqual(plan.addBefore, [6, 10]);
  assert.deepEqual(plan.addAfter, [30, 36]);
  assert.ok(plan.removeBefore[1] - plan.removeBefore[0] <= 0 && plan.removeAfter[1] - plan.removeAfter[0] <= 0);
});

test('property: applying a plan always yields exactly the target range, with no duplicates or gaps', () => {
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let trial = 0; trial < 3000; trial++) {
    const n = 5 + rnd(200);
    const ps = rnd(n), pe = Math.min(n, ps + rnd(40));
    const ns = rnd(n), ne = Math.min(n, ns + 1 + rnd(40));
    const prev = pe > ps ? { start: ps, end: pe } : null;
    const next = { start: ns, end: Math.max(ns, ne) };
    const mounted = new Set(prev ? range(prev.start, prev.end) : []);
    const plan = planWindowUpdate(prev, next);
    const result = apply(mounted, plan, next);
    assert.deepEqual([...result].sort((a, b) => a - b), range(next.start, next.end),
      `prev=${JSON.stringify(prev)} next=${JSON.stringify(next)} plan=${JSON.stringify(plan)}`);
  }
});

test('incremental plans never touch more rows than a rebuild would', () => {
  const prev = { start: 40, end: 70 };
  const next = { start: 43, end: 73 };
  const plan = planWindowUpdate(prev, next);
  const touched = [plan.removeBefore, plan.removeAfter, plan.addBefore, plan.addAfter].reduce((n, [a, b]) => n + Math.max(0, b - a), 0);
  assert.ok(touched <= 6, `touched ${touched} rows for a 3-row scroll`);
});

test('adaptiveOverscan: about one viewport of rows, clamped; falls back on bad input', () => {
  assert.equal(adaptiveOverscan(900, 56), 14, 'capped at the maximum');
  assert.equal(adaptiveOverscan(900, 96), 10);
  assert.equal(adaptiveOverscan(200, 96), 4, 'never below the idle overscan');
  assert.equal(adaptiveOverscan(0, 56), 4);
  assert.equal(adaptiveOverscan(900, 0), 4);
  assert.equal(adaptiveOverscan(NaN, 56), 4);
});
