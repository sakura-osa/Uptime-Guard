/**
 * reportsData.js
 *
 * Reports module — data layer. Pure: fetch → normalized series. No DOM,
 * no chart building (see reportsCharts.js for that split — this file is
 * the one meant to survive a future UI-template swap unchanged).
 *
 * `endpoints` is injected (see api/endpoints.js's getAvailabilitySeriesBatch
 * / getLatencyHistorySeriesBatch) so this module works identically whether
 * it's reusing the dashboard's already-live endpoints instance (modal entry
 * point) or a freshly bootstrapped one (standalone reports.html page).
 */

import { apiRowsToLatencySeries } from "../utils/latencySeries.js";

/** @typedef {"minute"|"hour"|"day"|"month"|"year"} ReportGranularity */

/**
 * @typedef {{
 *   status: number,
 *   startTime: string|null,
 *   endTime: string|null,
 *   message: string|null,
 * }} StatusSegment
 *
 * @typedef {{
 *   time: string|null,
 *   changeKey: string,
 *   previousKey?: string,
 *   changeMethod?: string,
 *   message: string|null,
 * }} ChangeHistoryPoint
 */

/**
 * @typedef {{
 *   time: string|null,
 *   uptimePct: number|null,
 *   count: number,
 *   normalCount: number,
 *   abnormalCount: number,
 *   cdCount: number,
 *   maintenanceCount: number,
 *   pausedCount: number,
 * }} AvailabilityPoint
 */

function normalizeAvailabilityRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter(Boolean)
    .map((row) => ({
      time: row.bucket_start || null,
      uptimePct:
        row.uptime_pct == null ? null : Number(row.uptime_pct),
      count: Number(row.count) || 0,
      normalCount: Number(row.normal_count) || 0,
      abnormalCount: Number(row.abnormal_count) || 0,
      cdCount: Number(row.cd_count) || 0,
      maintenanceCount: Number(row.maintenance_count) || 0,
      pausedCount: Number(row.paused_count) || 0,
    }));
}

/**
 * @param {object} deps
 * @param {ReturnType<import('../api/endpoints.js').createEndpoints>} deps.endpoints
 */
export function createReportsData({ endpoints }) {
  function normalizeStatusSegments(payload) {
    const out = {};
    for (const [eid, rows] of Object.entries(payload || {})) {
      out[eid] = Array.isArray(rows)
        ? rows
            .filter(Boolean)
            .map((row) => ({
              status: Number(row.status),
              startTime: row.start_time || null,
              endTime: row.end_time || null,
              message: row.message || null,
              // An open segment's endTime is "as of now", not a recovery
              // time — the view labels an ongoing outage differently.
              isOpen: row.is_open === true,
              sampleCount: Number(row.sample_count) || 0,
              // Per-segment latency (null for statuses that have none, such
              // as paused): shown when an Episodes row is expanded.
              latencyAvgMs: Number.isFinite(Number(row.latency_avg_ms)) && row.latency_avg_ms != null ? Number(row.latency_avg_ms) : null,
              latencyMinMs: Number.isFinite(Number(row.latency_min_ms)) && row.latency_min_ms != null ? Number(row.latency_min_ms) : null,
              latencyMaxMs: Number.isFinite(Number(row.latency_max_ms)) && row.latency_max_ms != null ? Number(row.latency_max_ms) : null,
            }))
            // No status filtering here any more: the endpoint decides which
            // statuses to return (see stats_report_service's `statuses`
            // param). Abnormal segments are what make real downtime — as
            // opposed to abnormal_count × interval, an estimate that goes
            // wrong the moment an entity's interval changes — computable at
            // all, so dropping them here would discard the whole point.
            // Consumers wanting a narrower set pass `statuses` rather than
            // re-filtering here; the charts render whichever statuses have
            // a STATUS_SEGMENT_CONFIG entry and skip the rest.
            .filter((row) => row.startTime && row.endTime)
        : [];
    }
    return out;
  }

  function normalizeChangeHistory(payload) {
    const out = {};
    for (const [eid, rows] of Object.entries(payload || {})) {
      out[eid] = Array.isArray(rows)
        ? rows
            .filter(Boolean)
            .map((row) => ({
              time: row.check_time || null,
              changeKey: row.change_key == null ? "" : String(row.change_key),
              previousKey: row.previous_key == null ? "" : String(row.previous_key),
              changeMethod: row.change_method == null ? "" : String(row.change_method),
              message: row.message || null,
            }))
            .filter((row) => row.time && row.changeKey)
        : [];
    }
    return out;
  }

  /**
   * @param {{
   *   entityIds: number[],
   *   startTime: string,
   *   endTime: string,
   *   granularity: ReportGranularity,
   *   signal?: AbortSignal,
   * }} opts
   * @returns {Promise<Record<number, AvailabilityPoint[]>>}
   */
  async function fetchAvailability({
    entityIds,
    startTime,
    endTime,
    granularity,
    signal,
  }) {
    if (!entityIds?.length) return {};

    const raw = await endpoints.getAvailabilitySeriesBatch(
      entityIds,
      startTime,
      endTime,
      granularity,
      signal,
    );

    const out = {};
    for (const [eid, rows] of Object.entries(raw || {})) {
      out[eid] = normalizeAvailabilityRows(rows);
    }
    return out;
  }

  /**
   * @param {{
   *   entityIds: number[],
   *   startTime: string,
   *   endTime: string,
   *   granularity: ReportGranularity,
   *   signal?: AbortSignal,
   * }} opts
   * @returns {Promise<Record<number, import('../utils/latencySeries.js').LatencyPoint[]>>}
   */
  async function fetchLatencyHistory({
    entityIds,
    startTime,
    endTime,
    granularity,
    signal,
  }) {
    if (!entityIds?.length) return {};

    const raw = await endpoints.getLatencyHistorySeriesBatch(
      entityIds,
      startTime,
      endTime,
      granularity,
      signal,
    );

    // Same row shape as the dashboard's recent-window latency API (see
    // services/stats_report_service.py's docstring), so the existing
    // converter — already used by the live latency chart — applies as-is.
    const out = {};
    for (const [eid, rows] of Object.entries(raw || {})) {
      out[eid] = apiRowsToLatencySeries(rows);
    }
    return out;
  }

  /**
   * @param {{
   *   entityIds: number[],
   *   startTime: string,
   *   endTime: string,
   *   statuses?: number[],
   *   signal?: AbortSignal,
   * }} opts
   */
  async function fetchStatusSegments({
    entityIds,
    startTime,
    endTime,
    statuses,
    signal,
  }) {
    if (!entityIds?.length) return {};
    return normalizeStatusSegments(
      await endpoints.getStatusSegmentsBatch(entityIds, startTime, endTime, statuses, signal),
    );
  }

  /**
   * Configured retention, in days, per source table. Used only to caption a
   * report whose window reaches further back than the precise status
   * segments go — see reportsView's segment-coverage note.
   *
   * Resolves to null rather than throwing when unavailable, since a missing
   * caption must never take the whole report down with it: an older
   * endpoints.js without getReportRetention, or a failing request, both
   * just mean "no note".
   *
   * @returns {Promise<null | {
   *   statusSegmentDays: number|null, statMinutelyDays: number|null,
   *   statHourlyDays: number|null, statDailyDays: number|null,
   *   changeEventDays: number|null,
   * }>}
   */
  async function fetchRetention({ signal } = {}) {
    if (typeof endpoints.getReportRetention !== "function") return null;
    try {
      const raw = await endpoints.getReportRetention(signal);
      if (!raw || typeof raw !== "object") return null;
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
      return {
        statusSegmentDays: num(raw.status_segment_days),
        statMinutelyDays: num(raw.stat_minutely_days),
        statHourlyDays: num(raw.stat_hourly_days),
        statDailyDays: num(raw.stat_daily_days),
        changeEventDays: num(raw.change_event_days),
      };
    } catch {
      return null;
    }
  }

  async function fetchChangeHistory({
    entityIds,
    startTime,
    endTime,
    granularity,
    signal,
  }) {
    if (!entityIds?.length) return {};
    const normalized = normalizeChangeHistory(
      await endpoints.getChangeHistoryBatch(entityIds, startTime, endTime, granularity, signal),
    );

    const rangeStart = new Date(startTime).getTime();
    const rangeEnd = new Date(endTime).getTime();
    const hasRange = Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd >= rangeStart;
    if (!hasRange) return normalized;

    for (const [eid, rows] of Object.entries(normalized)) {
      normalized[eid] = rows.filter((row) => {
        const ms = new Date(row.time).getTime();
        return Number.isFinite(ms) && ms >= rangeStart && ms <= rangeEnd;
      });
    }
    return normalized;
  }

  return {
    fetchAvailability,
    fetchLatencyHistory,
    fetchStatusSegments,
    fetchChangeHistory,
    fetchRetention,
  };
}

/**
 * Default absolute time range for a given granularity, ending "now" —
 * matches each table's retention window (see tasks/stat_cleanup.py) so a
 * default-opened report doesn't silently query past what's retained.
 *
 * @param {ReportGranularity} granularity
 * @returns {{ startTime: string, endTime: string }}
 */
export function defaultRangeForGranularity(granularity) {
  const end = new Date();
  const start = new Date(end);

  switch (granularity) {
    case "minute":
      start.setTime(start.getTime() - 12 * 60 * 60 * 1000); // last 12 hours of minutely buckets
      break;
    case "hour":
      start.setDate(start.getDate() - 7); // last 7 days of hourly buckets
      break;
    case "day":
      start.setDate(start.getDate() - 90); // last 90 days of daily buckets
      break;
    case "month":
      start.setFullYear(start.getFullYear() - 1); // last 12 months
      break;
    case "year":
      start.setFullYear(start.getFullYear() - 3); // full stat_daily retention
      break;
    default:
      start.setDate(start.getDate() - 90);
  }

  return { startTime: start.toISOString(), endTime: end.toISOString() };
}
