/**
 * reportsLegendMask.js
 *
 * The Reports charts' legend toggles (which series and status bands are
 * shown) are remembered as one short bitmask string per chart, e.g. the
 * latency chart's "111101": character i is "1" (shown) or "0" (hidden) for
 * the i-th key of that chart's layout below.
 *
 *   latency       avg, min, peak, abnormal, maintenance, paused   (6 chars)
 *   availability  abnormal, maintenance, paused                    (3 chars)
 *
 * The order is part of the stored format: a new legend item must be APPENDED
 * to a layout, never inserted. Masks shorter than the layout (stored before
 * an item was appended) simply leave the new items at their default, and
 * extra or garbled characters are ignored, so an old or hand-edited value
 * can never break a chart.
 *
 * Pure module: no DOM, no storage.
 */

import { STATUS } from "../config/constants.js";

export const LEGEND_LAYOUTS = Object.freeze({
  latency: Object.freeze([
    "series-avg",
    "series-min",
    "series-peak",
    `status-${STATUS.ABNORMAL}`,
    `status-${STATUS.MAINTENANCE}`,
    `status-${STATUS.PAUSED}`,
  ]),
  availability: Object.freeze([
    `status-${STATUS.ABNORMAL}`,
    `status-${STATUS.MAINTENANCE}`,
    `status-${STATUS.PAUSED}`,
  ]),
});

export const LEGEND_KINDS = Object.freeze(Object.keys(LEGEND_LAYOUTS));

/** @param {string} kind @returns {string} everything shown, e.g. "111111" */
export function defaultLegendMask(kind) {
  return "1".repeat(LEGEND_LAYOUTS[kind]?.length ?? 0);
}

/**
 * Visibility per legend key for a chart kind.
 *
 * @param {string} kind - "latency" | "availability"
 * @param {unknown} mask - stored mask, or anything else (null, garbage)
 * @param {(key: string) => boolean} [defaultFor] - for keys the mask does not cover
 * @returns {Record<string, boolean>} one entry per key of the layout
 */
export function decodeLegendMask(kind, mask, defaultFor = () => true) {
  const layout = LEGEND_LAYOUTS[kind] || [];
  const text = typeof mask === "string" ? mask : "";
  const out = {};
  layout.forEach((key, i) => {
    const ch = text[i];
    out[key] = ch === "0" ? false : ch === "1" ? true : defaultFor(key);
  });
  return out;
}

/**
 * @param {string} kind
 * @param {Record<string, boolean>} visible - missing keys count as shown
 * @returns {string}
 */
export function encodeLegendMask(kind, visible) {
  return (LEGEND_LAYOUTS[kind] || []).map((key) => (visible?.[key] === false ? "0" : "1")).join("");
}

/** The mask after turning one key on or off; unknown keys leave it unchanged. */
export function withLegendKey(kind, mask, key, shown, defaultFor = () => true) {
  if (!(LEGEND_LAYOUTS[kind] || []).includes(key)) return encodeLegendMask(kind, decodeLegendMask(kind, mask, defaultFor));
  const visible = decodeLegendMask(kind, mask, defaultFor);
  visible[key] = !!shown;
  return encodeLegendMask(kind, visible);
}
