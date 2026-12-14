/**
 * reportsSummaryMath.js
 *
 * Pure summary math for the Reports module: duration/latency formatting,
 * per-status segment summaries and the availability tally. Extracted from
 * reportsView.js so the per-target summary panel can use exactly the same
 * functions (one definition of "downtime", "outage" and "uptime" for every
 * surface) instead of re-implementing them.
 *
 * No DOM, no network, no module state. Only i18n's t() is used, for the
 * unit-bearing formats.
 */

import { t } from "../i18n.js";

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const totalSeconds = Math.round(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days) return t("{{n}}d {{h}}h", { n: days, h: hours });
  if (hours) return t("{{n}}h {{m}}m", { n: hours, m: minutes });
  if (minutes) return t("{{n}}m {{s}}s", { n: minutes, s: seconds });
  return t("{{n}}s", { n: seconds });
}

export function formatMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return t("{{ms}} ms", { ms: Math.round(ms) });
  return t("{{n}} s", { n: (ms / 1000).toFixed(ms < 10000 ? 2 : 1) });
}

export function sumStatusDuration(segments, status) {
  const ranges = (segments || [])
    .filter((s) => Number(s.status) === status && s.startTime && s.endTime)
    .map((s) => [new Date(s.startTime).getTime(), new Date(s.endTime).getTime()])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current = null;
  for (const [start, end] of ranges) {
    if (!current) {
      current = [start, end];
    } else if (start <= current[1]) {
      current[1] = Math.max(current[1], end);
    } else {
      total += current[1] - current[0];
      current = [start, end];
    }
  }
  if (current) total += current[1] - current[0];
  return total;
}

/**
 * Per-status counts and durations from precise segments.
 *
 * Counting is segment-wise, NOT merged-range-wise (unlike
 * sumStatusDuration above, which merges for duration): each row in
 * entity_status_segment is one continuous same-status span, so two
 * adjacent abnormal rows can't exist — a count of rows is a count of
 * distinct episodes. Duration still uses the merging sum so a future
 * overlapping-row bug can't inflate a total past the window length.
 *
 * @returns {{count:number, totalMs:number, longestMs:number, ongoing:boolean}}
 */
export function summarizeStatus(segments, status) {
  const rows = (segments || []).filter((s) => Number(s.status) === status);
  let longest = 0;
  let ongoing = false;
  for (const s of rows) {
    const a = new Date(s.startTime).getTime();
    const b = new Date(s.endTime).getTime();
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
      longest = Math.max(longest, b - a);
    }
    if (s.isOpen) ongoing = true;
  }
  return {
    count: rows.length,
    totalMs: sumStatusDuration(segments, status),
    longestMs: longest,
    ongoing,
  };
}

/**
 * The most recent segment of a status, by start time: when it started, when
 * it ended and whether it is still open. null when there is none.
 *
 * @returns {{startMs:number, endMs:number|null, ongoing:boolean}|null}
 */
export function lastEpisode(segments, status) {
  let best = null;
  for (const s of segments || []) {
    if (Number(s.status) !== status) continue;
    // new Date(null) is the epoch, not "unknown": treat a missing time as missing.
    if (s.startTime == null) continue;
    const startMs = new Date(s.startTime).getTime();
    if (!Number.isFinite(startMs)) continue;
    if (best && startMs <= best.startMs) continue;
    const endMs = s.endTime == null ? NaN : new Date(s.endTime).getTime();
    best = { startMs, endMs: Number.isFinite(endMs) ? endMs : null, ongoing: s.isOpen === true };
  }
  return best;
}

/**
 * Availability tally over bucketed points (rows of /stats/availability/*
 * after camelCase conversion). Only NORMAL and ABNORMAL samples count
 * toward uptime; change-detected samples are reported but excluded, and a
 * window with no countable samples yields `uptimePct: null` (render "—",
 * never 0 % or 100 %).
 *
 * @param {Array<{normalCount?:number, abnormalCount?:number, cdCount?:number}|null>} points
 * @returns {{normal:number, abnormal:number, changeDetected:number, included:number, uptimePct:number|null}}
 */
export function tallyAvailability(points) {
  const rows = (points || []).filter(Boolean);
  const normal = rows.reduce((n, p) => n + (Number(p.normalCount) || 0), 0);
  const abnormal = rows.reduce((n, p) => n + (Number(p.abnormalCount) || 0), 0);
  const changeDetected = rows.reduce((n, p) => n + (Number(p.cdCount) || 0), 0);
  const included = normal + abnormal;
  const uptimePct = included > 0 ? (normal / included) * 100 : null;
  return { normal, abnormal, changeDetected, included, uptimePct };
}
