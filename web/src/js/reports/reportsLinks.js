/**
 * reportsLinks.js
 *
 * Pure URL builders for links that leave the Reports page.
 *
 * Notification History accepts deep-link parameters (HISTORY_PARAMS in
 * admin/adminNavModel.js): entity_id filters to one target, hours sets the
 * look-back window. Windows that are not one of the preset choices are added
 * as their own option by the history view, so any whole number of hours is
 * valid.
 */

const HOUR_MS = 60 * 60 * 1000;
const MAX_HOURS = 24 * 365;

/**
 * @param {{entityId: number|string, sinceMs?: number|null, nowMs?: number}} p
 *   `sinceMs` (an episode start, for example) widens the window just enough
 *   to include it (+1 h of slack); without it the history view's default
 *   window applies.
 * @returns {string}
 */
export function notificationHistoryUrl({ entityId, sinceMs = null, nowMs = Date.now() }) {
  const q = new URLSearchParams({
    section: "administration",
    tab: "notifications",
    view: "history",
    entity_id: String(entityId),
  });
  if (Number.isFinite(sinceMs)) {
    const hours = Math.ceil((nowMs - sinceMs) / HOUR_MS) + 1;
    q.set("hours", String(Math.min(MAX_HOURS, Math.max(1, hours))));
  }
  return `/admin.html?${q.toString()}`;
}
