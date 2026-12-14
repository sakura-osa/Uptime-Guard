/**
 * time.js
 *
 * Time formatting helpers. Pure.
 */

import { t } from "../i18n.js";

/**
 * Format an ISO-ish time string in Asia/Shanghai (zh-CN).
 *
 * @param {string} timeStr
 * @returns {string}
 */
export function formatShanghaiTime(timeStr) {
  if (!timeStr) {
    return "Unknown";
  }

  try {
    const date =
      new Date(timeStr);

    if (Number.isNaN(date.getTime())) {
      return String(timeStr);
    }

    return date.toLocaleString(
      "zh-CN",
      {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      },
    );
  } catch {
    return String(timeStr);
  }
}

/**
 * Format the configured dashboard timespan.
 *
 * IMPORTANT:
 *
 * This function receives the configured timespan directly.
 * It MUST NOT inspect status blocks or calculate a span from
 * the first/last returned data point.
 *
 * @param {number|string|null|undefined} timespanHours
 * @returns {string}
 */
export function getTimeSpanLabel(
  timespanHours,
) {
  const hours =
    Number(timespanHours);

  if (
    !Number.isFinite(hours) ||
    hours <= 0
  ) {
    return "6h";
  }

  return t("{{n}}h", { n: hours });
}