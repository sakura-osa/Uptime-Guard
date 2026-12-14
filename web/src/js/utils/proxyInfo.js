/**
 * The "Proxy: ..." line shown in the target-name info tooltip
 * (AggregateRow.js) — separate from blockDetails.js because it's derived
 * from the entity/settings, not from a status block.
 */

import { PROXY_CAPABLE_CHECK_TYPES } from "../config/constants.js";
import { findProxyById, findDefaultProxy } from "../state/proxyDirectory.js";

import { t } from "../i18n.js";
/**
 * @param {{proxy_mode?: string, proxy_id?: string|null}} item - entity dict
 * @param {string} checkType
 * @returns {string} always non-empty — one line, no trailing newline
 */
export function buildProxyDetailLine(item, checkType) {
  const type = String(checkType || "").toUpperCase();

  if (!PROXY_CAPABLE_CHECK_TYPES.has(type)) {
    return t("Proxy: not supported for {{type}}", { type });
  }

  const mode = String(item?.proxy_mode || "off").toLowerCase();

  const labelOf = (proxy) => {
    const name = String(proxy?.name || "").trim();
    if (name) return name;
    try {
      return new URL(String(proxy?.url || "")).host || String(proxy?.url || t("Unnamed proxy"));
    } catch (_) {
      return String(proxy?.url || t("Unnamed proxy"));
    }
  };

  if (mode === "custom") {
    const p = findProxyById(item?.proxy_id);
    if (!p) return t("Proxy: (configured proxy not found: {{id}})", { id: item?.proxy_id });
    return t("Proxy: {{name}} ({{url}})", { name: labelOf(p), url: p.url });
  }

  // Legacy/API-only mode — this UI's own entity form only ever writes
  // off/custom (see QuickEditModal.js), but the field can still hold
  // "default" for a row created directly via the API.
  if (mode === "default") {
    const p = findDefaultProxy();
    return p
      ? t("Proxy: {{name}} ({{url}}) [default]", { name: labelOf(p), url: p.url })
      : t("Proxy: default (no default proxy configured)");
  }

  return t("Proxy: No Proxy");
}
