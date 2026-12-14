/**
 * Link from the dashboard into Administration -> Notifications -> History, pre-filtered.
 * Pure: shares the admin.html URL model so the parameters cannot drift from what the page reads.
 */

import { toAdminSearch } from "../admin/adminNavModel.js";

/**
 * @param {{ status?: string, event_type?: string, reason_class?: string, hours?: number|null }} [filters]
 * @returns {string} e.g. "/admin.html?section=administration&tab=notifications&view=history&status=failed&hours=6"
 */
export function notificationHistoryHref(filters = {}) {
  const params = {};
  for (const key of ["status", "event_type", "reason_class"]) {
    if (filters[key]) params[key] = String(filters[key]);
  }
  const hours = Number(filters.hours);
  if (Number.isInteger(hours) && hours > 0) params.hours = String(hours);
  return `/admin.html${toAdminSearch({
    section: "administration",
    tab: "notifications",
    view: "history",
    params,
  })}`;
}
