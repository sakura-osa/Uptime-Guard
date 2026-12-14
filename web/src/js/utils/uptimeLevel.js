/**
 * Single source of truth for "what uptime % counts as good/ok/bad" —
 * shared by components/AggregateRow.js's uptime badge and
 * reports/reportsCharts.js's availability bar chart, so the two can't
 * silently drift to different thresholds for the same concept.
 *
 * Returns a semantic key, not a CSS class string, since each consumer
 * maps it to a different class family (bg-* for a badge, fill-* for an
 * SVG bar).
 *
 * @param {number} uptimePct
 * @returns {"success"|"warning"|"error"}
 */
export function uptimeLevel(uptimePct) {
  if (uptimePct >= 95) return "success";
  if (uptimePct >= 80) return "warning";
  return "error";
}
