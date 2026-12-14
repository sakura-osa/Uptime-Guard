/**
 * reportsDefaults.js
 *
 * Pure defaults for the Reports page (no DOM, no network).
 *
 * Initial metric (design: reports_target_summary_design.md, R13): the page
 * opens on Latency, because the summary above the view already carries the
 * headline uptime numbers and the chart then shows something new, with the
 * outage periods shaded. Exceptions:
 *   - CHANGE_DETECTION targets open on Changes (latency says little there);
 *   - a target with no latency data at all falls back to Availability once,
 *     so the first view is never an empty chart (the view applies that using
 *     isLatencySeriesEmpty below);
 *   - an explicit, valid `metric` in the URL always wins.
 * The dashboard modal does not use this and keeps its own default.
 */

export const REPORT_METRICS = Object.freeze(["availability", "latency", "changes"]);

/**
 * @param {{urlMetric?: unknown, checkType?: string|null}} p
 * @returns {{metric: "availability"|"latency"|"changes", auto: boolean}}
 *   `auto` is true only for the default Latency choice, which may still fall
 *   back to Availability when the series turns out to be empty.
 */
export function resolveInitialMetric({ urlMetric, checkType } = {}) {
  if (REPORT_METRICS.includes(urlMetric)) return { metric: urlMetric, auto: false };
  if (checkType === "CHANGE_DETECTION") return { metric: "changes", auto: false };
  return { metric: "latency", auto: true };
}

/**
 * True when a latency series has nothing to draw: no points, or no point
 * with a finite average or last value.
 * @param {{avg?: number|null, last?: number|null}[]|null|undefined} points
 */
export function isLatencySeriesEmpty(points) {
  return !(points || []).some((p) => p && (Number.isFinite(p.avg) || Number.isFinite(p.last)));
}
