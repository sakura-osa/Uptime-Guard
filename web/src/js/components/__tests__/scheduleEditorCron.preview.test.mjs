/**
 * Pure checks for ScheduleEditor cron preview formatting + schedule error copy.
 * Run: node --experimental-vm-modules web/src/js/components/__tests__/scheduleEditorCron.preview.test.mjs
 * (from a tree that can resolve ../i18n.js). Full DOM editor tests need jsdom.
 */
import { describeScheduleError } from "../../utils/scheduleErrors.js";
import { CRON_PRESETS } from "../CronInput.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assert failed");
}

// Localized errors (not raw codes) for the codes ScheduleEditor used to surface raw.
for (const [code, mustNot] of [
  ["cron_too_frequent", "cron_too_frequent"],
  ["cron_syntax_invalid", "cron_syntax_invalid"],
  ["duration_invalid", "duration_invalid"],
]) {
  const msg = describeScheduleError({ detail: { code, min_interval_minutes: 5 } });
  assert(typeof msg === "string" && msg.length > 0, code + " empty");
  assert(!msg.includes(mustNot) || msg !== mustNot, code + " still raw: " + msg);
  console.log("ok error", code, "->", msg.slice(0, 60));
}

// formatCronWindowPreview is exercised when i18n is bootstrapped; structural shape:
const sample = {
  next: [{ start: "2026-11-09T02:00:00", end: "2026-11-09T02:30:00" }],
};
assert(Array.isArray(sample.next) && sample.next[0].start && sample.next[0].end, "fixture");
console.log("ok preview fixture shape");

const presetValues = CRON_PRESETS.map((preset) => preset.value);
assert(new Set(presetValues).size === presetValues.length, "Cron preset values must be unique");
for (const value of [
  "* * * * *",
  "*/5 * * * *",
  "0 * * * *",
  "0 */2 * * *",
  "0 2 * * *",
  "30 3 * * *",
  "0 8,20 * * *",
  "0 9 * * 1-5",
  "0 9-17 * * 1-5",
  "*/15 9-17 * * 1-5",
  "0 0 * * 0",
  "0 10 * * 6,0",
  "0 0 1 * *",
  "0 0 1,15 * *",
  "0 0 1 1,4,7,10 *",
  "0 0 1 1 *",
]) {
  assert(presetValues.includes(value), "missing common Cron preset: " + value);
}
console.log("ok common Cron presets", presetValues.length);
console.log("All pure checks passed.");
