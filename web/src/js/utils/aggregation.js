/**
 * Shared aggregation kernel (frontend counterpart of app/aggregation.py).
 *
 * IMPORTANT: STATUS_PRIORITY / NORMAL_LIKE_STATUSES / LATENCY_SKIP_STATUSES
 * must be kept identical to the backend definitions. A previous review found
 * the old frontend implementation had ABNORMAL and CHANGE_DETECTED in the
 * wrong relative order and was missing DND entirely -- the single-source
 * merge_group logic below (mirroring the backend) is meant to prevent that
 * kind of drift from happening silently again.
 */

import { STATUS as Status } from "../config/constants.js";

// Order matters: earlier entries win ties against later entries.
export const STATUS_PRIORITY = [
  Status.CHANGE_DETECTED,
  Status.ABNORMAL,
  Status.MAINTENANCE,
  Status.PAUSED,
  Status.MUTED,
  Status.DND,
  Status.UNKNOWN,
];

const STATUS_RANK = new Map(STATUS_PRIORITY.map((s, i) => [s, i]));
const STATUS_RANK_DEFAULT = STATUS_PRIORITY.length;

export const NORMAL_LIKE_STATUSES = new Set([Status.NORMAL, Status.MUTED]);
export const LATENCY_SKIP_STATUSES = new Set([
  Status.MAINTENANCE,
  Status.PAUSED,
  Status.UNKNOWN,
]);

function blockWeight(block) {
  // A weight of exactly 0 is legitimate (e.g. an UNKNOWN gap-placeholder
  // block representing "zero real checks happened during this window").
  // Only negative/non-numeric values are defensively clamped to 1.
  const n = Number(block.count ?? block.weight ?? 1);
  if (!Number.isFinite(n)) return 1;
  return n >= 0 ? n : 1;
}

function normalizeStatus(status) {
  return Number(status);
}

/**
 * Same semantics as app/aggregation.py::merge_group. Works on raw points,
 * already-merged display blocks, or stat_* bucket rows interchangeably.
 */
export function mergeGroup(group) {
  if (!group || group.length === 0) {
    throw new Error("mergeGroup requires a non-empty group");
  }

  const first = group[0];
  const last = group[group.length - 1];

  let selected = last;
  let selectedRank = STATUS_RANK_DEFAULT;

  let totalW = 0;
  let abnormalW = 0;
  let cdW = 0;
  let normalW = 0;
  let lastNonEmptyMessage = null;

  const avgSamples = [];
  const maxCandidates = [];
  const minCandidates = [];
  let lastMs;

  for (const b of group) {
    const status = normalizeStatus(b.status);
    const w = blockWeight(b);

    const rank = STATUS_RANK.has(status) ? STATUS_RANK.get(status) : STATUS_RANK_DEFAULT;
    if (rank < selectedRank) {
      selected = b;
      selectedRank = rank;
    }

    // See app/aggregation.py::merge_group for why this must read the
    // child's own abnormal_count/cd_count/normal_count when present
    // (already-merged blocks) instead of deriving purely from `status`,
    // and only fall back to status-derived counting for raw points.
    totalW += w;
    if ("abnormal_count" in b) abnormalW += b.abnormal_count;
    else if (status === Status.ABNORMAL) abnormalW += w;
    if ("cd_count" in b) cdW += b.cd_count;
    else if (status === Status.CHANGE_DETECTED) cdW += w;
    if ("normal_count" in b) normalW += b.normal_count;
    else if (NORMAL_LIKE_STATUSES.has(status)) normalW += w;

    if (typeof b.message === "string" && b.message.trim()) {
      lastNonEmptyMessage = b.message;
    }

    if (LATENCY_SKIP_STATUSES.has(status)) continue;

    const avgV = Number(b.latency_avg_ms ?? b.response_time_ms ?? b.latency_last_ms);
    const maxV = Number(b.latency_max_ms ?? b.response_time_ms ?? b.latency_avg_ms);
    const minV = Number(b.latency_min_ms ?? b.response_time_ms ?? b.latency_avg_ms);
    const lastV = Number(b.latency_last_ms ?? b.response_time_ms ?? b.latency_avg_ms);
    if (Number.isFinite(avgV) && avgV >= 0) avgSamples.push({ ms: avgV, w });
    if (Number.isFinite(maxV) && maxV >= 0) maxCandidates.push(maxV);
    if (Number.isFinite(minV) && minV >= 0) minCandidates.push(minV);
    if (Number.isFinite(lastV) && lastV >= 0) lastMs = lastV;
  }

  const status = normalizeStatus(selected.status);
  const message =
    typeof selected.message === "string" && selected.message.trim()
      ? selected.message
      : lastNonEmptyMessage || "";
  const eventTime = selected.event_time || selected.time;

  let latency_avg_ms;
  let latency_max_ms;
  let latency_min_ms;
  let latency_last_ms;
  if (avgSamples.length) {
    const wSum = avgSamples.reduce((s, x) => s + x.w, 0) || 1;
    latency_avg_ms = Math.round((avgSamples.reduce((s, x) => s + x.ms * x.w, 0) / wSum) * 10) / 10;
  }
  if (maxCandidates.length) {
    latency_max_ms = Math.round(Math.max(...maxCandidates) * 10) / 10;
  }
  if (minCandidates.length) {
    latency_min_ms = Math.round(Math.min(...minCandidates) * 10) / 10;
  }
  if (lastMs != null) latency_last_ms = Math.round(lastMs * 10) / 10;
  if (latency_avg_ms != null) {
    if (latency_max_ms == null) latency_max_ms = latency_avg_ms;
    if (latency_min_ms == null) latency_min_ms = latency_avg_ms;
    if (latency_last_ms == null) latency_last_ms = latency_avg_ms;
  }

  const merged = {
    status,
    start_time: first.start_time || first.time,
    time: last.time,
    event_time: eventTime,
    message,
    count: totalW,
    abnormal_count: abnormalW,
    cd_count: cdW,
    normal_count: normalW,
  };
  if (latency_avg_ms != null) {
    merged.latency_avg_ms = latency_avg_ms;
    merged.latency_max_ms = latency_max_ms;
    merged.latency_min_ms = latency_min_ms;
    merged.latency_last_ms = latency_last_ms;
    merged.response_time_ms = Math.round(latency_last_ms);
  }
  return merged;
}

/**
 * Display-layer compression: split into `maxBlocks` groups by COUNT, for
 * rendering on a fixed number of screen columns. Distinct from storage-layer
 * time-aligned bucketing, which lives on the backend only.
 */
/**
 * Trailing-run protection: mirrors app/aggregation.py::compress_blocks.
 * The most recent contiguous run of same-status blocks always becomes its
 * own dedicated final group, so e.g. resuming from PAUSED is reflected on
 * the bar immediately instead of being outvoted by older paused history
 * still sitting in the same count-based group. See DESIGN.md for details.
 */
/**
 * Trailing-run protection: mirrors app/aggregation.py::compress_blocks.
 * Head/tail budget is allocated PROPORTIONALLY to each side's point count,
 * not fixed at "tail gets exactly 1 block" -- a fixed 1-block tail causes
 * a long-stable status to collapse hundreds of samples into one oversized
 * block instead of rendering at the same granularity as the rest of the
 * bar. The transition boundary itself is still never diluted, since head
 * and tail are never merged together regardless of how each side is split.
 */
export function compressBlocks(blocks, maxBlocks) {
  if (!blocks || blocks.length === 0) return [];

  const cap = Math.max(1, maxBlocks);
  if (blocks.length <= cap) return blocks.map((b) => mergeGroup([b]));

  if (cap <= 1) return [mergeGroup(blocks)];

  const lastStatus = normalizeStatus(blocks[blocks.length - 1].status);
  let split = blocks.length;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (normalizeStatus(blocks[i].status) === lastStatus) {
      split = i;
    } else {
      break;
    }
  }
  const head = blocks.slice(0, split);
  const tail = blocks.slice(split);

  if (head.length === 0) {
    const groupSize = Math.ceil(blocks.length / cap);
    const result = [];
    for (let i = 0; i < blocks.length; i += groupSize) {
      result.push(mergeGroup(blocks.slice(i, i + groupSize)));
    }
    return result;
  }

  let tailBudget = Math.round((cap * tail.length) / blocks.length);
  tailBudget = Math.max(1, Math.min(tailBudget, cap - 1));
  const headBudget = cap - tailBudget;

  const result = [];
  for (const [chunk, budget] of [
    [head, headBudget],
    [tail, tailBudget],
  ]) {
    const groupSize = Math.ceil(chunk.length / budget);
    for (let i = 0; i < chunk.length; i += groupSize) {
      result.push(mergeGroup(chunk.slice(i, i + groupSize)));
    }
  }
  return result;
}

// Must match the per-block footprint in CSS: block width + gap.
// If the status bar's CSS changes, update this constant too.
const BLOCK_FOOTPRINT_PX = 3;

export function getMaxBlocksFromWidth(width, cap, blockFootprintPx = BLOCK_FOOTPRINT_PX) {
  if (!width || width <= 0) return cap;
  const calculated = Math.floor(width / blockFootprintPx);
  return Math.max(1, Math.min(calculated, cap));
}

export function getMaxBlocks(container, cap) {
  if (!container) return cap;
  return getMaxBlocksFromWidth(container.clientWidth, cap);
}