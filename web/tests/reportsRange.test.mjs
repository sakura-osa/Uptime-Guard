import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOM_KEY,
  DEFAULT_RANGE_KEY,
  RANGE_KEYS,
  RANGE_PRESETS,
  allowedGranularities,
  fromLocalInputValue,
  parseRangeState,
  pickAutoGranularity,
  resolveWindow,
  retentionDaysFor,
  serializeRangeState,
  toLocalInputValue,
  validateCustomRange,
} from "../src/js/reports/reportsRange.js";

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const REAL = { statMinutelyDays: 14, statHourlyDays: 90, statDailyDays: 1095 };
const params = (o) => new URLSearchParams(o);

test("presets are 1 h, 6 h, 24 h, 7 d, 30 d, 90 d, 1 y and the default is 24 h", () => {
  assert.deepEqual(RANGE_PRESETS.map((p) => p.key), ["1h", "6h", "24h", "7d", "30d", "90d", "1y"]);
  assert.equal(DEFAULT_RANGE_KEY, "24h");
  assert.deepEqual(RANGE_KEYS.at(-1), CUSTOM_KEY);
  assert.equal(RANGE_PRESETS.find((p) => p.key === "24h").ms, DAY);
});

test("a preset window ends now and starts that far back", () => {
  const w = resolveWindow({ rangeKey: "6h", nowMs: NOW });
  assert.equal(w.endMs, NOW);
  assert.equal(w.startMs, NOW - 6 * HOUR);
  assert.equal(w.endTime, new Date(NOW).toISOString());
  assert.equal(w.error, null);
});

test("auto granularity for each preset with the real retention", () => {
  const auto = (key) => resolveWindow({ rangeKey: key, retention: REAL, nowMs: NOW }).granularity;
  assert.deepEqual(
    ["1h", "6h", "24h", "7d", "30d", "90d", "1y"].map(auto),
    ["minute", "minute", "hour", "hour", "hour", "day", "day"],
  );
});

test("without retention info the conservative minimums apply, so no window asks for data that may be gone", () => {
  assert.equal(retentionDaysFor("minute", null), 2);
  assert.equal(retentionDaysFor("hour", null), 60);
  assert.equal(retentionDaysFor("day", null), 365);
  assert.equal(resolveWindow({ rangeKey: "7d", nowMs: NOW }).granularity, "hour");
  assert.equal(resolveWindow({ rangeKey: "90d", nowMs: NOW }).granularity, "day", "hourly retention minimum is 60 d");
  assert.equal(resolveWindow({ rangeKey: "1y", nowMs: NOW }).granularity, "day");
});

test("allowed granularities: retained and between 2 and 2000 buckets", () => {
  const w = (hours) => ({ startMs: NOW - hours * HOUR, endMs: NOW, nowMs: NOW, retention: REAL });
  assert.deepEqual(allowedGranularities(w(24)), ["minute", "hour"]);
  assert.deepEqual(allowedGranularities(w(1)), ["minute"]);
  assert.deepEqual(allowedGranularities(w(24 * 90)), ["day", "month"]);
  assert.deepEqual(allowedGranularities(w(24 * 365)), ["day", "month"]);
  assert.deepEqual(allowedGranularities({ ...w(24), startMs: NOW, endMs: NOW }), []);
});

test("autoGranularity is what Auto would pick, whatever the manual choice", () => {
  const w = resolveWindow({ rangeKey: "24h", granularityMode: "minute", retention: REAL, nowMs: NOW });
  assert.equal(w.granularity, "minute");
  assert.equal(w.autoGranularity, "hour");
});

test("a manual choice is honoured while allowed, and falls back to auto when not", () => {
  const ok = resolveWindow({ rangeKey: "24h", granularityMode: "minute", retention: REAL, nowMs: NOW });
  assert.equal(ok.granularity, "minute");
  assert.equal(ok.mode, "minute");
  const bad = resolveWindow({ rangeKey: "24h", granularityMode: "year", retention: REAL, nowMs: NOW });
  assert.equal(bad.granularity, "hour");
  assert.equal(bad.mode, "auto");
  assert.equal(resolveWindow({ rangeKey: "24h", granularityMode: "nonsense", nowMs: NOW }).mode, "auto");
});

test("auto picks the finest readable granularity, else the coarsest allowed", () => {
  assert.equal(pickAutoGranularity(["minute", "hour"], 24 * HOUR), "hour");
  assert.equal(pickAutoGranularity(["minute", "hour"], 6 * HOUR), "minute");
  assert.equal(pickAutoGranularity(["minute"], 30 * HOUR), "minute", "only one allowed: take it even if dense");
  assert.equal(pickAutoGranularity([], DAY), "day");
});

test("custom range: valid, end clamped to now", () => {
  const w = resolveWindow({ rangeKey: CUSTOM_KEY, customStart: new Date(NOW - 3 * DAY).toISOString(), customEnd: new Date(NOW + DAY).toISOString(), retention: REAL, nowMs: NOW });
  assert.equal(w.rangeKey, CUSTOM_KEY);
  assert.equal(w.startMs, NOW - 3 * DAY);
  assert.equal(w.endMs, NOW);
  assert.equal(w.granularity, "hour");
  assert.equal(w.error, null);
});

test("custom range: invalid input falls back to the default preset and says why", () => {
  const bad = (start, end) => resolveWindow({ rangeKey: CUSTOM_KEY, customStart: start, customEnd: end, retention: REAL, nowMs: NOW });
  for (const [s, e] of [[null, null], ["x", "y"], [new Date(NOW - HOUR).toISOString(), new Date(NOW - 2 * HOUR).toISOString()], [new Date(NOW + HOUR).toISOString(), new Date(NOW + 2 * HOUR).toISOString()]]) {
    const w = bad(s, e);
    assert.equal(w.rangeKey, DEFAULT_RANGE_KEY);
    assert.equal(w.error.code, "invalid");
  }
  const tooOld = bad(new Date(NOW - 4000 * DAY).toISOString(), new Date(NOW - 3000 * DAY).toISOString());
  assert.deepEqual(tooOld.error, { code: "retention", days: 1095 });
  assert.equal(validateCustomRange(NOW - 30_000, NOW, NOW).code, "invalid", "under a minute is invalid");
  assert.equal(validateCustomRange(NOW - DAY, NOW, NOW, REAL), null);
});

test("URL state: defaults parse to defaults, garbage counts as absent", () => {
  assert.deepEqual(parseRangeState(params({})), { rangeKey: "24h", customStart: null, customEnd: null, granularityMode: "auto" });
  assert.deepEqual(parseRangeState(params({ range: "7d", granularity: "hour" })), { rangeKey: "7d", customStart: null, customEnd: null, granularityMode: "hour" });
  assert.equal(parseRangeState(params({ range: "forever", granularity: "week" })).rangeKey, "24h");
  assert.equal(parseRangeState(params({ range: "forever", granularity: "week" })).granularityMode, "auto");
  assert.equal(parseRangeState(params({ range: "custom" })).rangeKey, "24h", "custom without dates is absent");
  const c = parseRangeState(params({ range: "custom", start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" }));
  assert.deepEqual([c.rangeKey, c.customStart, c.customEnd], ["custom", "2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z"]);
  assert.equal(parseRangeState(null).rangeKey, "24h");
});

test("URL state: the default range and auto granularity are omitted; round trip", () => {
  assert.deepEqual(serializeRangeState({ rangeKey: "24h", granularityMode: "auto" }), {});
  assert.deepEqual(serializeRangeState({ rangeKey: "30d", granularityMode: "day" }), { range: "30d", granularity: "day" });
  const custom = { rangeKey: "custom", customStart: "2026-12-01T00:00:00.000Z", customEnd: "2026-12-02T00:00:00.000Z", granularityMode: "auto" };
  const out = serializeRangeState(custom);
  assert.deepEqual(parseRangeState(params(out)), custom);
});

test("datetime-local values round-trip in the browser's local time (to the minute)", () => {
  const ms = new Date(2026, 11, 5, 9, 30).getTime();
  const v = toLocalInputValue(ms);
  assert.match(v, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(fromLocalInputValue(v), ms);
  assert.ok(Number.isNaN(fromLocalInputValue("")));
  assert.equal(toLocalInputValue(NaN), "");
});
