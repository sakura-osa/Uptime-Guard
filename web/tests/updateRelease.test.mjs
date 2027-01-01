import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SETTINGS_GROUP_CARDS } from "../src/js/admin/adminNavModel.js";
import {
  UPDATE_TOAST_DISMISSED_KEY,
  UPDATE_REMIND_AFTER_KEY,
  UPDATE_TOAST_SHOWN_KEY,
  UPDATE_LATEST_CACHE_KEY,
} from "../src/js/config/constants.js";
import { isNewerVersion } from "../src/js/utils/footer.js";

test("version comparison only reports a strictly newer release", () => {
  assert.equal(isNewerVersion("1.2.3", "1.2.4"), true);
  assert.equal(isNewerVersion("1.2.3", "1.2.3"), false);
  assert.equal(isNewerVersion("1.2.3", "1.2.2"), false);
  assert.equal(isNewerVersion("0.0.6", "0.0.7"), true);
  assert.equal(isNewerVersion("v1.0.0", "1.0.1"), true);
  assert.equal(isNewerVersion("1.0.0-dev", "1.0.0"), false);
});

test("Updates card is reachable from Settings → General", () => {
  assert.ok(SETTINGS_GROUP_CARDS.general.includes("update"));
});

test("toast mute keys live in constants.js (browser-local only)", () => {
  assert.equal(UPDATE_TOAST_DISMISSED_KEY, "UG_UpdateToastDismissed");
  assert.equal(UPDATE_REMIND_AFTER_KEY, "UG_UpdateRemindAfter");
  assert.equal(UPDATE_TOAST_SHOWN_KEY, "UG_UpdateToastShownWindow");
  assert.equal(UPDATE_LATEST_CACHE_KEY, "UG_LatestRelease");
});

test("Settings Updates form binds policy fields to ui.update_check.*", async () => {
  const html = await readFile(new URL("../src/admin.html", import.meta.url), "utf8");
  assert.match(html, /name="ui\.update_check\.mode"/);
  assert.match(html, /name="ui\.update_check\.interval_value"/);
  assert.match(html, /name="ui\.update_check\.interval_unit"/);
  assert.match(html, /name="ui\.update_check\.clock_time"/);
  assert.match(html, /name="ui\.update_check\.clock_period"/);
  assert.match(html, /name="ui\.update_check\.toast_enabled"/);
  assert.match(html, /id="ops-card-update"/);
  assert.match(html, /id="update-interval-row"/);
  assert.match(html, /id="update-clock-row"/);
});

test("footer no longer calls GitHub releases API directly", async () => {
  const source = await readFile(new URL("../src/js/utils/footer.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /api\.github\.com/);
  assert.match(source, /\/api\/v1\/updates\/status/);
  assert.match(source, /\/api\/v1\/updates\/check/);
});

test("endpoints expose updates status and check helpers", async () => {
  const source = await readFile(new URL("../src/js/api/endpoints.js", import.meta.url), "utf8");
  assert.match(source, /getUpdatesStatus/);
  assert.match(source, /checkUpdates/);
  assert.match(source, /\/api\/v1\/updates\/status/);
  assert.match(source, /\/api\/v1\/updates\/check/);
});
