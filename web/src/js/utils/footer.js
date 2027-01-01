/**
 * Shared footer metadata and release-update helpers.
 *
 * Release metadata is cached between scheduled checks. Page navigation never
 * forces a GitHub request: the persisted policy decides when polling is due.
 */
import { t } from "../i18n.js";

const GITHUB_REPO = "sakura-osa/Uptime-Guard";
const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const CACHE_KEY = "UG_LatestRelease";
const CHECK_META_KEY = "UG_UpdateCheckMeta";
const LEGACY_LAST_ATTEMPT_KEY = "UG_LatestReleaseAttemptAt";
const PREFS_KEY = "UG_UpdatePreferences";
const DISMISSED_TOAST_KEY = "UG_UpdateToastDismissed";
const LEGACY_SKIPPED_TAG_KEY = "UG_UpdateSkippedTag";
const REMIND_AFTER_KEY = "UG_UpdateRemindAfter";
const TOAST_SHOWN_KEY = "UG_UpdateToastShownWindow";
const LEGACY_LAST_ERROR_KEY = "UG_LatestReleaseLastError";
const DEFAULT_INTERVAL_HOURS = 6;

let latestRelease = null;
let checkPromise = null;
let scheduledCheckTimer = null;
let reminderTimer = null;
let lastFooter = null;
let languageHooked = false;
let storageListenerInstalled = false;

function storageGet(storage, key) {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}
function storageSet(storage, key, value) {
  try { storage?.setItem(key, value); } catch { /* storage may be unavailable */ }
}
function readJson(key, fallback = null) {
  try { return JSON.parse(storageGet(globalThis.localStorage, key) || "null") || fallback; }
  catch { return fallback; }
}

function readCheckMeta() {
  const saved = readJson(CHECK_META_KEY, {});
  return {
    lastAttemptAt: Number(saved.lastAttemptAt || storageGet(globalThis.localStorage, LEGACY_LAST_ATTEMPT_KEY) || 0),
    lastSuccessAt: Number(saved.lastSuccessAt || 0),
    lastError: String(Object.hasOwn(saved, "lastError") ? saved.lastError : (storageGet(globalThis.localStorage, LEGACY_LAST_ERROR_KEY) || "")),
    frequency: saved.frequency || null,
  };
}

function writeCheckMeta(patch) {
  const current = readCheckMeta();
  storageSet(globalThis.localStorage, CHECK_META_KEY, JSON.stringify({ ...current, ...patch }));
}

export function getUpdatePreferences() {
  const saved = readJson(PREFS_KEY, {});
  const mode = saved.mode === "system" || saved.mode === "clock" ? saved.mode : "interval";
  const intervalUnit = saved.intervalUnit === "days" ? "days" : "hours";
  const intervalHours = Number(saved.intervalHours);
  const rawValue = Number(saved.intervalValue);
  const intervalValue = Number.isFinite(rawValue)
    ? Math.min(intervalUnit === "days" ? 30 : 168, Math.max(1, Math.round(rawValue)))
    : (intervalUnit === "days" ? 1 : (Number.isFinite(intervalHours) ? Math.min(168, Math.max(1, Math.round(intervalHours))) : DEFAULT_INTERVAL_HOURS));
  const clockTime = typeof saved.clockTime === "string" && /^\d{1,2}:\d{2}$/.test(saved.clockTime)
    ? saved.clockTime
    : "10:30";
  const clockPeriod = saved.clockPeriod === "week" || saved.clockPeriod === "month" ? saved.clockPeriod : "day";
  return {
    mode,
    intervalUnit,
    intervalValue,
    intervalHours: intervalUnit === "days" ? intervalValue * 24 : intervalValue,
    clockTime,
    clockPeriod,
    toastEnabled: saved.toastEnabled !== false,
  };
}

export function saveUpdatePreferences(prefs = {}) {
  const current = getUpdatePreferences();
  const mode = prefs.mode === "system" || prefs.mode === "clock" || prefs.mode === "interval"
    ? prefs.mode
    : current.mode;
  const intervalUnit = prefs.intervalUnit === "days" ? "days" : (prefs.intervalUnit === "hours" ? "hours" : current.intervalUnit);
  const maxValue = intervalUnit === "days" ? 30 : 168;
  const requestedValue = Number(prefs.intervalValue ?? (prefs.intervalHours != null ? Number(prefs.intervalHours) / (intervalUnit === "days" ? 24 : 1) : current.intervalValue));
  const intervalValue = Number.isFinite(requestedValue) ? Math.min(maxValue, Math.max(1, Math.round(requestedValue))) : current.intervalValue;
  const clockTime = typeof prefs.clockTime === "string" && /^\d{1,2}:\d{2}$/.test(prefs.clockTime)
    ? prefs.clockTime
    : current.clockTime;
  const clockPeriod = prefs.clockPeriod === "week" || prefs.clockPeriod === "month" || prefs.clockPeriod === "day"
    ? prefs.clockPeriod
    : current.clockPeriod;
  const next = {
    mode,
    intervalUnit,
    intervalValue,
    intervalHours: intervalUnit === "days" ? intervalValue * 24 : intervalValue,
    clockTime,
    clockPeriod,
    toastEnabled: prefs.toastEnabled !== false,
  };
  storageSet(globalThis.localStorage, PREFS_KEY, JSON.stringify(next));
  writeCheckMeta({
    frequency: {
      mode: next.mode,
      intervalUnit: next.intervalUnit,
      intervalValue: next.intervalValue,
      clockTime: next.clockTime,
      clockPeriod: next.clockPeriod,
    },
  });
  if (!next.toastEnabled && typeof document !== "undefined") {
    document.getElementById("ug-update-toast")?.remove();
  }
  scheduleNextCheck();
  return next;
}

/** Next wall-clock due time after `lastMs` for fixed-time mode. */
function nextClockDueAt(lastMs, timeStr, period) {
  const parts = String(timeStr || "10:30").split(":");
  const hh = Math.min(23, Math.max(0, Number(parts[0]) || 0));
  const mm = Math.min(59, Math.max(0, Number(parts[1]) || 0));
  const base = lastMs > 0 ? lastMs : 0;
  let d = new Date(base || Date.now());
  d.setSeconds(0, 0);
  d.setMilliseconds(0);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= base) {
    if (period === "week") d.setDate(d.getDate() + 7);
    else if (period === "month") d.setMonth(d.getMonth() + 1);
    else d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

function parseSemver(raw) {
  if (!raw || typeof raw !== "string") return null;
  const m = String(raw).trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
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
    const raw = storageGet(globalThis.localStorage, CACHE_KEY) || storageGet(globalThis.sessionStorage, CACHE_KEY);
    const obj = raw ? JSON.parse(raw) : null;
    return obj && obj.tag && obj.fetchedAt ? obj : null;
  } catch {
    return null;
  }
}

function writeCache(obj) {
  const value = JSON.stringify(obj);
  storageSet(globalThis.localStorage, CACHE_KEY, value);
  storageSet(globalThis.sessionStorage, CACHE_KEY, value);
}

function lastAttemptAt() {
  return readCheckMeta().lastAttemptAt;
}

function setLastAttemptAt(value) {
  writeCheckMeta({ lastAttemptAt: value, lastError: "" });
}

function scheduleNextCheck() {
  if (scheduledCheckTimer) clearTimeout(scheduledCheckTimer);
  scheduledCheckTimer = null;
  const prefs = getUpdatePreferences();
  if (typeof setTimeout !== "function") return;
  // System-only mode: no background timer; checks run when System Information opens or Check now.
  if (prefs.mode === "system") return;
  const dueAt = getNextUpdateCheckAt() || Date.now();
  const delay = Math.min(2_147_483_647, Math.max(0, dueAt - Date.now()));
  scheduledCheckTimer = setTimeout(async () => {
    scheduledCheckTimer = null;
    const release = await checkLatestRelease();
    handleReleaseKnown(release);
  }, delay);
  scheduledCheckTimer.unref?.();
}

function isCheckDue(options = {}, prefs) {
  if (options.force) return true;
  const last = lastAttemptAt();
  if (prefs.mode === "system") {
    // Background loads never poll; System Information passes source: "system".
    return options.source === "system";
  }
  if (prefs.mode === "clock") {
    return Date.now() >= nextClockDueAt(last, prefs.clockTime, prefs.clockPeriod);
  }
  return !last || Date.now() - last >= prefs.intervalHours * 60 * 60 * 1000;
}

/**
 * Check the GitHub release endpoint only when the configured policy is due.
 * `force: true` is reserved for the explicit Check now action.
 */
export function checkLatestRelease(options = {}) {
  const cached = latestRelease || readCache();
  if (cached) latestRelease = cached;
  const prefs = getUpdatePreferences();
  if (!isCheckDue(options, prefs)) {
    scheduleNextCheck();
    return Promise.resolve(cached);
  }
  if (checkPromise) return checkPromise;

  setLastAttemptAt(Date.now());
  checkPromise = fetch(LATEST_RELEASE_API, {
    headers: { Accept: "application/vnd.github+json" },
    credentials: "omit",
  })
    .then((response) => {
      if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
      return response.json();
    })
    .then((data) => {
      if (!data?.tag_name) throw new Error("GitHub did not return a latest release.");
      writeCheckMeta({ lastSuccessAt: Date.now(), lastError: "" });
      latestRelease = {
          tag: String(data.tag_name).replace(/^v/i, ""),
          name: data.name || data.tag_name,
          html_url: data.html_url || GITHUB_RELEASES_URL,
          fetchedAt: Date.now(),
        };
      writeCache(latestRelease);
      return latestRelease;
    })
    .catch((error) => {
      writeCheckMeta({ lastError: String(error?.message || "Release check failed") });
      return latestRelease;
    })
    .finally(() => {
      checkPromise = null;
      scheduleNextCheck();
    });
  return checkPromise;
}

export function getLatestReleaseSync() {
  return latestRelease || readCache();
}

export function getLastUpdateCheckAt() {
  const value = lastAttemptAt();
  return value > 0 ? value : null;
}

export function getLastUpdateCheckError() {
  return readCheckMeta().lastError;
}

export function getUpdateCheckMeta() {
  return readCheckMeta();
}

export function getNextUpdateCheckAt() {
  const prefs = getUpdatePreferences();
  const last = lastAttemptAt();
  if (prefs.mode === "system") return null;
  if (prefs.mode === "clock") return nextClockDueAt(last, prefs.clockTime, prefs.clockPeriod);
  return last ? last + prefs.intervalHours * 60 * 60 * 1000 : Date.now();
}

export function refreshUpdateUi() {
  handleReleaseKnown(getLatestReleaseSync());
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

function releaseUrl(release) {
  try {
    const url = new URL(release?.html_url || GITHUB_RELEASES_URL);
    return url.protocol === "https:" && url.hostname === "github.com" ? url.href : GITHUB_RELEASES_URL;
  } catch {
    return GITHUB_RELEASES_URL;
  }
}

export function getFooterVersionText(config = {}) {
  const version = config.version ? `V${config.version}` : "";
  const productionMode = config.production_mode ?? "";
  const buildTime = config.build_time ?? "";
  const dbMode = config.db_mode ?? "";
  const parts = [version, productionMode, buildTime, dbMode ? t("db: {{mode}}", { mode: dbMode }) : ""]
    .filter((part) => part !== "" && part != null);
  return parts.length ? parts.join(" - ") : t("Loading...");
}

export function getFooterVersionHtml(config = {}) {
  const text = getFooterVersionText(config);
  const latest = getLatestReleaseSync();
  const hasUpdate = !!(latest && config.version && isNewerVersion(config.version, latest.tag));
  if (!hasUpdate) return { text, html: escapeHtml(text), hasUpdate: false, latest: null };
  const title = t("New version {{version}} available", { version: latest.tag });
  const sup = `<a href="${escapeAttr(releaseUrl(latest))}" target="_blank" rel="noopener noreferrer" class="ug-update-hint no-underline hover:underline text-warning font-semibold ml-0.5" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}"><sup>↑</sup></a>`;
  const html = text.replace(/^(V[^\s-]+)/, (_, version) => `${escapeHtml(version)}${sup}`) || `${escapeHtml(text)}${sup}`;
  return { text, html, hasUpdate: true, latest };
}

function paintFooter() {
  if (!lastFooter) return false;
  const el = lastFooter.root.getElementById("version");
  if (!el) return false;
  const { html, text, hasUpdate } = getFooterVersionHtml(lastFooter.config);
  if (hasUpdate) el.innerHTML = html;
  else el.textContent = text;
  return true;
}

function showUpdateToast(release) {
  if (!release || typeof document === "undefined") return;
  const prefs = getUpdatePreferences();
  if (!prefs.toastEnabled) return;
  const dismissed = readJson(DISMISSED_TOAST_KEY, null);
  const legacyDismissedTag = storageGet(globalThis.localStorage, LEGACY_SKIPPED_TAG_KEY);
  if (dismissed?.tag === release.tag || legacyDismissedTag === release.tag) return;
  const reminder = readJson(REMIND_AFTER_KEY, {});
  if (reminder.tag === release.tag && Number(reminder.until) > Date.now()) return;
  const dueWindow = `${release.tag}:${release.fetchedAt}`;
  if (storageGet(globalThis.localStorage, TOAST_SHOWN_KEY) === dueWindow) return;

  const existing = document.getElementById("ug-update-toast");
  if (existing) existing.remove();
  const toast = document.createElement("section");
  toast.id = "ug-update-toast";
  toast.dataset.releaseTag = release.tag;
  toast.dataset.dueWindow = dueWindow;
  toast.className = "fixed bottom-4 right-4 z-[12000] w-[min(24rem,calc(100vw-2rem))] rounded-xl border border-warning/40 bg-base-100 p-4 shadow-xl";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.innerHTML = `
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <div class="font-semibold text-body">${escapeHtml(t("Update available: {{version}}", { version: release.tag }))}</div>
      </div>
      <button type="button" data-update-action="close" class="btn btn-ghost btn-xs btn-square" aria-label="${escapeAttr(t("Close"))}">×</button>
    </div>
    <div class="mt-3 flex flex-wrap items-center gap-2">
      <a class="btn btn-primary btn-sm" href="${escapeAttr(releaseUrl(release))}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("Release Notes"))}</a>
      <button type="button" data-update-action="skip" class="btn btn-ghost btn-sm">${escapeHtml(t("Skip this version"))}</button>
      <div class="dropdown dropdown-top">
        <button type="button" data-update-action="remind-menu" class="btn btn-ghost btn-sm">${escapeHtml(t("Remind later"))} ▾ 6 ${escapeHtml(t("hours"))}</button>
        <ul class="dropdown-content menu bg-base-100 rounded-box z-[12001] mb-1 w-36 border border-base-content/10 p-2 shadow-lg">
          <li><button type="button" data-update-remind="1">${escapeHtml(t("1 hour"))}</button></li>
          <li><button type="button" data-update-remind="6">${escapeHtml(t("6 hours"))}</button></li>
          <li><button type="button" data-update-remind="24">${escapeHtml(t("1 day"))}</button></li>
        </ul>
      </div>
    </div>`;
  document.body.append(toast);
  storageSet(globalThis.localStorage, TOAST_SHOWN_KEY, dueWindow);
  if (!storageListenerInstalled && typeof window !== "undefined") {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      const active = document.getElementById("ug-update-toast");
      if (!active) return;
      const tag = active.dataset.releaseTag;
      if (event.key === DISMISSED_TOAST_KEY && event.newValue) {
        try {
          const dismissed = JSON.parse(event.newValue);
          if (dismissed.tag === tag) active.remove();
        } catch { /* ignore malformed cross-tab data */ }
      }
      if (event.key === LEGACY_SKIPPED_TAG_KEY && event.newValue === tag) active.remove();
      if (event.key === TOAST_SHOWN_KEY && event.newValue?.startsWith(`${tag}:`)) active.remove();
      if (event.key === PREFS_KEY && event.newValue) {
        try {
          if (JSON.parse(event.newValue).toastEnabled === false) active.remove();
        } catch { /* ignore malformed cross-tab data */ }
      }
      if (event.key === REMIND_AFTER_KEY && event.newValue) {
        try {
          const reminder = JSON.parse(event.newValue);
          if (reminder.tag === tag) active.remove();
        } catch { /* ignore malformed cross-tab data */ }
      }
    });
  }

  toast.addEventListener("click", (event) => {
    const remind = event.target.closest("[data-update-remind]");
    if (remind) {
      const hours = Number(remind.dataset.updateRemind);
      storageSet(globalThis.localStorage, REMIND_AFTER_KEY, JSON.stringify({
        tag: release.tag,
        until: Date.now() + hours * 60 * 60 * 1000,
      }));
      storageSet(globalThis.localStorage, TOAST_SHOWN_KEY, "");
      toast.remove();
      if (reminderTimer) clearTimeout(reminderTimer);
      reminderTimer = setTimeout(() => {
        const current = getLatestReleaseSync();
        if (current?.tag === release.tag) showUpdateToast(current);
      }, hours * 60 * 60 * 1000);
      return;
    }
    const action = event.target.closest("[data-update-action]")?.dataset.updateAction;
    if (action === "skip") {
      storageSet(globalThis.localStorage, DISMISSED_TOAST_KEY, JSON.stringify({ tag: release.tag, dismissedAt: Date.now() }));
      toast.remove();
    } else if (action === "close") {
      toast.remove();
    } else if (action === "remind-menu") {
      toast.querySelector(".dropdown")?.classList.toggle("dropdown-open");
    }
  });
}

function handleReleaseKnown(release) {
  if (!release) return;
  paintFooter();
  if (lastFooter?.config?.version && isNewerVersion(lastFooter.config.version, release.tag)) {
    showUpdateToast(release);
  }
}

/**
 * Paint the footer from cache immediately, then perform a due check asynchronously.
 * Normal page navigation never bypasses the configured interval.
 */
export function applyFooterVersion(config = {}, root = typeof document !== "undefined" ? document : null) {
  if (!root) return false;
  lastFooter = { config, root };
  if (!languageHooked && typeof window !== "undefined") {
    languageHooked = true;
    window.addEventListener("ug:languagechange", paintFooter);
  }
  const ok = paintFooter();
  handleReleaseKnown(getLatestReleaseSync());
  checkLatestRelease().then(handleReleaseKnown);
  return ok;
}

export function getVersionUpdateSuperscript(currentVersion) {
  const latest = getLatestReleaseSync();
  if (!latest || !currentVersion || !isNewerVersion(currentVersion, latest.tag)) return "";
  const title = t("New version {{version}} available", { version: latest.tag });
  return `<a href="${escapeAttr(releaseUrl(latest))}" target="_blank" rel="noopener noreferrer" class="ug-update-hint no-underline hover:underline text-warning font-semibold ml-0.5" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}"><sup>↑</sup></a>`;
}

/** Caption displayed on its own line under System → Application → Version. */
export function getVersionUpdateCaption(currentVersion) {
  const latest = getLatestReleaseSync();
  if (!latest || !currentVersion || !isNewerVersion(currentVersion, latest.tag)) return "";
  const label = t("Update available — {{version}}", { version: latest.tag });
  return `<div class="mt-1 text-caption text-warning font-semibold"><a href="${escapeAttr(releaseUrl(latest))}" target="_blank" rel="noopener noreferrer" class="hover:underline">${escapeHtml(label)}</a></div>`;
}
