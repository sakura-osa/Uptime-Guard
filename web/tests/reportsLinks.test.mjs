import { test } from "node:test";
import assert from "node:assert/strict";
import { notificationHistoryUrl } from "../src/js/reports/reportsLinks.js";
import { resolveAdminState } from "../src/js/admin/adminNavModel.js";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

test("the history link is resolved by the real admin state resolver to the filtered history view", () => {
  const url = notificationHistoryUrl({ entityId: 7 });
  assert.ok(url.startsWith("/admin.html?"));
  const state = resolveAdminState(url.split("?")[1]);
  assert.equal(state.section, "administration");
  assert.equal(state.tab, "notifications");
  assert.equal(state.view, "history");
  assert.deepEqual(state.params, { entity_id: "7" });
});

test("an episode start widens the look-back window to include it (+1 h of slack)", () => {
  const url = notificationHistoryUrl({ entityId: 7, sinceMs: NOW - 5 * 3600e3, nowMs: NOW });
  assert.deepEqual(resolveAdminState(url.split("?")[1]).params, { entity_id: "7", hours: "6" });
});

test("the window is at least 1 h and at most one year", () => {
  assert.equal(new URLSearchParams(notificationHistoryUrl({ entityId: 1, sinceMs: NOW + 10 * 3600e3, nowMs: NOW }).split("?")[1]).get("hours"), "1");
  assert.equal(new URLSearchParams(notificationHistoryUrl({ entityId: 1, sinceMs: NOW - 9999 * 86400e3, nowMs: NOW }).split("?")[1]).get("hours"), String(24 * 365));
});

test("a non-finite start omits the hours parameter", () => {
  for (const bad of [null, undefined, NaN]) {
    assert.equal(new URLSearchParams(notificationHistoryUrl({ entityId: 1, sinceMs: bad }).split("?")[1]).has("hours"), false);
  }
});
