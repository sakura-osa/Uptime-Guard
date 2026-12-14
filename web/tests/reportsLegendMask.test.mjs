import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LEGEND_LAYOUTS,
  decodeLegendMask,
  defaultLegendMask,
  encodeLegendMask,
  withLegendKey,
} from "../src/js/reports/reportsLegendMask.js";

test("layouts: latency is avg, min, peak, abnormal, maintenance, paused; availability is the three statuses", () => {
  assert.deepEqual([...LEGEND_LAYOUTS.latency], ["series-avg", "series-min", "series-peak", "status-0", "status-2", "status-5"]);
  assert.deepEqual([...LEGEND_LAYOUTS.availability], ["status-0", "status-2", "status-5"]);
});

test("default masks show everything", () => {
  assert.equal(defaultLegendMask("latency"), "111111");
  assert.equal(defaultLegendMask("availability"), "111");
  assert.equal(defaultLegendMask("nope"), "");
});

test("decoding reads one character per key: the example latency mask 111101", () => {
  assert.deepEqual(decodeLegendMask("latency", "111101"), {
    "series-avg": true, "series-min": true, "series-peak": true,
    "status-0": true, "status-2": false, "status-5": true,
  });
  assert.deepEqual(decodeLegendMask("availability", "101"), { "status-0": true, "status-2": false, "status-5": true });
});

test("encode and decode round-trip for every combination", () => {
  for (const kind of ["latency", "availability"]) {
    const n = LEGEND_LAYOUTS[kind].length;
    for (let m = 0; m < 2 ** n; m += 1) {
      const mask = m.toString(2).padStart(n, "0");
      assert.equal(encodeLegendMask(kind, decodeLegendMask(kind, mask)), mask);
    }
  }
});

test("a short mask leaves the newer keys at their default; extra or garbled characters are ignored", () => {
  const short = decodeLegendMask("latency", "0");
  assert.equal(short["series-avg"], false);
  assert.equal(short["series-min"], true);
  assert.equal(decodeLegendMask("latency", "0", () => false)["status-5"], false, "the default for uncovered keys is the caller's");
  assert.deepEqual(decodeLegendMask("availability", "1x0zzzz"), { "status-0": true, "status-2": true, "status-5": false });
  for (const bad of [null, undefined, 42, "", {}]) {
    assert.deepEqual(decodeLegendMask("availability", bad), { "status-0": true, "status-2": true, "status-5": true });
  }
});

test("unknown chart kinds decode to nothing and encode to an empty mask", () => {
  assert.deepEqual(decodeLegendMask("changes", "1"), {});
  assert.equal(encodeLegendMask("changes", {}), "");
});

test("withLegendKey flips one key and keeps the rest; unknown keys change nothing", () => {
  assert.equal(withLegendKey("latency", "111111", "status-2", false), "111101");
  assert.equal(withLegendKey("latency", "111101", "status-2", true), "111111");
  assert.equal(withLegendKey("latency", null, "series-avg", false), "011111");
  assert.equal(withLegendKey("availability", "111", "series-avg", false), "111");
  assert.equal(withLegendKey("availability", "1", "status-5", false), "110", "a short stored mask is widened");
});
