/**
 * Reports view additions: the default-metric fallback (a Latency default that
 * turns out to have no data falls back to Availability once) and the
 * expandable Episodes rows with their Notification History link.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const k of ["window", "document", "Element", "HTMLElement", "navigator"]) {
  try { globalThis[k] = dom.window[k]; } catch { Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true }); }
}
const { createReportsView } = await import("../src/js/reports/reportsView.js");

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
const ID = 7;
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function makeData({ latency = [], segments = [] } = {}) {
  const calls = { latency: 0, availability: 0 };
  return {
    calls,
    data: {
      fetchLatencyHistory: async () => { calls.latency += 1; return { [ID]: latency }; },
      fetchAvailability: async () => {
        calls.availability += 1;
        return { [ID]: [{ time: iso(Date.now() - 10 * MIN), normalCount: 9, abnormalCount: 1, uptimePct: 90 }] };
      },
      fetchStatusSegments: async () => ({ [ID]: segments }),
      fetchLatencySeries: async () => ({ [ID]: [] }),
      fetchChanges: async () => ({ [ID]: [] }),
      fetchRetention: async () => null,
    },
  };
}

function mount(data, initial) {
  const mountEl = document.createElement("div");
  document.body.appendChild(mountEl);
  const view = createReportsView({
    mountEl, reportsData: data, entityId: ID, entityName: "api-gateway", entityCheckType: "HTTP_STATUS", initial,
  });
  return { mountEl, view };
}

const POINTS = [{ time: iso(Date.now() - 5 * MIN), avg: 120, last: 118, max: 150, min: 90, status: 1, count: 10 }];

test("default Latency with no latency data falls back to Availability once", async () => {
  const { data, calls } = makeData({ latency: [] });
  const { view } = mount(data, { metric: "latency", autoMetric: true });
  await flush();
  assert.equal(view.getState().metric, "availability");
  assert.equal(calls.latency, 1, "latency was tried exactly once");
  assert.ok(calls.availability >= 1);
});

test("default Latency with data stays on Latency", async () => {
  const { data } = makeData({ latency: POINTS });
  const { view } = mount(data, { metric: "latency", autoMetric: true });
  await flush();
  assert.equal(view.getState().metric, "latency");
});

test("an explicit Latency (not auto) is never switched away, even when empty", async () => {
  const { data } = makeData({ latency: [] });
  const { view } = mount(data, { metric: "latency" });
  await flush();
  assert.equal(view.getState().metric, "latency");
});

test("after the fallback, choosing Latency yourself stays on Latency", async () => {
  const { data } = makeData({ latency: [] });
  const { mountEl, view } = mount(data, { metric: "latency", autoMetric: true });
  await flush();
  assert.equal(view.getState().metric, "availability");
  const tab = (m) => [...mountEl.querySelectorAll("[data-reports-metric]")].find((el) => el.getAttribute("data-reports-metric") === m);
  tab("latency").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  await flush();
  assert.equal(view.getState().metric, "latency");
});

test("autoMetric is ignored when the initial metric is not Latency", async () => {
  const { data } = makeData({ latency: [] });
  const { view } = mount(data, { metric: "availability", autoMetric: true });
  await flush();
  assert.equal(view.getState().metric, "availability");
});

const SEGMENTS = [
  { status: 0, startTime: iso(Date.now() - 3 * 60 * MIN), endTime: iso(Date.now() - 3 * 60 * MIN + 12 * MIN), message: "connect timeout after 5s", isOpen: false, sampleCount: 12, latencyAvgMs: 1204, latencyMinMs: 900, latencyMaxMs: 1500 },
  { status: 5, startTime: iso(Date.now() - 2 * 60 * MIN), endTime: iso(Date.now() - 2 * 60 * MIN + 30 * MIN), message: null, isOpen: false, sampleCount: 0 },
  { status: 1, startTime: iso(Date.now() - 60 * MIN), endTime: iso(Date.now() - 50 * MIN), message: "ignored: normal", isOpen: false, sampleCount: 5 },
];

test("Episodes rows expand inline: preview, full message, facts and a link to the filtered history", async () => {
  const { data } = makeData({ segments: SEGMENTS });
  const { mountEl } = mount(data, { metric: "availability" });
  await flush();
  const rows = [...mountEl.querySelectorAll("details[name=reports-episode]")];
  assert.equal(rows.length, 2, "abnormal and paused episodes only");
  const abnormal = rows.find((r) => /Abnormal/.test(r.textContent));
  assert.ok(abnormal);
  assert.equal(abnormal.open, false, "collapsed by default");
  assert.match(abnormal.querySelector("summary").textContent, /connect timeout after 5s/, "one-line preview in the row");
  assert.match(abnormal.querySelector("summary").textContent, /12m 0s|12m/);
  const body = abnormal.querySelector("summary + div").textContent.replace(/\s+/g, " ");
  assert.match(body, /connect timeout after 5s/);
  assert.match(body, /Samples 12/);
  assert.match(body, /Min 900 ms/);
  assert.match(body, /Average 1\.20 s/);
  assert.match(body, /Peak 1\.50 s/);
  const href = abnormal.querySelector("a").getAttribute("href");
  const q = new URLSearchParams(href.split("?")[1]);
  assert.equal(q.get("entity_id"), "7");
  assert.equal(q.get("view"), "history");
  assert.ok(Number(q.get("hours")) >= 3, "the window reaches back to the episode");
});

test("a paused episode shows no latency facts and no empty lines", async () => {
  const { data } = makeData({ segments: SEGMENTS });
  const { mountEl } = mount(data, { metric: "availability" });
  await flush();
  const paused = [...mountEl.querySelectorAll("details[name=reports-episode]")].find((r) => /Paused/.test(r.textContent));
  const body = paused.querySelector("summary + div").textContent;
  assert.doesNotMatch(body, /Min |Average |Peak |Samples /);
});

test("segment text is escaped", async () => {
  const evil = [{ ...SEGMENTS[0], message: "<img src=x onerror=alert(1)>" }];
  const { data } = makeData({ segments: evil });
  const { mountEl } = mount(data, { metric: "availability" });
  await flush();
  assert.equal(mountEl.querySelector("details[name=reports-episode] img"), null);
});
