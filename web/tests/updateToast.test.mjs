import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  UPDATE_REMIND_AFTER_KEY,
  UPDATE_TOAST_SHOWN_KEY,
} from "../src/js/config/constants.js";
import { setApiAuthToken } from "../src/js/api/apiAuth.js";
import {
  applyFooterVersion,
  applyUpdateStatusSnapshot,
  checkLatestRelease,
  getSkippedUpdateVersion,
  setUpdateApiBase,
} from "../src/js/utils/footer.js";

const dom = new JSDOM("<!doctype html><body><span id='version'></span></body>", {
  url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
setApiAuthToken("test-token");
setUpdateApiBase("http://api.test");

let apiStatus;
globalThis.fetch = async () => new Response(JSON.stringify(apiStatus), {
  status: 200,
  headers: { "content-type": "application/json" },
});

const makeStatus = (fetchedAt) => ({
  current_version: "1.0.0",
  policy: { mode: "cron", cron: "0 2 * * *", toast_enabled: true },
  state: {
    last_attempt_at: fetchedAt,
    last_error: "",
    latest: {
      tag: "v2.0.0",
      name: "v2.0.0",
      html_url: "https://github.com/example/releases/tag/v2.0.0",
      fetched_at: fetchedAt,
    },
  },
  update_available: true,
  next_due_at: null,
});

async function showUpdate(fetchedAt = Date.now()) {
  apiStatus = makeStatus(fetchedAt);
  applyUpdateStatusSnapshot(apiStatus);
  applyFooterVersion({ version: "1.0.0" }, document);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test("toast closes and stays suppressed for the same fetched release until it is refreshed", async () => {
  localStorage.clear();
  await showUpdate(1000);
  const toast = document.getElementById("ug-update-toast");
  assert.ok(toast);
  assert.match(toast.querySelector(".alert").className, /\balert-info\b/);
  assert.match(toast.querySelector(".alert").className, /\btext-body\b/);
  const skip = toast.querySelector('[data-update-action="skip"]');
  const remind = toast.querySelector('[data-update-action="remind-menu"]');
  assert.ok(skip.classList.contains("text-info-content"));
  assert.ok(skip.classList.contains("hover:bg-info-content"));
  assert.ok(skip.classList.contains("hover:text-info"));
  assert.ok(remind.classList.contains("hover:bg-info-content"));
  assert.ok(remind.classList.contains("hover:text-info"));
  assert.ok(toast.querySelector('[data-update-action="close"]').classList.contains("text-info-content"));

  const close = toast.querySelector('[data-update-action="close"]');
  assert.ok(close);
  assert.ok(close.getAttribute("aria-label"));
  close.click();
  assert.equal(document.getElementById("ug-update-toast"), null);

  await showUpdate(1000);
  assert.equal(document.getElementById("ug-update-toast"), null, "same fetched release stays dismissed after reload");
  await showUpdate(2000);
  assert.ok(document.getElementById("ug-update-toast"), "a refreshed release check may show it again");
  assert.equal(localStorage.getItem(UPDATE_TOAST_SHOWN_KEY), "v2.0.0:2000");
});

test("skipping a release records its version and emits a status refresh event", async () => {
  localStorage.clear();
  document.getElementById("ug-update-toast")?.remove();
  await showUpdate(3000);
  let dismissedEventSeen = false;
  const onDismissed = () => {
    dismissedEventSeen = true;
  };
  window.addEventListener("ug:update-toast-dismissed", onDismissed);

  document.querySelector('[data-update-action="skip"]').click();

  window.removeEventListener("ug:update-toast-dismissed", onDismissed);
  assert.equal(getSkippedUpdateVersion(), "v2.0.0");
  assert.equal(dismissedEventSeen, true);

  apiStatus = makeStatus(4000);
  await checkLatestRelease({ force: true, source: "manual" });
  assert.equal(document.getElementById("ug-update-toast"), null, "manual checks continue respecting skipped versions");
});

test("manual update checks show the toast when a release is detected", async () => {
  localStorage.clear();
  document.getElementById("ug-update-toast")?.remove();
  apiStatus = makeStatus(4000);
  apiStatus.state.latest.tag = "v1.0.0";
  apiStatus.state.latest.name = "v1.0.0";
  apiStatus.update_available = false;
  applyUpdateStatusSnapshot(apiStatus);
  applyFooterVersion({ version: "1.0.0" }, document);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(document.getElementById("ug-update-toast"), null);

  apiStatus = makeStatus(5000);
  await checkLatestRelease({ force: true, source: "manual" });
  assert.ok(document.getElementById("ug-update-toast"));
  assert.equal(localStorage.getItem(UPDATE_TOAST_SHOWN_KEY), "v2.0.0:5000");

  document.querySelector('[data-update-action="close"]').click();
  apiStatus = makeStatus(6000);
  applyUpdateStatusSnapshot(apiStatus, { notify: true });
  assert.ok(document.getElementById("ug-update-toast"), "service-backed manual checks notify too");
});

test("manual update checks ignore an active remind-later window without clearing it", async () => {
  localStorage.clear();
  document.getElementById("ug-update-toast")?.remove();
  await showUpdate(7000);

  const until = Date.now() + 6 * 60 * 60 * 1000;
  localStorage.setItem(
    UPDATE_REMIND_AFTER_KEY,
    JSON.stringify({ tag: "v2.0.0", hours: 6, until }),
  );
  const existing = document.getElementById("ug-update-toast");
  existing?.remove();

  apiStatus = makeStatus(8000);
  await checkLatestRelease({ force: true, source: "manual" });

  assert.ok(document.getElementById("ug-update-toast"), "Check now bypasses remind-later");
  assert.deepEqual(JSON.parse(localStorage.getItem(UPDATE_REMIND_AFTER_KEY)), {
    tag: "v2.0.0",
    hours: 6,
    until,
  });
});

test("manual status snapshots ignore but preserve the remind-later window", async () => {
  localStorage.clear();
  document.getElementById("ug-update-toast")?.remove();
  applyFooterVersion({ version: "1.0.0" }, document);
  const until = Date.now() + 6 * 60 * 60 * 1000;
  localStorage.setItem(
    UPDATE_REMIND_AFTER_KEY,
    JSON.stringify({ tag: "v2.0.0", hours: 6, until }),
  );
  const status = makeStatus(9000);

  applyUpdateStatusSnapshot(status, { notify: true, ignoreReminder: true });

  assert.ok(document.getElementById("ug-update-toast"), "manual Check now shows despite remind-later");
  assert.deepEqual(JSON.parse(localStorage.getItem(UPDATE_REMIND_AFTER_KEY)), {
    tag: "v2.0.0",
    hours: 6,
    until,
  });
});

test("reminders offer 6, 12, 24 and custom positive integer hours, persisted per version", async () => {
  localStorage.clear();
  await showUpdate(3000);
  const toast = document.getElementById("ug-update-toast");
  const reminderButtons = [...toast.querySelectorAll('[data-update-action="remind"]')];
  assert.deepEqual(reminderButtons.map((button) => Number(button.dataset.hours)), [6, 12, 24]);

  const customHours = toast.querySelector("[data-update-hours]");
  customHours.value = "0";
  toast.querySelector('[data-update-action="remind-custom"]').click();
  assert.equal(toast.querySelector("[data-update-reminder-error]").classList.contains("hidden"), false);
  assert.ok(document.getElementById("ug-update-toast"), "invalid input leaves the toast open");

  const before = Date.now();
  customHours.value = "13";
  toast.querySelector('[data-update-action="remind-custom"]').click();
  const reminder = JSON.parse(localStorage.getItem(UPDATE_REMIND_AFTER_KEY));
  assert.equal(reminder.tag, "v2.0.0");
  assert.equal(reminder.hours, 13);
  assert.ok(reminder.until >= before + 13 * 60 * 60 * 1000);
  assert.equal(document.getElementById("ug-update-toast"), null);

  await showUpdate(3000);
  assert.equal(document.getElementById("ug-update-toast"), null, "reload observes the saved reminder window");
});
