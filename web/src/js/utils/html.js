/**
 * HTML / URL safety helpers. Pure, no DOM.
 */

export function escapeHTML(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

/**
 * Only allow http(s) URLs; everything else becomes "#".
 * @param {string} url
 */
export function safeURL(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.href;
    }
  } catch {
    /* invalid */
  }
  return "#";
}
