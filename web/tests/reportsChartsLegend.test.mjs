/**
 * Remembered legend toggles on the Reports charts: the builders start series
 * and status bands hidden or shown according to the stored per-chart mask,
 * clicking a legend entry stores the new mask, and the two chart kinds
 * (latency, availability) are independent.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const k of ["window", "document", "Element", "HTMLElement", "navigator"]) {
  try { globalThis[k] = dom.window[k]; } catch { Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true }); }
}
const {
  buildAvailabilityChartSvg,
  buildLatencyHistoryChartSvg,
  bindLegendToggles,
  legendRow,
  setLegendStore,
  statusLegendItems,
  latencySeriesLegendItems,
} = await import("../src/js/reports/reportsCharts.js");

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 5, 0, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

const POINTS_AV = Array.from({ length: 6 }, (_, i) => ({ time: iso(T0 + i * 60 * MIN), uptimePct: 99, normalCount: 99, abnormalCount: 1, count: 100 }));
const POINTS_LAT = Array.from({ length: 6 }, (_, i) => ({ time: iso(T0 + i * 60 * MIN), avg: 100 + i, last: 100, max: 150, min: 80, status: 1, count: 10 }));
const SEGMENTS = [
  { status: 0, startTime: iso(T0 + 30 * MIN), endTime: iso(T0 + 40 * MIN), message: "down" },
  { status: 2, startTime: iso(T0 + 100 * MIN), endTime: iso(T0 + 110 * MIN), message: null },
  { status: 5, startTime: iso(T0 + 200 * MIN), endTime: iso(T0 + 210 * MIN), message: null },
];

function fakeStore(initial = {}) {
  const masks = { ...initial };
  const saves = [];
  return {
    masks, saves,
    load: (kind) => masks[kind] ?? null,
    save: (kind, mask) => { masks[kind] = mask; saves.push([kind, mask]); },
  };
}
function mount(html) {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}
const pressed = (el, key) => el.querySelector(`[data-legend-toggle="${key}"]`).getAttribute("aria-pressed");
const hiddenEls = (el, key) => [...el.querySelectorAll(`[data-legend-key="${key}"]`)].map((e) => e.classList.contains("hidden"));
const click = (el) => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));

let store;
beforeEach(() => { store = fakeStore(); setLegendStore(store); document.body.innerHTML = ""; });
afterEach(() => setLegendStore(null));

test("nothing stored: everything starts shown on both charts", () => {
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  const av = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  for (const k of ["series-avg", "series-min", "series-peak", "status-0", "status-2", "status-5"]) assert.equal(pressed(lat, k), "true");
  for (const k of ["status-0", "status-2", "status-5"]) assert.equal(pressed(av, k), "true");
  assert.deepEqual(hiddenEls(lat, "status-2"), [false]);
});

test("latency mask 111101: maintenance starts hidden, in the legend and on the chart", () => {
  store.masks.latency = "111101";
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  assert.equal(pressed(lat, "status-2"), "false");
  assert.deepEqual(hiddenEls(lat, "status-2"), [true]);
  for (const k of ["series-avg", "series-min", "series-peak", "status-0", "status-5"]) assert.equal(pressed(lat, k), "true");
  assert.deepEqual(hiddenEls(lat, "status-0"), [false]);
});

test("latency series masks hide the matching line groups", () => {
  store.masks.latency = "010111";
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  assert.deepEqual(hiddenEls(lat, "series-avg"), [true]);
  assert.deepEqual(hiddenEls(lat, "series-min"), [false]);
  assert.deepEqual(hiddenEls(lat, "series-peak"), [true]);
});

test("availability mask 101 hides only maintenance", () => {
  store.masks.availability = "101";
  const av = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  assert.equal(pressed(av, "status-2"), "false");
  assert.deepEqual(hiddenEls(av, "status-2"), [true]);
  assert.deepEqual(hiddenEls(av, "status-0"), [false]);
});

test("the two charts keep separate masks", () => {
  store.masks.latency = "000000";
  const av = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  for (const k of ["status-0", "status-2", "status-5"]) assert.equal(pressed(av, k), "true", "availability ignores the latency mask");
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  for (const k of ["series-avg", "status-0"]) assert.equal(pressed(lat, k), "false");
});

test("clicking a legend entry hides the elements and stores the new mask for that chart", () => {
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  bindLegendToggles(lat, lat);
  click(lat.querySelector('[data-legend-toggle="status-0"]'));
  assert.deepEqual(store.saves.at(-1), ["latency", "111011"]);
  assert.deepEqual(hiddenEls(lat, "status-0"), [true]);
  click(lat.querySelector('[data-legend-toggle="series-avg"]'));
  assert.deepEqual(store.saves.at(-1), ["latency", "011011"]);
  click(lat.querySelector('[data-legend-toggle="status-0"]'));
  assert.deepEqual(store.saves.at(-1), ["latency", "011111"]);

  const av = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  bindLegendToggles(av, av);
  click(av.querySelector('[data-legend-toggle="status-5"]'));
  assert.deepEqual(store.saves.at(-1), ["availability", "110"]);
  assert.equal(store.masks.latency, "011111", "the latency mask was not touched");
});

test("a toggle made on one render is what the next render starts with", () => {
  const first = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  bindLegendToggles(first, first);
  click(first.querySelector('[data-legend-toggle="status-0"]'));
  const next = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "day"));
  assert.equal(pressed(next, "status-0"), "false");
  assert.deepEqual(hiddenEls(next, "status-0"), [true]);
});

test("keyboard (Enter / Space) toggles and stores too", () => {
  const av = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  bindLegendToggles(av, av);
  av.querySelector('[data-legend-toggle="status-2"]').dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.deepEqual(store.saves.at(-1), ["availability", "101"]);
});

test("the dashboard dialog's separate legend row toggles the chart and shares the latency mask", () => {
  store.masks.latency = "111101";
  const legendEl = mount(legendRow([...latencySeriesLegendItems(), ...statusLegendItems()], "latency"));
  const chartEl = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour", 720, 280, { includeLegend: false }));
  assert.equal(pressed(legendEl, "status-2"), "false");
  assert.deepEqual(hiddenEls(chartEl, "status-2"), [true]);
  bindLegendToggles(legendEl, chartEl);
  click(legendEl.querySelector('[data-legend-toggle="status-2"]'));
  assert.deepEqual(hiddenEls(chartEl, "status-2"), [false]);
  assert.deepEqual(store.saves.at(-1), ["latency", "111111"]);
});

test("a legend row without a chart kind neither reads nor stores anything", () => {
  const row = mount(legendRow(statusLegendItems()));
  assert.equal(row.querySelector("[data-legend-kind]"), null);
  bindLegendToggles(row, row);
  click(row.querySelector('[data-legend-toggle="status-0"]'));
  assert.equal(store.saves.length, 0);
});

test("garbled or short stored masks never break a chart", () => {
  store.masks.latency = "1";
  store.masks.availability = "x1?";
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  const av = mount(buildAvailabilityChartSvg(POINTS_AV, SEGMENTS, "hour"));
  for (const k of ["series-avg", "series-min", "status-5"]) assert.equal(pressed(lat, k), "true");
  assert.deepEqual(["status-0", "status-2", "status-5"].map((k) => pressed(av, k)), ["true", "true", "true"]);
});

test("an unreadable or throwing store falls back to defaults without throwing", () => {
  setLegendStore({ load() { throw new Error("denied"); }, save() { throw new Error("denied"); } });
  const lat = mount(buildLatencyHistoryChartSvg(POINTS_LAT, SEGMENTS, "hour"));
  assert.equal(pressed(lat, "series-avg"), "true");
  bindLegendToggles(lat, lat);
  assert.doesNotThrow(() => click(lat.querySelector('[data-legend-toggle="series-avg"]')));
  assert.deepEqual(hiddenEls(lat, "series-avg"), [true], "the toggle still works for this session");
});
