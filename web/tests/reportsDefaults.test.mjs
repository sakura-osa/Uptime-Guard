import { test } from "node:test";
import assert from "node:assert/strict";
import { isLatencySeriesEmpty, resolveInitialMetric } from "../src/js/reports/reportsDefaults.js";

test("an explicit valid metric in the URL always wins and is not auto", () => {
  for (const m of ["availability", "latency", "changes"]) {
    assert.deepEqual(resolveInitialMetric({ urlMetric: m, checkType: "HTTP_STATUS" }), { metric: m, auto: false });
  }
  assert.deepEqual(resolveInitialMetric({ urlMetric: "availability", checkType: "CHANGE_DETECTION" }), { metric: "availability", auto: false });
});

test("no usable URL metric: CHANGE_DETECTION opens on Changes, everything else on Latency (auto)", () => {
  assert.deepEqual(resolveInitialMetric({ checkType: "CHANGE_DETECTION" }), { metric: "changes", auto: false });
  assert.deepEqual(resolveInitialMetric({ checkType: "HTTP_STATUS" }), { metric: "latency", auto: true });
  assert.deepEqual(resolveInitialMetric({}), { metric: "latency", auto: true });
  assert.deepEqual(resolveInitialMetric(), { metric: "latency", auto: true });
});

test("an invalid URL metric counts as absent", () => {
  for (const bad of ["", "nonsense", null, undefined, 3, "LATENCY"]) {
    assert.deepEqual(resolveInitialMetric({ urlMetric: bad, checkType: "TCP_PORT" }), { metric: "latency", auto: true });
  }
});

test("latency series emptiness: no points, or no finite avg/last", () => {
  assert.equal(isLatencySeriesEmpty(undefined), true);
  assert.equal(isLatencySeriesEmpty([]), true);
  assert.equal(isLatencySeriesEmpty([null, { avg: null, last: null }, { avg: NaN }]), true);
  assert.equal(isLatencySeriesEmpty([{ avg: 120, last: null }]), false);
  assert.equal(isLatencySeriesEmpty([{ avg: null, last: 0 }]), false, "0 ms is data, not emptiness");
});
