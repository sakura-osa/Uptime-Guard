/**
 * latencySeries.js
 *
 * Latency series normalization for sparkline/detail chart rendering.
 *
 * Two data sources are supported:
 *
 * 1. Legacy status blocks:
 *    blocksToLatencySlots()
 *    blocksToLatencySeries()
 *
 * 2. New latency API:
 *    /api/v1/stats/latency/batch/timespan
 *
 * New API row:
 *
 * {
 *   bucket_start,
 *   status,
 *   latency_avg_ms,
 *   latency_max_ms,
 *   latency_last_ms,
 *   count
 * }
 *
 * The chart internally uses the same LatencyPoint shape for both sources.
 */

import { STATUS } from "../config/constants.js";
import { normalizeStatus } from "./blocks.js";

const LATENCY_EXCLUDED_STATUS = new Set([
  STATUS.MAINTENANCE,
  STATUS.PAUSED,
]);

/**
 * @typedef {{
 *   time: string|null,
 *   avg: number|null,
 *   last: number|null,
 *   max: number|null,
 *   min: number|null,
 *   status: number,
 *   index: number,
 *   count?: number,
 *   maintenanceCount?: number,
 *   pausedCount?: number
 * }} LatencyPoint
 */

/**
 * Legacy block eligibility.
 *
 * Maintenance / paused blocks do not represent real probes.
 *
 * @param {object} block
 * @returns {boolean}
 */
export function isLatencyEligibleBlock(block) {
  if (!block || typeof block !== "object") return false;

  const st = normalizeStatus(block.status);

  return !LATENCY_EXCLUDED_STATUS.has(st);
}

/**
 * Convert one legacy status block to LatencyPoint.
 *
 * @param {object} block
 * @param {number} [index]
 * @returns {LatencyPoint|null}
 */
export function blockToLatencyPoint(block, index = 0) {
  if (!isLatencyEligibleBlock(block)) return null;

  const avgRaw =
    block.latency_avg_ms ??
    block.response_time_ms ??
    block.latency_last_ms;

  const avg = Number(avgRaw);

  if (!Number.isFinite(avg) || avg < 0) return null;

  const last = Number(
    block.latency_last_ms ??
      block.response_time_ms ??
      avg,
  );

  const max = Number(
    block.latency_max_ms ??
      avg,
  );

  const min = Number(
    block.latency_min_ms ??
      avg,
  );

  return {
    time:
      block.time ||
      block.event_time ||
      block.start_time ||
      null,

    avg,

    last:
      Number.isFinite(last) && last >= 0
        ? last
        : avg,

    max:
      Number.isFinite(max) && max >= 0
        ? max
        : avg,

    min:
      Number.isFinite(min) && min >= 0
        ? min
        : avg,

    status: normalizeStatus(block.status),

    index,
  };
}

/**
 * One slot per status-bar block.
 *
 * @param {Array} blocks
 * @returns {Array<LatencyPoint|null>}
 */
export function blocksToLatencySlots(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) {
    return [];
  }

  return blocks.map((block, index) =>
    blockToLatencyPoint(block, index),
  );
}

/**
 * Eligible legacy points only.
 *
 * @param {Array} blocks
 * @returns {LatencyPoint[]}
 */
export function blocksToLatencySeries(blocks) {
  return blocksToLatencySlots(blocks).filter(Boolean);
}

/**
 * Convert new latency API rows to LatencyPoint[].
 *
 * API:
 *
 * {
 *   bucket_start,
 *   status,
 *   latency_avg_ms,
 *   latency_max_ms,
 *   latency_last_ms,
 *   count
 * }
 *
 * @param {Array} rows
 * @returns {LatencyPoint[]}
 */
export function apiRowsToLatencySeries(rows) {
  if (!Array.isArray(rows) || !rows.length) {
    return [];
  }

  const result = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];

    if (!row || typeof row !== "object") {
      continue;
    }

    // `Number(null)` is 0, not "missing" — a maintenance/paused-only bucket
    // (or a pre-migration row with no latency_min_ms yet backfilled) has
    // these fields as JSON null, and converting straight to Number() would
    // silently read that null as a real "0ms" sample. nullToNaN forces
    // null/undefined through NaN first so the Number.isFinite check below
    // correctly rejects it instead of accepting a fake zero.
    const nullToNaN = (v) => (v == null ? NaN : Number(v));

    const avgRaw = nullToNaN(row.latency_avg_ms);
    const avg = Number.isFinite(avgRaw) && avgRaw >= 0 ? avgRaw : null;

    const maintenanceCount = Number(row.maintenance_count) || 0;
    const pausedCount = Number(row.paused_count) || 0;

    // Keep status-only buckets so Maintenance / Paused periods remain
    // visible on the latency timeline even when no real probe exists.
    if (avg == null && maintenanceCount <= 0 && pausedCount <= 0) {
      continue;
    }

    const lastRaw = nullToNaN(row.latency_last_ms);
    const maxRaw = nullToNaN(row.latency_max_ms);
    const minRaw = nullToNaN(row.latency_min_ms);

    const status = normalizeStatus(row.status);

    // Soft-status buckets with no real probe sample stay as placeholders
    // (avg null). Do NOT null out a finite latency_avg_ms — that wiped
    // entire sparklines when bucket status was MAINTENANCE/PAUSED while
    // stats still carried measured latency (or status labeling was coarse).
    // Drawing skips non-finite avg (see LatencySparkline buildSvg).
    result.push({
      time: row.bucket_start || null,

      avg,

      last:
        avg == null
          ? null
          : Number.isFinite(lastRaw) && lastRaw >= 0
            ? lastRaw
            : avg,

      max:
        avg == null
          ? null
          : Number.isFinite(maxRaw) && maxRaw >= 0
            ? maxRaw
            : avg,

      min:
        avg == null
          ? null
          : Number.isFinite(minRaw) && minRaw >= 0
            ? minRaw
            : avg,

      status,

      index: i,

      count:
        Number.isFinite(Number(row.count))
          ? Number(row.count)
          : undefined,

      maintenanceCount:
        Number.isFinite(Number(row.maintenance_count))
          ? Number(row.maintenance_count)
          : 0,

      pausedCount:
        Number.isFinite(Number(row.paused_count))
          ? Number(row.paused_count)
          : 0,
    });
  }

  return result;
}

/**
 * New API rows are already bucketed by time.
 *
 * Unlike legacy status blocks, there is no need to create
 * null slots for maintenance / paused blocks.
 *
 * @param {Array} rows
 * @returns {LatencyPoint[]}
 */
export function apiRowsToLatencySlots(rows) {
  return apiRowsToLatencySeries(rows);
}

/**
 * Get min/max extent.
 *
 * @param {LatencyPoint[]} series
 * @returns {{ min: number, max: number }}
 */
export function seriesExtent(series) {
  // Only real probe samples. Maintenance/Paused keep avg=null placeholders;
  // null coerces to 0 in arithmetic and would pin the scale / draw a fake floor.
  const usable = (series || []).filter(
    (p) => p && Number.isFinite(p.avg),
  );

  if (!usable.length) {
    return {
      min: 0,
      max: 1,
    };
  }

  let min = usable[0].avg;
  let max = usable[0].avg;

  for (const p of usable) {
    if (p.avg < min) {
      min = p.avg;
    }

    if (Number.isFinite(p.min) && p.min < min) {
      min = p.min;
    }

    if (p.avg > max) {
      max = p.avg;
    }

    if (Number.isFinite(p.last) && p.last > max) {
      max = p.last;
    }

    if (Number.isFinite(p.max) && p.max > max) {
      max = p.max;
    }
  }

  if (min === max) {
    max = min + 1;
  }

  return {
    min,
    max,
  };
}

/**
 * Calculate series statistics.
 *
 * avg:
 *   mean of bucket averages.
 *
 * last:
 *   latest bucket's last latency.
 *
 * max:
 *   maximum observed latency in the window.
 *
 * min:
 *   minimum observed latency in the window.
 *
 * n:
 *   number of buckets.
 *
 * @param {LatencyPoint[]} series
 */
export function seriesLatencyStats(series) {
  // Ignore Maintenance/Paused placeholders (avg=null) — null would become 0.
  const usable = (series || []).filter(
    (p) => p && Number.isFinite(p.avg),
  );

  if (!usable.length) {
    return {
      avg: 0,
      last: 0,
      max: 0,
      min: 0,
      n: 0,
    };
  }

  const lastPt = usable[usable.length - 1];

  let sum = 0;
  let min = Infinity;
  let max = -Infinity;

  for (const p of usable) {
    sum += p.avg;

    const lo = Math.min(
      p.avg,
      Number.isFinite(p.last) ? p.last : p.avg,
      Number.isFinite(p.max) ? p.max : p.avg,
      Number.isFinite(p.min) ? p.min : p.avg,
    );

    const hi = Math.max(
      p.avg,
      Number.isFinite(p.last) ? p.last : p.avg,
      Number.isFinite(p.max) ? p.max : p.avg,
    );

    if (lo < min) min = lo;
    if (hi > max) max = hi;
  }

  return {
    avg: sum / usable.length,
    last: Number.isFinite(lastPt.last) ? lastPt.last : lastPt.avg,
    max: max === -Infinity ? lastPt.avg : max,
    min: min === Infinity ? lastPt.avg : min,
    n: usable.length,
  };
}
