/**
 * reportsRange.js
 *
 * Pure range / granularity model for the Reports view (no DOM, no network,
 * no clock unless `nowMs` is omitted). Design: reports_range_design.md.
 *
 * The page used to have a single "Range" control that was really the
 * granularity: each of Minute / Hour / Day / Month / Year implied a fixed
 * window (12 h, 7 d, 90 d, 1 y, 3 y), so you could not ask for "the last
 * 24 hours" and the numbers described a window you never chose. Now:
 *
 *   range        = how far back: 1 h, 6 h, 24 h, 7 d, 30 d, 90 d, 1 y or a
 *                  custom start/end (default 24 h)
 *   granularity  = bucket size, "auto" by default and overridable
 *
 * Auto picks the finest granularity that (a) the stat table's retention
 * still covers and (b) keeps the point count readable. A manual choice is
 * honoured only while it stays allowed for the range; otherwise it quietly
 * falls back to auto.
 */

export const GRANULARITIES = Object.freeze(["minute", "hour", "day", "month", "year"]);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** One entry per preset; `unit` drives the label ("6 h", "7 d", "1 y"). */
export const RANGE_PRESETS = Object.freeze([
  { key: "1h", n: 1, unit: "h", ms: 1 * HOUR_MS },
  { key: "6h", n: 6, unit: "h", ms: 6 * HOUR_MS },
  { key: "24h", n: 24, unit: "h", ms: 24 * HOUR_MS },
  { key: "7d", n: 7, unit: "d", ms: 7 * DAY_MS },
  { key: "30d", n: 30, unit: "d", ms: 30 * DAY_MS },
  { key: "90d", n: 90, unit: "d", ms: 90 * DAY_MS },
  { key: "1y", n: 1, unit: "y", ms: 365 * DAY_MS },
]);

export const CUSTOM_KEY = "custom";
export const DEFAULT_RANGE_KEY = "24h";
export const RANGE_KEYS = Object.freeze([...RANGE_PRESETS.map((p) => p.key), CUSTOM_KEY]);

const BUCKET_MS = Object.freeze({
  minute: 60 * 1000,
  hour: HOUR_MS,
  day: DAY_MS,
  month: 30.436875 * DAY_MS,
  year: 365.2425 * DAY_MS,
});

/** Auto aims for at most this many buckets; a manual choice may go to MAX_POINTS. */
export const AUTO_TARGET_POINTS = 800;
export const MAX_POINTS = 2000;
/** A bucket size needs at least this many buckets in the range to mean anything. */
const MIN_POINTS = 2;
/** Shortest custom range. */
const MIN_CUSTOM_MS = 60 * 1000;

// Conservative retention when /stats/retention is unavailable: the minimums
// the backend itself enforces (stat_cleanup.py), so a default window never
// asks for data that may already be gone.
const FALLBACK_RETENTION_DAYS = Object.freeze({ minute: 2, hour: 60, daily: 365 });

/**
 * Days of history the table behind a granularity still holds.
 * @param {string} granularity
 * @param {{statMinutelyDays?: number|null, statHourlyDays?: number|null, statDailyDays?: number|null}|null} retention
 */
export function retentionDaysFor(granularity, retention) {
  const pick = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback);
  if (granularity === "minute") return pick(retention?.statMinutelyDays, FALLBACK_RETENTION_DAYS.minute);
  if (granularity === "hour") return pick(retention?.statHourlyDays, FALLBACK_RETENTION_DAYS.hour);
  return pick(retention?.statDailyDays, FALLBACK_RETENTION_DAYS.daily);
}

/**
 * Granularities that make sense for [startMs, endMs]: retained, and between
 * MIN_POINTS and MAX_POINTS buckets.
 *
 * @returns {string[]} in fine → coarse order
 */
export function allowedGranularities({ startMs, endMs, nowMs, retention = null }) {
  const span = endMs - startMs;
  if (!(span > 0)) return [];
  return GRANULARITIES.filter((g) => {
    const points = span / BUCKET_MS[g];
    if (points < MIN_POINTS || points > MAX_POINTS) return false;
    return startMs >= nowMs - retentionDaysFor(g, retention) * DAY_MS;
  });
}

/**
 * The automatic choice: the finest allowed granularity with a readable
 * number of buckets, else the coarsest allowed one.
 *
 * @param {string[]} allowed - from allowedGranularities
 * @param {number} spanMs
 */
export function pickAutoGranularity(allowed, spanMs) {
  if (!allowed.length) return "day";
  const readable = allowed.find((g) => spanMs / BUCKET_MS[g] <= AUTO_TARGET_POINTS);
  return readable ?? allowed[allowed.length - 1];
}

/**
 * @returns {{code: "invalid"|"retention", days?: number}|null}
 */
export function validateCustomRange(startMs, endMs, nowMs, retention = null) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return { code: "invalid" };
  if (startMs > nowMs) return { code: "invalid" };
  const end = Math.min(endMs, nowMs);
  if (end - startMs < MIN_CUSTOM_MS) return { code: "invalid" };
  const days = retentionDaysFor("year", retention);
  if (startMs < nowMs - days * DAY_MS) return { code: "retention", days };
  return null;
}

/**
 * Resolve the state the user chose into a concrete window.
 *
 * An invalid custom range falls back to the default preset and reports why in
 * `error`, so the UI can say so instead of silently showing something else.
 *
 * @param {{
 *   rangeKey?: string, customStart?: string|null, customEnd?: string|null,
 *   granularityMode?: string, retention?: object|null, nowMs?: number,
 * }} [state]
 * @returns {{
 *   rangeKey: string, startMs: number, endMs: number, startTime: string, endTime: string,
 *   granularity: string, autoGranularity: string, mode: string, allowed: string[],
 *   error: {code: string, days?: number}|null,
 * }}
 */
export function resolveWindow({
  rangeKey = DEFAULT_RANGE_KEY,
  customStart = null,
  customEnd = null,
  granularityMode = "auto",
  retention = null,
  nowMs = Date.now(),
} = {}) {
  let key = RANGE_KEYS.includes(rangeKey) ? rangeKey : DEFAULT_RANGE_KEY;
  let error = null;
  let startMs;
  let endMs;

  if (key === CUSTOM_KEY) {
    const s = Date.parse(customStart);
    const e = Date.parse(customEnd);
    error = validateCustomRange(s, e, nowMs, retention);
    if (error) key = DEFAULT_RANGE_KEY;
    else {
      startMs = s;
      endMs = Math.min(e, nowMs);
    }
  }
  if (key !== CUSTOM_KEY) {
    const preset = RANGE_PRESETS.find((p) => p.key === key);
    endMs = nowMs;
    startMs = nowMs - preset.ms;
  }

  const allowed = allowedGranularities({ startMs, endMs, nowMs, retention });
  const honoured = GRANULARITIES.includes(granularityMode) && allowed.includes(granularityMode);
  const autoGranularity = pickAutoGranularity(allowed, endMs - startMs);
  const granularity = honoured ? granularityMode : autoGranularity;
  return {
    rangeKey: key,
    startMs,
    endMs,
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(endMs).toISOString(),
    granularity,
    autoGranularity,
    mode: honoured ? granularityMode : "auto",
    allowed,
    error,
  };
}

/**
 * Range state from URL parameters (anything with .get(name)). Unknown or
 * malformed values count as absent.
 *
 * @returns {{rangeKey: string, customStart: string|null, customEnd: string|null, granularityMode: string}}
 */
export function parseRangeState(params) {
  const get = (name) => (params && typeof params.get === "function" ? params.get(name) : null);
  let rangeKey = get("range");
  let customStart = null;
  let customEnd = null;
  if (!RANGE_KEYS.includes(rangeKey)) rangeKey = DEFAULT_RANGE_KEY;
  if (rangeKey === CUSTOM_KEY) {
    const s = get("start");
    const e = get("end");
    if (Number.isFinite(Date.parse(s)) && Number.isFinite(Date.parse(e))) {
      customStart = new Date(Date.parse(s)).toISOString();
      customEnd = new Date(Date.parse(e)).toISOString();
    } else {
      rangeKey = DEFAULT_RANGE_KEY;
    }
  }
  const g = get("granularity");
  return {
    rangeKey,
    customStart,
    customEnd,
    granularityMode: GRANULARITIES.includes(g) ? g : "auto",
  };
}

/**
 * URL parameters for a range state. The default range and automatic
 * granularity are omitted, so the common URL stays short.
 *
 * @returns {Record<string, string>}
 */
export function serializeRangeState({ rangeKey, customStart, customEnd, granularityMode }) {
  const out = {};
  if (rangeKey && rangeKey !== DEFAULT_RANGE_KEY) {
    out.range = rangeKey;
    if (rangeKey === CUSTOM_KEY && customStart && customEnd) {
      out.start = customStart;
      out.end = customEnd;
    }
  }
  if (granularityMode && granularityMode !== "auto") out.granularity = granularityMode;
  return out;
}

/** ms → value for <input type="datetime-local"> in the browser's local time. */
export function toLocalInputValue(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** <input type="datetime-local"> value (local time) → ms, NaN when empty or invalid. */
export function fromLocalInputValue(value) {
  if (!value) return NaN;
  return new Date(value).getTime();
}
