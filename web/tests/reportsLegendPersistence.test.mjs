import { test } from "node:test";
import assert from "node:assert/strict";
import { createPersistence } from "../src/js/state/persistence.js";
import { REPORTS_LEGEND_STORAGE_KEYS } from "../src/js/config/constants.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map),
  };
}

test("one storage key per chart kind", () => {
  assert.deepEqual({ ...REPORTS_LEGEND_STORAGE_KEYS }, { latency: "UG_Reports_LegendLatency", availability: "UG_Reports_LegendAvailability" });
});

test("a mask round-trips per kind, independently", () => {
  const storage = memoryStorage();
  const p = createPersistence({ storage });
  assert.equal(p.loadReportsLegendMask("latency"), null, "nothing stored yet");
  p.saveReportsLegendMask("latency", "111101");
  p.saveReportsLegendMask("availability", "101");
  assert.equal(p.loadReportsLegendMask("latency"), "111101");
  assert.equal(p.loadReportsLegendMask("availability"), "101");
  assert.deepEqual(storage.dump(), { UG_Reports_LegendLatency: "111101", UG_Reports_LegendAvailability: "101" });
});

test("invalid masks are never written, and stale or hand-edited values read as not stored", () => {
  const storage = memoryStorage({ UG_Reports_LegendLatency: "abc", UG_Reports_LegendAvailability: "10101010101010101" });
  const p = createPersistence({ storage });
  assert.equal(p.loadReportsLegendMask("latency"), null);
  assert.equal(p.loadReportsLegendMask("availability"), null, "longer than 16 characters");
  for (const bad of ["", "12", "1 0", "abc", null, undefined, 101]) p.saveReportsLegendMask("latency", bad);
  assert.equal(storage.dump().UG_Reports_LegendLatency, "abc", "nothing was overwritten");
  p.saveReportsLegendMask("unknown-kind", "111");
  assert.equal(Object.keys(storage.dump()).length, 2);
  assert.equal(p.loadReportsLegendMask("unknown-kind"), null);
});

test("works without usable storage", () => {
  const p = createPersistence({ storage: { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } } });
  assert.equal(p.loadReportsLegendMask("latency"), null);
  assert.doesNotThrow(() => p.saveReportsLegendMask("latency", "111111"));
});
