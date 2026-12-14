import { test } from "node:test";
import assert from "node:assert/strict";
import { revealRowsInList } from "../src/js/reports/reportsCharts.js";

// Minimal layout stub: the list box starts at viewport y=100, each row is 50px
// tall, and rows are stacked from the top of the scrollable content.
function makeList({ scrollTop = 0, clientHeight = 200, rows = 10 } = {}) {
  const list = {
    scrollTop,
    clientHeight,
    clientTop: 0,
    getBoundingClientRect: () => ({ top: 100 }),
  };
  const row = (i) => ({
    getBoundingClientRect: () => {
      const top = 100 - list.scrollTop + i * 50;
      return { top, bottom: top + 50 };
    },
  });
  return { list, rows: Array.from({ length: rows }, (_, i) => row(i)) };
}

test("fully visible rows do not scroll the list", () => {
  const { list, rows } = makeList();
  assert.equal(revealRowsInList(list, rows[1], rows[2]), false);
  assert.equal(list.scrollTop, 0);
});

test("rows below the viewport scroll just enough to reveal their bottom", () => {
  const { list, rows } = makeList();
  assert.equal(revealRowsInList(list, rows[5], rows[6]), true);
  assert.equal(list.scrollTop, 7 * 50 - 200);
});

test("rows above the viewport scroll to their top", () => {
  const { list, rows } = makeList({ scrollTop: 300 });
  assert.equal(revealRowsInList(list, rows[2], rows[3]), true);
  assert.equal(list.scrollTop, 2 * 50);
});

test("a cluster taller than the box that is partly visible is left alone", () => {
  const { list, rows } = makeList({ scrollTop: 100 });
  // rows 1..8 span 50..450; the box shows 100..300 → partly visible.
  assert.equal(revealRowsInList(list, rows[1], rows[8]), false);
  assert.equal(list.scrollTop, 100);
});

test("a taller-than-box cluster fully off-screen aligns its top row", () => {
  const { list, rows } = makeList({ scrollTop: 0, rows: 20 });
  assert.equal(revealRowsInList(list, rows[10], rows[16]), true);
  assert.equal(list.scrollTop, 10 * 50);
});

test("missing elements are a no-op", () => {
  assert.equal(revealRowsInList(null, null, null), false);
});
