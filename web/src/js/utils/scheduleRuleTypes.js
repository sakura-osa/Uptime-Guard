/**
 * Schedule rule types of Maintenance / DND (design 4.5). These are the names the backend stores; the legacy names
 * (`window`, `cron`) are still accepted when reading older data and are mapped here so the UI never shows them.
 */
export const TYPE_TIME_WINDOW = "time_window";
export const TYPE_CRON_WINDOW = "cron_window";

const LEGACY = { window: TYPE_TIME_WINDOW, cron: TYPE_CRON_WINDOW };

/** @param {unknown} type */
export function canonicalRuleType(type) {
  return LEGACY[/** @type {string} */ (type)] || type;
}
