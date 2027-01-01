import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SETTINGS_GROUP_CARDS } from "../src/js/admin/adminNavModel.js";

class MemoryStorage {
  #values = new Map();
  getItem(key) { return this.#values.has(key) ? this.#values.get(key) : null; }
  setItem(key, value) { this.#values.set(String(key), String(value)); }
  removeItem(key) { this.#values.delete(key); }
  clear() { this.#values.clear(); }
}

globalThis.localStorage = new MemoryStorage();
globalThis.sessionStorage = new MemoryStorage();
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = () => 1;
globalThis.clearTimeout = () => {};

const source = (await readFile(new URL("../src/js/utils/footer.js", import.meta.url), "utf8"))
  .replace('import { t } from "../i18n.js";', 'const t = (key, options = {}) => String(key).replace(/\{\{(\w+)\}\}/g, (_, name) => options[name] ?? `{{${name}}}`);');
const updates = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test.after(() => {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
});

test("defaults to a visible six-hour polling interval", () => {
  const { intervalUnit, intervalValue, intervalHours } = updates.getUpdatePreferences();
  assert.deepEqual({ intervalUnit, intervalValue, intervalHours },
    { intervalUnit: "hours", intervalValue: 6, intervalHours: 6 });
});

test("supports hour and day intervals with safe bounds", () => {
  let prefs = updates.saveUpdatePreferences({ intervalUnit: "days", intervalValue: 4 });
  assert.equal(prefs.intervalHours, 96);
  assert.equal(prefs.intervalUnit, "days");
  prefs = updates.saveUpdatePreferences({ intervalUnit: "days", intervalValue: 90 });
  assert.equal(prefs.intervalValue, 30);
  prefs = updates.saveUpdatePreferences({ intervalUnit: "hours", intervalValue: 500 });
  assert.equal(prefs.intervalValue, 168);
});

test("System-only mode is preserved and keeps the interval fields for later use", () => {
  globalThis.localStorage.setItem("UG_UpdatePreferences", JSON.stringify({ mode: "system", intervalUnit: "hours", intervalValue: 6 }));
  const prefs = updates.getUpdatePreferences();
  assert.equal(prefs.mode, "system");
  assert.equal(prefs.intervalHours, 6);
  assert.equal(prefs.intervalUnit, "hours");
  assert.equal(prefs.intervalValue, 6);
});

test("unknown preference modes fall back to the interval policy", () => {
  globalThis.localStorage.setItem("UG_UpdatePreferences", JSON.stringify({ mode: "legacy-only", intervalUnit: "hours", intervalValue: 6 }));
  const prefs = updates.getUpdatePreferences();
  assert.equal(prefs.mode, "interval");
  assert.equal(prefs.intervalHours, 6);
});

test("interval mode suppresses remote requests until the configured interval is due", async () => {
  updates.saveUpdatePreferences({ intervalUnit: "hours", intervalValue: 6 });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ tag_name: "v9.9.9" }) };
  };
  await updates.checkLatestRelease({ source: "page", force: true });
  await updates.checkLatestRelease({ source: "page" });
  assert.equal(calls, 1);
});

test("manual checks bypass the schedule and expose request failures", async () => {
  updates.saveUpdatePreferences({ intervalUnit: "hours", intervalValue: 6 });
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const previousRelease = updates.getLatestReleaseSync();
  const failedResult = await updates.checkLatestRelease({ source: "manual", force: true });
  assert.equal(failedResult?.tag, previousRelease?.tag, "failed checks retain the last successful release cache");
  assert.match(updates.getLastUpdateCheckError(), /GitHub returned HTTP 503/);
  const meta = updates.getUpdateCheckMeta();
  assert.ok(meta.lastAttemptAt > 0);
  assert.match(meta.lastError, /HTTP 503/);
  assert.equal(meta.frequency.intervalUnit, "hours");
  assert.equal(meta.frequency.intervalValue, 6);
  assert.equal(meta.frequency.mode, "interval");
});

test("version comparison only reports a strictly newer release", () => {
  assert.equal(updates.isNewerVersion("1.2.3", "1.2.4"), true);
  assert.equal(updates.isNewerVersion("1.2.3", "1.2.3"), false);
  assert.equal(updates.isNewerVersion("1.2.3", "1.2.2"), false);
});

test("Updates card is reachable from Settings → General", () => {
  assert.ok(SETTINGS_GROUP_CARDS.general.includes("update"));
});

test("toast dismissal is stored per release and a newer tag can notify again", async () => {
  updates.saveUpdatePreferences({ toastEnabled: true });
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ tag_name: "v10.0.0", html_url: "https://github.com/sakura-osa/Uptime-Guard/releases/tag/v10.0.0" }),
  });
  await updates.checkLatestRelease({ force: true, source: "manual" });

  let activeToast = null;
  const versionNode = { textContent: "", innerHTML: "" };
  const fakeDocument = {
    body: { append(node) { activeToast = node; } },
    getElementById(id) {
      if (id === "version") return versionNode;
      return id === "ug-update-toast" ? activeToast : null;
    },
    createElement() {
      return {
        dataset: {},
        listeners: {},
        setAttribute() {},
        addEventListener(type, callback) { this.listeners[type] = callback; },
        querySelector() { return { classList: { toggle() {} } }; },
        remove() { activeToast = null; },
      };
    },
  };
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.document = fakeDocument;
  globalThis.window = { addEventListener() {} };

  try {
    updates.applyFooterVersion({ version: "1.0.0" }, fakeDocument);
    assert.equal(activeToast?.dataset.releaseTag, "10.0.0");
    activeToast.listeners.click({ target: { closest(selector) {
      return selector === "[data-update-action]" ? { dataset: { updateAction: "skip" } } : null;
    } } });
    const dismissed = JSON.parse(localStorage.getItem("UG_UpdateToastDismissed"));
    assert.equal(dismissed.tag, "10.0.0");
    assert.ok(dismissed.dismissedAt > 0);
    assert.equal(activeToast, null);

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ tag_name: "v10.0.1", html_url: "https://github.com/sakura-osa/Uptime-Guard/releases/tag/v10.0.1" }),
    });
    await updates.checkLatestRelease({ force: true, source: "manual" });
    updates.applyFooterVersion({ version: "1.0.0" }, fakeDocument);
    assert.equal(activeToast?.dataset.releaseTag, "10.0.1");
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});
