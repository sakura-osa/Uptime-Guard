/**
 * Dashboard entity filter — pure, view-agnostic.
 * Notify muted/on always use isDisplayMuted (DND + exempt aware).
 */

import { STATUS, ATTENTION_STATUSES } from "../config/constants.js";
import { normalizeStatus } from "./blocks.js";
import {
  isDisplayMuted,
  isDisplayPaused,
} from "./displayControls.js";

export const FILTER_STATUSES = Object.freeze([
  "all",
  "running",
  "paused",
  "muted",
  "notify_on",
  "issues",
  "abnormal",
  "change_detected",
  "change_detection_target",
  "dnd_exempt",
]);

export { isDisplayMuted, isDisplayPaused };

export function splitTagTokens(value) {
  return String(value || "")
    .toLowerCase()
    .split(/[,;\s|/]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function tagsMatch(tagsValue, q) {
  const raw = String(tagsValue || "").toLowerCase();
  const query = String(q || "").trim().toLowerCase();
  if (!query) return true;
  if (!raw) return false;
  if (raw.includes(query)) return true;
  const tags = splitTagTokens(raw);
  const qTokens = splitTagTokens(query);
  if (!qTokens.length) return true;
  return qTokens.every((qt) =>
    tags.some((tag) => tag === qt || tag.includes(qt) || qt.includes(tag))
  );
}

function resolveGroupTags(item, group) {
  if (group?.tags) return group.tags;
  if (item?._groupTags) return item._groupTags;
  return "";
}

function blocksOf(row, item, d) {
  if (Array.isArray(d?.blocks)) return d.blocks;
  if (Array.isArray(row?.d?.blocks)) return row.d.blocks;
  if (Array.isArray(item?.blocks)) return item.blocks;
  return [];
}

export function hasAbnormalBlocks(item, d) {
  const blocks = blocksOf(null, item, d);
  return blocks.some((b) => {
    const ab = Number(b?.abnormal_count);
    if (Number.isFinite(ab) && ab > 0) return true;
    return normalizeStatus(b?.status) === STATUS.ABNORMAL;
  });
}

export function hasChangeDetectedBlocks(item, d) {
  const blocks = blocksOf(null, item, d);
  return blocks.some((b) => {
    const cd = Number(b?.cd_count);
    if (Number.isFinite(cd) && cd > 0) return true;
    return normalizeStatus(b?.status) === STATUS.CHANGE_DETECTED;
  });
}

export function matchesAttention(item, d) {
  for (const s of ATTENTION_STATUSES) {
    if (s === STATUS.ABNORMAL && hasAbnormalBlocks(item, d)) return true;
    if (s === STATUS.CHANGE_DETECTED && hasChangeDetectedBlocks(item, d)) return true;
  }
  return false;
}

/** Count entities that match the Attention composite (full list, no filter). */
export function countAttentionEntities(grouped) {
  const list = Array.isArray(grouped) ? grouped : [];
  let n = 0;
  for (const entry of list) {
    for (const row of entry.items || []) {
      const item = row?.item ?? row;
      const d = row?.d || {};
      if (matchesAttention(item, d)) n += 1;
    }
  }
  return n;
}

export function matchesStatusFilter(item, status, ctx, d) {
  const st = status || "all";
  if (st === "all") return true;
  const paused = isDisplayPaused(item);
  const muted = isDisplayMuted(item, ctx);
  switch (st) {
    case "paused": return paused;
    case "running": return !paused;
    case "muted": return muted;
    case "notify_on": return !muted;
    case "issues":
      return matchesAttention(item, d);
    case "abnormal": return hasAbnormalBlocks(item, d);
    case "change_detected": return hasChangeDetectedBlocks(item, d);
    case "change_detection_target":
      return String(item?.check_type || d?.check_type || "").toUpperCase() === "CHANGE_DETECTION";
    case "dnd_exempt": return item?.dnd_exempt === true;
    default: return true;
  }
}

export function entityMatchesFilter(item, filter = {}, group = null, d = null) {
  if (!item) return false;
  if (!matchesStatusFilter(item, filter.status || "all", filter, d)) return false;
  const groupTags = resolveGroupTags(item, group);
  const activeTag = String(filter.tag || "").trim();
  if (activeTag && !(tagsMatch(item.tags, activeTag) || tagsMatch(groupTags, activeTag))) return false;
  const q = String(filter.q || "").trim();
  if (!q) return true;
  const qLower = q.toLowerCase();
  const searchIn = filter.searchIn === "tag" ? "tag" : "all";
  const paused = isDisplayPaused(item);
  const muted = isDisplayMuted(item, filter);
  const statusActive = (filter.status || "all") !== "all";
  if (searchIn !== "tag" && !statusActive) {
    if (["paused", "pause"].includes(qLower) && paused) return true;
    if (["running", "run", "active"].includes(qLower) && !paused) return true;
    if (["muted", "mute"].includes(qLower) && muted) return true;
    if (["abnormal", "down", "fail", "error"].includes(qLower) && hasAbnormalBlocks(item, d)) return true;
    if (["change", "changed", "cd", "change_detected"].includes(qLower) && hasChangeDetectedBlocks(item, d)) return true;
  }
  if (searchIn === "tag") return tagsMatch(item.tags, q) || tagsMatch(groupTags, q);
  const hay = [item.name, item.url, item.description, item.tags, groupTags]
    .filter((x) => x != null && String(x).length)
    .join(" ")
    .toLowerCase();
  if (hay.includes(qLower)) return true;
  return tagsMatch(item.tags, q) || tagsMatch(groupTags, q);
}

export function filterGrouped(grouped, filter = {}) {
  const list = Array.isArray(grouped) ? grouped : [];
  let totalEntities = 0;
  let matchedEntities = 0;
  const q = String(filter.q || "").trim();
  const searchIn = filter.searchIn === "tag" ? "tag" : "all";
  const status = filter.status || "all";
  const blockFilter = status === "abnormal" || status === "change_detected" || status === "issues";
  console.debug("[dash-filter] filterGrouped", { status });
  const out = [];
  for (const entry of list) {
    const group = entry.group || {};
    const items = entry.items || [];
    totalEntities += items.length;
    const groupTagHit = q && searchIn === "tag" && tagsMatch(group.tags, q) && !blockFilter;
    const kept = items.filter((row) => {
      const item = row?.item ?? row;
      const d = row?.d || {};
      if (groupTagHit) return entityMatchesFilter(item, { ...filter, q: "" }, group, d);
      return entityMatchesFilter(item, filter, group, d);
    });
    matchedEntities += kept.length;
    if (kept.length > 0) out.push({ ...entry, items: kept });
  }
  return { grouped: out, matchedEntities, totalEntities, matchedGroups: out.length, totalGroups: list.length };
}

export function isFilterActive(filter = {}) {
  const status = filter.status || "all";
  const q = String(filter.q || "").trim();
  const tag = String(filter.tag || "").trim();
  return status !== "all" || q.length > 0 || tag.length > 0;
}
