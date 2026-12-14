/**
 * Pure formatting helpers for the System Information page. No DOM, no globals: `t` and `locale`
 * are passed in, so the same code renders the translated UI and the English support bundle.
 */

/** 93784 -> "1d 2h 3m" (at most three units, never an empty string). */
export function formatDuration(totalSeconds, t) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds)));
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 60) return t("{{n}}s", { n: seconds });
  const parts = [];
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) parts.push(t("{{n}}d", { n: days }));
  if (hours) parts.push(t("{{n}}h", { n: hours }));
  if (minutes || !parts.length) parts.push(t("{{n}}m", { n: minutes }));
  return parts.join(" ");
}

/** Elapsed time as "3m ago" / "2h 5m ago". */
export function formatAge(seconds, t) {
  return t("{{duration}} ago", { duration: formatDuration(seconds, t) });
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatBytes(bytes, locale) {
  let value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "—";
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : 1;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value)} ${BYTE_UNITS[unit]}`;
}

export function formatNumber(value, locale) {
  const n = Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat(locale).format(n) : "—";
}

/** ISO timestamp -> localized date and time (browser time zone). The raw ISO value is kept for tooltips. */
export function formatDateTime(iso, locale) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(date);
}

export function formatTime(date, locale) {
  return new Intl.DateTimeFormat(locale, { timeStyle: "medium" }).format(date);
}

/** "+0800" -> "UTC+08:00" */
export function formatUtcOffset(offset) {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(String(offset ?? ""));
  return m ? `UTC${m[1]}${m[2]}:${m[3]}` : "";
}

/** Escape text for innerHTML. */
export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
