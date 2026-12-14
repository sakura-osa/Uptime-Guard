/**
 * Shared footer metadata helpers.
 *
 * Centralizes the version string used across dashboard/admin/reports pages so
 * they stay visually consistent without duplicating the formatting logic.
 */

import { t } from "../i18n.js";

export function getFooterVersionText(config = {}) {
    const version = config.version ? `V${config.version}` : "";
    const productionMode = config.production_mode ?? "";
    const buildTime = config.build_time ?? "";
    const dbMode = config.db_mode ?? "";

    const parts = [
        version,
        productionMode,
        buildTime,
        dbMode ? t("db: {{mode}}", { mode: dbMode }) : "",
    ].filter((part) => part !== "" && part != null);

    return parts.length ? parts.join(" - ") : t("Loading...");
}

let lastFooter = null; // { config, root } of the most recent applyFooterVersion()
let languageHooked = false;

function paintFooter() {
    if (!lastFooter) return false;
    const el = lastFooter.root.getElementById("version");
    if (!el) return false;
    el.textContent = getFooterVersionText(lastFooter.config);
    return true;
}

/**
 * Writes the footer text and keeps it in sync with the UI language: the text contains
 * translated parts ("db: …", "Loading..."), so it is repainted on every language change
 * instead of staying in the language of the last hard refresh.
 */
export function applyFooterVersion(config = {}, root = typeof document !== "undefined" ? document : null) {
    if (!root) return false;
    lastFooter = { config, root };
    if (!languageHooked && typeof window !== "undefined") {
        languageHooked = true;
        window.addEventListener("ug:languagechange", paintFooter);
    }
    return paintFooter();
}
