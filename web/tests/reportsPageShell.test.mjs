/**
 * reports.html wired end to end in jsdom with a fake API: default metric and
 * range, range presets, granularity, custom range, URL mirroring and the
 * order of the view's sections. (The pieces are unit-tested on their own;
 * this pins how the page shell connects them.)
 */
import fs from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const html = fs.readFileSync(new URL("../src/reports.html", import.meta.url), "utf8");
const dom = new JSDOM(html, { pretendToBeVisual: true, url: "http://localhost/reports.html" });
const w = dom.window;
for (const k of ["window", "document", "Element", "HTMLElement", "navigator", "location", "history", "localStorage", "sessionStorage", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent", "Node", "MutationObserver", "getComputedStyle"]) {
  try { globalThis[k] = w[k]; } catch { Object.defineProperty(globalThis, k, { value: w[k], configurable: true }); }
}
globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
w.Element.prototype.scrollIntoView = () => {};
w.localStorage.setItem("UG_API_Auth_Token", "test-token");

const bodyHtml = document.body.innerHTML;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

const api = { log: [], entity: null, latency: true, segments: [] };
const baseEntity = { id: 7, name: "api-gateway", url: "https://x", check_type: "HTTP_STATUS", interval: 60, group_id: null, tags: "", enabled: true, check_effective: true, notify_effective: true };

globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  api.log.push(u.pathname + u.search);
  const p = u.pathname;
  const now = Date.now();
  let body = {};
  if (p === "/api/v1/entities") body = [api.entity];
  else if (p === "/api/v1/groups") body = [];
  else if (p.startsWith("/api/v1/stats/latency/history")) {
    body = { 7: api.latency ? [{ bucket_start: iso(now - 10 * MIN), latency_avg_ms: 120, latency_last_ms: 118, latency_max_ms: 150, latency_min_ms: 90, count: 10, status: 1 }] : [] };
  } else if (p.startsWith("/api/v1/stats/availability")) body = { 7: [{ bucket_start: iso(now - 10 * MIN), count: 10, normal_count: 10, abnormal_count: 0, uptime_pct: 100 }] };
  else if (p.startsWith("/api/v1/stats/status-segments")) body = { 7: api.segments };
  else if (p === "/api/v1/stats/retention") body = { stat_minutely_days: 14, stat_hourly_days: 90, stat_daily_days: 1095 };
  return { ok: true, status: 200, statusText: "OK", headers: { get: () => "application/json" }, json: async () => body, text: async () => JSON.stringify(body) };
};

const { startReportsPage } = await import("../src/js/reports/reportsPageShell.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return;
    await sleep(15);
  }
  assert.fail(`timed out waiting for: ${what}`);
}

async function boot({ search = "?entity_ids=7", entity = {}, latency = true, segments = [] } = {}) {
  dom.reconfigure({ url: `http://localhost/reports.html${search}` });
  document.body.innerHTML = bodyHtml;
  api.log.length = 0;
  api.entity = { ...baseEntity, ...entity };
  api.latency = latency;
  api.segments = segments;
  await startReportsPage({ configPromise: Promise.resolve({ api_base_url: "" }) });
  const panel = document.getElementById("reports-panel-mount");
  await waitFor(() => panel.querySelector("[data-reports-metric]") && !panel.querySelector(".reports-view-chart .loading"), "view rendered");
  await sleep(80);
  return panel;
}
const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
const activeMetric = (panel) => panel.querySelector("[data-reports-metric].tab-active")?.getAttribute("data-reports-metric");
const activeRange = (panel) => panel.querySelector("[data-reports-range].btn-active")?.getAttribute("data-reports-range");
const selectValue = (panel) => panel.querySelector("[data-reports-granularity-select]").value;
const lastRequest = (prefix) => {
  const hits = api.log.filter((u) => u.startsWith(prefix));
  return hits.length ? new URL("http://x" + hits.at(-1)) : null;
};
const param = (url, ...names) => names.map((n) => url.searchParams.get(n)).find((v) => v != null);
const windowOf = (url) => ({
  start: Date.parse(param(url, "start_time", "start")),
  end: Date.parse(param(url, "end_time", "end")),
  granularity: url.searchParams.get("granularity"),
});

test("default: Latency over the last 24 h with automatic granularity, URL stays short except the metric", async () => {
  const panel = await boot();
  assert.equal(activeMetric(panel), "latency");
  assert.equal(activeRange(panel), "24h");
  assert.equal(selectValue(panel), "auto");
  assert.match(window.location.search, /metric=latency/);
  assert.doesNotMatch(window.location.search, /range=|granularity=|start=|end=/);
  const win = windowOf(lastRequest("/api/v1/stats/latency/history"));
  assert.ok(Math.abs(win.end - win.start - 24 * HOUR) < 2 * MIN, "a 24 h window");
  assert.equal(win.granularity, "hour");
  assert.match(panel.querySelector(".reports-view-context").textContent, /Last 24-hour range/);
});

test("an explicit metric in the URL wins; a target without latency data falls back to Availability; CHANGE_DETECTION opens on Changes", async () => {
  assert.equal(activeMetric(await boot({ search: "?entity_ids=7&metric=availability" })), "availability");
  const empty = await boot({ latency: false });
  await waitFor(() => activeMetric(empty) === "availability", "fallback to availability");
  assert.equal(activeMetric(await boot({ entity: { check_type: "CHANGE_DETECTION" } })), "changes");
});

test("?range= and ?granularity= in the URL are applied to the first view", async () => {
  const panel = await boot({ search: "?entity_ids=7&range=7d&granularity=day" });
  assert.equal(activeRange(panel), "7d");
  assert.equal(selectValue(panel), "day");
  const win = windowOf(lastRequest("/api/v1/stats/latency/history"));
  assert.equal(win.granularity, "day");
  assert.ok(Math.abs(win.end - win.start - 7 * 24 * HOUR) < 2 * MIN);
});

test("legacy ?granularity= alone keeps the 24 h default range and honours an allowed bucket size", async () => {
  const panel = await boot({ search: "?entity_ids=7&granularity=minute" });
  assert.equal(activeRange(panel), "24h");
  assert.equal(selectValue(panel), "minute");
  assert.equal(windowOf(lastRequest("/api/v1/stats/latency/history")).granularity, "minute");
});

test("choosing a preset refetches that window, picks the bucket size and mirrors range into the URL", async () => {
  const panel = await boot();
  api.log.length = 0;
  click(panel.querySelector('[data-reports-range="6h"]'));
  await waitFor(() => lastRequest("/api/v1/stats/latency/history"), "refetch");
  await sleep(60);
  const win = windowOf(lastRequest("/api/v1/stats/latency/history"));
  assert.ok(Math.abs(win.end - win.start - 6 * HOUR) < 2 * MIN);
  assert.equal(win.granularity, "minute");
  assert.equal(activeRange(panel), "6h");
  assert.match(window.location.search, /range=6h/);
  click(panel.querySelector('[data-reports-range="24h"]'));
  await sleep(80);
  assert.doesNotMatch(window.location.search, /range=/, "back to the default: omitted");
});

test("the granularity menu offers Auto plus the allowed sizes, and a manual choice is applied and mirrored", async () => {
  const panel = await boot();
  const options = [...panel.querySelectorAll("[data-reports-granularity-select] option")].map((o) => o.textContent);
  assert.match(options[0], /^Auto · Hour$/);
  assert.deepEqual(options.slice(1), ["Minute", "Hour"]);
  api.log.length = 0;
  const select = panel.querySelector("[data-reports-granularity-select]");
  select.value = "minute";
  select.dispatchEvent(new w.Event("change", { bubbles: true }));
  await waitFor(() => lastRequest("/api/v1/stats/latency/history"), "refetch");
  assert.equal(windowOf(lastRequest("/api/v1/stats/latency/history")).granularity, "minute");
  assert.match(window.location.search, /granularity=minute/);
});

test("a manual granularity that stops being allowed falls back to auto when the range changes", async () => {
  const panel = await boot({ search: "?entity_ids=7&granularity=minute" });
  click(panel.querySelector('[data-reports-range="1y"]'));
  await sleep(120);
  assert.equal(selectValue(panel), "auto");
});

test("Custom: seeds the window on screen, shows start/end, and rejects an invalid range with a message", async () => {
  const panel = await boot();
  click(panel.querySelector('[data-reports-range="custom"]'));
  await sleep(80);
  assert.equal(activeRange(panel), "custom");
  const start = panel.querySelector('[data-reports-custom="start"]');
  const end = panel.querySelector('[data-reports-custom="end"]');
  assert.ok(start.value && end.value, "seeded with the current window");
  assert.match(window.location.search, /range=custom/);
  assert.match(window.location.search, /start=/);

  end.value = start.value; // empty interval
  end.dispatchEvent(new w.Event("change", { bubbles: true }));
  await sleep(80);
  assert.match(panel.querySelector(".reports-view-custom-range").textContent, /Enter a valid range\./);
});

test("the Changes metric follows the chosen range too, and a range change drops any zoom", async () => {
  const panel = await boot({ entity: { check_type: "CHANGE_DETECTION" } });
  assert.equal(activeMetric(panel), "changes");
  let win = windowOf(lastRequest("/api/v1/stats/changes"));
  assert.ok(Math.abs(win.end - win.start - 24 * HOUR) < 2 * MIN, "default 24 h");
  api.log.length = 0;
  click(panel.querySelector('[data-reports-range="7d"]'));
  await waitFor(() => lastRequest("/api/v1/stats/changes"), "changes refetch");
  win = windowOf(lastRequest("/api/v1/stats/changes"));
  assert.ok(Math.abs(win.end - win.start - 7 * 24 * HOUR) < 2 * MIN, "7 d window");
  assert.equal(panel.querySelector("[data-change-zoom-out]"), null, "no zoom state after a range change");
});

test("section order: header, toolbar, context, summary, chart, details", async () => {
  const seg = [{ id: 1, status: 0, start_time: iso(Date.now() - 3 * HOUR), end_time: iso(Date.now() - 3 * HOUR + 10 * MIN), message: "timeout", is_open: false, sample_count: 10 }];
  const panel = await boot({ search: "?entity_ids=7&metric=availability", segments: seg });
  await waitFor(() => panel.querySelector("[data-reports-details] details"), "episodes list");
  const order = [...panel.children].map((c) => c.classList.contains("reports-view-header") ? "header"
    : c.classList.contains("reports-view-toolbar") ? "toolbar"
      : c.classList.contains("reports-view-context") ? "context"
        : c.hasAttribute("data-reports-summary") ? "summary"
          : c.classList.contains("reports-view-chart") ? "chart"
            : c.hasAttribute("data-reports-details") ? "details" : c.className);
  assert.deepEqual(order, ["header", "toolbar", "context", "summary", "chart", "details"]);
  assert.ok(panel.lastElementChild.querySelector("details.reports-view-details"), "the episodes list is the last section");
});

test("the Availability summary also shows mean outage and last outage", async () => {
  const seg = [
    { id: 1, status: 0, start_time: iso(Date.now() - 5 * HOUR), end_time: iso(Date.now() - 5 * HOUR + 10 * MIN), message: null, is_open: false, sample_count: 10 },
    { id: 2, status: 0, start_time: iso(Date.now() - 3 * HOUR), end_time: iso(Date.now() - 3 * HOUR + 20 * MIN), message: null, is_open: false, sample_count: 20 },
  ];
  const panel = await boot({ search: "?entity_ids=7&metric=availability", segments: seg });
  const text = panel.querySelector("[data-reports-summary]").textContent.replace(/\s+/g, " ");
  assert.match(text, /Mean outage 15m 0s/);
  assert.match(text, /Last outage 2h 4\dm ago/);
});

test("legend toggles are remembered per chart across targets, tabs and page loads", async () => {
  w.localStorage.removeItem("UG_Reports_LegendAvailability");
  w.localStorage.removeItem("UG_Reports_LegendLatency");
  const seg = [{ id: 1, status: 0, start_time: iso(Date.now() - 3 * HOUR), end_time: iso(Date.now() - 3 * HOUR + 10 * MIN), message: "x", is_open: false, sample_count: 10 }];
  let panel = await boot({ search: "?entity_ids=7&metric=availability", segments: seg });
  const toggle = (key) => panel.querySelector(`[data-legend-toggle="${key}"]`);
  assert.equal(toggle("status-0").getAttribute("aria-pressed"), "true");
  click(toggle("status-0")); // abnormal off
  assert.equal(w.localStorage.getItem("UG_Reports_LegendAvailability"), "011");
  assert.equal(w.localStorage.getItem("UG_Reports_LegendLatency"), null, "the other chart is untouched");

  // Another tab: the latency chart has its own, still default, mask.
  click(panel.querySelector('[data-reports-metric="latency"]'));
  await waitFor(() => panel.querySelector('[data-legend-toggle="series-avg"]'), "latency legend");
  assert.equal(toggle("status-0").getAttribute("aria-pressed"), "true");
  click(toggle("series-min"));
  click(toggle("status-2"));
  assert.equal(w.localStorage.getItem("UG_Reports_LegendLatency"), "101101");

  // A fresh page load starts the way it was left.
  panel = await boot({ search: "?entity_ids=7&metric=availability", segments: seg });
  assert.equal(toggle("status-0").getAttribute("aria-pressed"), "false");
  assert.equal(toggle("status-2").getAttribute("aria-pressed"), "true");
  click(panel.querySelector('[data-reports-metric="latency"]'));
  await waitFor(() => panel.querySelector('[data-legend-toggle="series-avg"]'), "latency legend again");
  assert.deepEqual(
    ["series-avg", "series-min", "series-peak", "status-0", "status-2", "status-5"].map((k) => toggle(k).getAttribute("aria-pressed")),
    ["true", "false", "true", "true", "false", "true"],
  );
});

test("the dashboard modal's view (no host callbacks) also offers the presets", async () => {
  const { createReportsView } = await import("../src/js/reports/reportsView.js");
  const mountEl = document.createElement("div");
  document.body.appendChild(mountEl);
  const data = { fetchAvailability: async () => ({}), fetchStatusSegments: async () => ({}), fetchLatencyHistory: async () => ({}), fetchLatencySeries: async () => ({}), fetchChanges: async () => ({}), fetchRetention: async () => null };
  const view = createReportsView({ mountEl, reportsData: data, entityId: 7, entityName: "x", entityCheckType: "HTTP_STATUS", compact: true });
  await sleep(60);
  assert.equal(mountEl.querySelectorAll("[data-reports-range]").length, 8);
  assert.equal(mountEl.querySelector("[data-reports-range].btn-active").getAttribute("data-reports-range"), "24h");
  click(mountEl.querySelector('[data-reports-range="7d"]'));
  await sleep(60);
  assert.equal(view.getState().rangeKey, "7d");
});
