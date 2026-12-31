/**
 * Shared footer metadata helpers.
 *
 * Centralizes the version string used across dashboard/admin/reports pages so
 * they stay visually consistent without duplicating the formatting logic.
 *
 * Also checks GitHub for a newer release and, when one exists, appends a small
 * superscript marker on the version text (footer + System → Overview → Application).
 */

import { t } from "../i18n.js";

const GITHUB_REPO = "sakura-osa/Uptime-Guard";
const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const CACHE_KEY = "UG_LatestRelease";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

/** @type {{ tag: string, name: string, html_url: string, fetchedAt: number } | null} */
let latestRelease = null;
let checkStarted = false;
/** @type {Set<() => void>} */
const updateListeners = new Set();

function parseSemver(raw) {
  if (!raw || typeof raw !== "string") return null;
  const m = String(raw).trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when remote is strictly newer than current (semver major.minor.patch). */
export function isNewerVersion(current, remote) {
  const a = parseSemver(current);
  const b = parseSemver(remote);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (b[i] > a[i]) return true;
    if (b[i] < a[i]) return false;
  }
  return false;
}

function readCache() {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY) || localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !obj.tag || !obj.fetchedAt) return null;
    if (Date.now() - obj.fetchedAt > CACHE_TTL_MS) return null;
    return obj;
  } catch {
    return null;
  }
}

function writeCache(obj) {
  try {
    const s = JSON.stringify(obj);
    sessionStorage.setItem(CACHE_KEY, s);
    localStorage.setItem(CACHE_KEY, s);
  } catch {
    /* ignore quota */
  }
}

/**
 * Fetch latest GitHub release (cached). Resolves to release info or null.
 * Safe to call many times; only one in-flight request.
 */
export function checkLatestRelease() {
  if (latestRelease) return Promise.resolve(latestRelease);
  const cached = readCache();
  if (cached) {
    latestRelease = cached;
    return Promise.resolve(latestRelease);
  }
  if (checkStarted) {
    return new Promise((resolve) => {
      const wait = () => {
        updateListeners.delete(wait);
        resolve(latestRelease);
      };
      updateListeners.add(wait);
      // also resolve after timeout so callers never hang
      setTimeout(() => resolve(latestRelease), 8000);
    });
  }
  checkStarted = true;
  return fetch(LATEST_RELEASE_API, {
    headers: { Accept: "application/vnd.github+json" },
    // avoid sending cookies; public API
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && data.tag_name) {
        latestRelease = {
          tag: String(data.tag_name).replace(/^v/i, ""),
          name: data.name || data.tag_name,
          html_url: data.html_url || GITHUB_RELEASES_URL,
          fetchedAt: Date.now(),
        };
        writeCache(latestRelease);
      }
      return latestRelease;
    })
    .catch(() => null)
    .finally(() => {
      for (const cb of [...updateListeners]) {
        try {
          cb();
        } catch {
          /* ignore */
        }
      }
      updateListeners.clear();
    });
}

export function getLatestReleaseSync() {
  return latestRelease || readCache();
}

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

/**
 * Build HTML for the version span: plain text plus optional update superscript.
 * @returns {{ text: string, html: string, hasUpdate: boolean, latest: object|null }}
 */
export function getFooterVersionHtml(config = {}) {
  const text = getFooterVersionText(config);
  const current = config.version || "";
  const latest = getLatestReleaseSync();
  const hasUpdate = !!(latest && current && isNewerVersion(current, latest.tag));
  if (!hasUpdate) {
    return { text, html: escapeHtml(text), hasUpdate: false, latest: null };
  }
  const title = t("New version {{version}} available", { version: latest.tag });
  const sup = `<a href="${escapeAttr(latest.html_url || GITHUB_RELEASES_URL)}" target="_blank" rel="noopener noreferrer" class="ug-update-hint no-underline hover:underline text-warning font-semibold ml-0.5" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}"><sup>↑</sup></a>`;
  // Only decorate the leading Vversion token so the rest of the footer stays plain.
  const html = text.replace(/^(V[^\s-]+)/, (_, v) => `${escapeHtml(v)}${sup}`) || escapeHtml(text) + sup;
  return { text, html, hasUpdate: true, latest };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

let lastFooter = null; // { config, root } of the most recent applyFooterVersion()
let languageHooked = false;

function paintFooter() {
  if (!lastFooter) return false;
  const el = lastFooter.root.getElementById("version");
  if (!el) return false;
  const { html, text, hasUpdate } = getFooterVersionHtml(lastFooter.config);
  if (hasUpdate) {
    el.innerHTML = html;
  } else {
    el.textContent = text;
  }
  return true;
}

/**
 * Writes the footer text and keeps it in sync with the UI language: the text contains
 * translated parts ("db: …", "Loading..."), so it is repainted on every language change
 * instead of staying in the language of the last hard refresh.
 *
 * Also kicks off a background GitHub release check; when a newer version is found the
 * version number gets a superscript ↑ linking to the release page.
 */
export function applyFooterVersion(config = {}, root = typeof document !== "undefined" ? document : null) {
  if (!root) return false;
  lastFooter = { config, root };
  if (!languageHooked && typeof window !== "undefined") {
    languageHooked = true;
    window.addEventListener("ug:languagechange", paintFooter);
  }
  const ok = paintFooter();
  // Async update check — re-paint when result arrives
  checkLatestRelease().then((rel) => {
    if (rel && lastFooter) paintFooter();
  });
  return ok;
}

/**
 * HTML fragment for System → Overview → Application → Version row when an update exists.
 * Returns empty string when no update or version unknown.
 */
export function getVersionUpdateSuperscript(currentVersion) {
  const latest = getLatestReleaseSync();
  if (!latest || !currentVersion || !isNewerVersion(currentVersion, latest.tag)) return "";
  const title = t("New version {{version}} available", { version: latest.tag });
  return `<a href="${escapeAttr(latest.html_url || GITHUB_RELEASES_URL)}" target="_blank" rel="noopener noreferrer" class="ug-update-hint no-underline hover:underline text-warning font-semibold ml-0.5" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}"><sup>↑</sup></a>`;
}
