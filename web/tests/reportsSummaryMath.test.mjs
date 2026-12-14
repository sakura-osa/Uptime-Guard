import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatDuration,
  formatMs,
  lastEpisode,
  sumStatusDuration,
  summarizeStatus,
  tallyAvailability,
} from "../src/js/reports/reportsSummaryMath.js";

const ABNORMAL = 0;
const PAUSED = 5;
const seg = (status, start, end, extra = {}) => ({
  status,
  startTime: new Date(start).toISOString(),
  endTime: end == null ? null : new Date(end).toISOString(),
  ...extra,
});
const T = Date.UTC(2026, 11, 1, 0, 0, 0);
const MIN = 60 * 1000;

test("formatDuration picks the two largest units and guards bad input", () => {
  assert.equal(formatDuration(45 * 1000), "45s");
  assert.equal(formatDuration(200 * 1000), "3m 20s");
  assert.equal(formatDuration((3600 + 5 * 60) * 1000), "1h 5m");
  assert.equal(formatDuration((86400 + 2 * 3600) * 1000), "1d 2h");
  assert.equal(formatDuration(0), "0s");
  for (const bad of [NaN, -1, Infinity, undefined]) assert.equal(formatDuration(bad), "—");
});

test("formatMs switches to seconds at 1000 ms and guards bad input", () => {
  assert.equal(formatMs(182), "182 ms");
  assert.equal(formatMs(999.4), "999 ms");
  assert.equal(formatMs(1500), "1.50 s");
  assert.equal(formatMs(12500), "12.5 s");
  for (const bad of [NaN, -5, Infinity]) assert.equal(formatMs(bad), "—");
});

test("sumStatusDuration merges overlapping spans and ignores other statuses and bad rows", () => {
  const segs = [
    seg(ABNORMAL, T, T + 10 * MIN),
    seg(ABNORMAL, T + 5 * MIN, T + 20 * MIN), // overlaps the first: merged, not double counted
    seg(ABNORMAL, T + 60 * MIN, T + 65 * MIN),
    seg(PAUSED, T, T + 600 * MIN), // different status
    seg(ABNORMAL, T + 90 * MIN, null), // no end (open): contributes no duration here
    seg(ABNORMAL, T + 100 * MIN, T + 99 * MIN), // end before start
  ];
  assert.equal(sumStatusDuration(segs, ABNORMAL), 25 * MIN);
  assert.equal(sumStatusDuration(null, ABNORMAL), 0);
  assert.equal(sumStatusDuration([], ABNORMAL), 0);
});

test("summarizeStatus counts rows as episodes, keeps the longest and flags ongoing", () => {
  const segs = [
    seg(ABNORMAL, T, T + 3 * MIN),
    seg(ABNORMAL, T + 60 * MIN, T + 90 * MIN, { isOpen: true }),
    seg(PAUSED, T, T + 10 * MIN),
  ];
  assert.deepEqual(summarizeStatus(segs, ABNORMAL), {
    count: 2,
    totalMs: 33 * MIN,
    longestMs: 30 * MIN,
    ongoing: true,
  });
  assert.deepEqual(summarizeStatus(undefined, ABNORMAL), {
    count: 0,
    totalMs: 0,
    longestMs: 0,
    ongoing: false,
  });
});

test("tallyAvailability counts only normal + abnormal toward uptime", () => {
  const out = tallyAvailability([
    { normalCount: 90, abnormalCount: 10, cdCount: 7 },
    null,
    { normalCount: "50", abnormalCount: 0 },
  ]);
  assert.equal(out.normal, 140);
  assert.equal(out.abnormal, 10);
  assert.equal(out.changeDetected, 7);
  assert.equal(out.included, 150);
  assert.ok(Math.abs(out.uptimePct - (140 / 150) * 100) < 1e-9);
});

test("tallyAvailability yields null uptime when nothing is countable (never 0 % or 100 %)", () => {
  assert.equal(tallyAvailability([]).uptimePct, null);
  assert.equal(tallyAvailability(undefined).uptimePct, null);
  assert.equal(tallyAvailability([{ cdCount: 5 }, { normalCount: 0, abnormalCount: 0 }]).uptimePct, null);
});

test("lastEpisode: the most recent segment of the status by start time, with its end and open flag", () => {
  const segs = [
    seg(ABNORMAL, T, T + 5 * MIN),
    seg(ABNORMAL, T + 60 * MIN, T + 70 * MIN),
    seg(PAUSED, T + 200 * MIN, T + 300 * MIN), // other status: ignored
    seg(ABNORMAL, T + 30 * MIN, T + 31 * MIN),
  ];
  assert.deepEqual(lastEpisode(segs, ABNORMAL), { startMs: T + 60 * MIN, endMs: T + 70 * MIN, ongoing: false });
  const open = [...segs, seg(ABNORMAL, T + 90 * MIN, T + 91 * MIN, { isOpen: true })];
  assert.deepEqual(lastEpisode(open, ABNORMAL), { startMs: T + 90 * MIN, endMs: T + 91 * MIN, ongoing: true });
  assert.equal(lastEpisode([], ABNORMAL), null);
  assert.equal(lastEpisode(null, ABNORMAL), null);
  assert.equal(lastEpisode([{ status: ABNORMAL, startTime: "garbage" }], ABNORMAL), null);
  assert.equal(lastEpisode([seg(ABNORMAL, T, null)], ABNORMAL).endMs, null);
});
