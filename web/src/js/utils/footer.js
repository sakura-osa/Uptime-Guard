/**
 * Shared footer metadata and release-update helpers.
 *
 * Policy and GitHub fetches live on the server (ui.update_check*). This module
 * reads /api/v1/updates/status, paints footer/System UI, and keeps toast
 * skip/remind state in browser-local storage (constants.js).
 */
import { t } from "../i18n.js";
import { fetchWithApiAuth, getApiAuthToken } from "../api/apiAuth.js";
import { DEFAULT_API_BASE } from "../config/constants.js";
import {
  UPDATE_TOAST_DISMISSED_KEY,
  UPDATE_REMIND_AFTER_KEY,
  UPDATE_TOAST_SHOWN_KEY,
  UPDATE_LATEST_CACHE_KEY,
} from "../config/constants.js";

const GITHUB_REPO = "sakura-osa/Uptime-Guard";
/** Set from admin/system boot so we never fall back to the static web origin. */
let configuredApiBase = "";

export function setUpdateApiBase(base) {
  configuredApiBase = String(base || "").replace(/\/+$/, "");
}

const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;

let latestStatus = null;
let checkPromise = null;
let lastFooter = null;
let languageHooked = false;
let reminderTimer = null;

function storageGet(store, key) {
  try {
    return store?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function storageSet(store, key, value) {
  try {
    store?.setItem?.(key, value);
  } catch {
    /* ignore */
  }
}

function readJson(key, fallback) {
  try {
    return JSON.parse(storageGet(globalThis.localStorage, key) || "null") || fallback;
  } catch {
    return fallback;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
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

function apiBase() {
  if (configuredApiBase) return configuredApiBase;
  const cfg = globalThis.APP_CONFIG || {};
  // Same key as config.json / appConfig.js (not api_base / apiBase).
  const base = cfg.api_base_url || cfg.api_base || cfg.apiBase || DEFAULT_API_BASE || "";
  return String(base).replace(/\/+$/, "");
}

async function fetchJson(path, { method = "GET", body } = {}) {
  const base = apiBase();
  if (!base) {
    throw new Error("api_base_url is not configured");
  }
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const init = { method, headers: { Accept: "application/json" } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  // Shared auth helper (API token header / query) used by the rest of the admin UI.
  const resp = await fetchWithApiAuth(url, init, globalThis.fetch, getApiAuthToken);
  let parsed = null;
  if (typeof resp?.json === "function") {
    try {
      parsed = await resp.json();
    } catch {
      parsed = null;
    }
  } else if (typeof resp?.text === "function") {
    const text = await resp.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        const snip = text.slice(0, 80).replace(/\s+/g, " ");
        throw new Error(
          resp.ok
            ? `Update API returned non-JSON from ${url}: ${snip}`
            : `HTTP ${resp.status} from ${url}: ${snip}`,
        );
      }
    }
  }
  if (!resp.ok) {
    const detail = parsed?.detail || parsed?.message || `HTTP ${resp.status}`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return parsed;
}

function normalizeStatus(raw) {
  const policy = raw?.policy || {};
  const state = raw?.state || {};
  const latest = state.latest || {};
  return {
    current_version: String(raw?.current_version || ""),
    policy: {
      mode: policy.mode || "cron",
      cron: policy.cron || "0 2 * * *",
      interval_value: Number(policy.interval_value || 6),
      interval_unit: policy.interval_unit || "hours",
      clock_time: policy.clock_time || "10:30",
      clock_period: policy.clock_period || "day",
      toast_enabled: policy.toast_enabled !== false,
    },
    state: {
      last_attempt_at: Number(state.last_attempt_at || 0),
      last_error: String(state.last_error || ""),
      latest: {
        tag: String(latest.tag || ""),
        name: String(latest.name || ""),
        html_url: String(latest.html_url || ""),
        fetched_at: Number(latest.fetched_at || 0),
      },
    },
    update_available: !!raw?.update_available,
    next_due_at: raw?.next_due_at == null ? null : Number(raw.next_due_at),
  };
}

export function applyUpdateStatusSnapshot(raw, { notify = false, ignoreReminder = false } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const status = normalizeStatus(raw);
  cacheLatest(status);
  if (notify && !status.state.last_error) {
    const release = getLatestReleaseSync();
    if (ignoreReminder) clearUpdateReminder(release);
    handleReleaseKnown(release, { ignoreReminder });
  }
  return latestStatus;
}

function cacheLatest(status) {
  latestStatus = status;
  const latest = status?.state?.latest;
  if (latest?.tag) {
    storageSet(
      globalThis.localStorage,
      UPDATE_LATEST_CACHE_KEY,
      JSON.stringify({
        tag: latest.tag,
        name: latest.name,
        html_url: latest.html_url,
        fetchedAt: latest.fetched_at,
      }),
    );
  }
}

export function isNewerVersion(current, remote) {
  const parts = (v) => {
    const cleaned = String(v || "").trim().replace(/^[vV]/, "").split("+")[0].split("-")[0];
    const out = cleaned.split(".").map((p) => {
      const n = parseInt(p, 10);
      return Number.isFinite(n) ? n : 0;
    });
    while (out.length < 3) out.push(0);
    return out;
  };
  const a = parts(current);
  const b = parts(remote);
  for (let i = 0; i < 3; i += 1) {
    if (b[i] > a[i]) return true;
    if (b[i] < a[i]) return false;
  }
  return false;
}

export function getUpdatePreferences() {
  const p = latestStatus?.policy;
  if (p) {
    const hours = p.interval_unit === "days" ? p.interval_value * 24 : p.interval_value;
    return {
      mode: p.mode,
      cron: p.cron,
      intervalUnit: p.interval_unit,
      intervalValue: p.interval_value,
      intervalHours: hours,
      clockTime: p.clock_time,
      clockPeriod: p.clock_period,
      toastEnabled: p.toast_enabled,
    };
  }
  return {
    mode: "cron",
    cron: "0 2 * * *",
    intervalUnit: "hours",
    intervalValue: 6,
    intervalHours: 6,
    clockTime: "10:30",
    clockPeriod: "day",
    toastEnabled: true,
  };
}

export function saveUpdatePreferences() {
  return getUpdatePreferences();
}

export function getLatestReleaseSync() {
  const latest = latestStatus?.state?.latest;
  if (latest?.tag) {
    return {
      tag: latest.tag,
      name: latest.name,
      html_url: latest.html_url,
      fetchedAt: latest.fetched_at,
    };
  }
  const cached = readJson(UPDATE_LATEST_CACHE_KEY, null);
  if (cached?.tag) {
    return {
      tag: cached.tag,
      name: cached.name || cached.tag,
      html_url: cached.html_url || "",
      fetchedAt: cached.fetchedAt || 0,
    };
  }
  return null;
}

export function getLastUpdateCheckAt() {
  return Number(latestStatus?.state?.last_attempt_at || 0) || 0;
}

export function getLastUpdateCheckError() {
  return String(latestStatus?.state?.last_error || "");
}

export function getUpdateCheckMeta() {
  const prefs = getUpdatePreferences();
  return {
    lastAttemptAt: getLastUpdateCheckAt(),
    lastError: getLastUpdateCheckError(),
    frequency: {
      mode: prefs.mode,
      cron: prefs.cron,
      intervalUnit: prefs.intervalUnit,
      intervalValue: prefs.intervalValue,
      clockTime: prefs.clockTime,
      clockPeriod: prefs.clockPeriod,
    },
  };
}

export function getNextUpdateCheckAt() {
  const v = latestStatus?.next_due_at;
  return v == null ? null : Number(v);
}

export async function refreshUpdateStatus() {
  try {
    const raw = await fetchJson("/api/v1/updates/status");
    cacheLatest(normalizeStatus(raw));
  } catch (err) {
    // Tests / offline / older backends: keep local cache, do not throw.
    console.warn("update status refresh failed", err);
  }
  return latestStatus;
}

export function checkLatestRelease(options = {}) {
  if (checkPromise) return checkPromise;
  checkPromise = (async () => {
    try {
      if (options.force || options.source === "manual" || options.source === "system") {
        try {
          // GET matches /api/v1/checkers/* manual recheck style (avoids proxies that block POST).
          const raw = await fetchJson(
            `/api/v1/updates/check?force=${options.force !== false ? "true" : "false"}&source=${encodeURIComponent(options.source || "manual")}`,
          );
          const status = normalizeStatus(raw);
          cacheLatest(status);
          if (!status.state.last_error) {
            const release = getLatestReleaseSync();
            if (options.source === "manual") clearUpdateReminder(release);
            handleReleaseKnown(release, { ignoreReminder: options.source === "manual" });
          }
        } catch (err) {
          console.warn("update check failed", err);
        }
      } else {
        await refreshUpdateStatus();
      }
      return getLatestReleaseSync();
    } finally {
      checkPromise = null;
    }
  })();
  return checkPromise;
}

function shouldShowToast(release, prefs) {
  if (!prefs?.toastEnabled) return false;
  if (!release?.tag) return false;
  const dismissed = readJson(UPDATE_TOAST_DISMISSED_KEY, null);
  if (dismissed?.tag === release.tag) return false;
  const reminder = readJson(UPDATE_REMIND_AFTER_KEY, null);
  if (reminder?.tag === release.tag && Number(reminder.until) > Date.now()) return false;
  return true;
}

function scheduleReminderToast(release, until) {
  if (reminderTimer !== null) clearTimeout(reminderTimer);
  const delay = Math.max(0, until - Date.now());
  reminderTimer = setTimeout(() => {
    reminderTimer = null;
    if (Date.now() < until) {
      scheduleReminderToast(release, until);
      return;
    }
    const latest = getLatestReleaseSync();
    if (latest?.tag === release.tag) handleReleaseKnown(latest);
  }, Math.min(delay, 2_147_483_647));
  reminderTimer?.unref?.();
}

function clearUpdateReminder(release) {
  const reminder = readJson(UPDATE_REMIND_AFTER_KEY, null);
  if (!release?.tag || reminder?.tag !== release.tag) return;
  storageSet(globalThis.localStorage, UPDATE_REMIND_AFTER_KEY, "");
  if (reminderTimer !== null) {
    clearTimeout(reminderTimer);
    reminderTimer = null;
  }
}

function showUpdateToast(release, { ignoreReminder = false } = {}) {
  if (!release || typeof document === "undefined") return;
  const prefs = getUpdatePreferences();
  if (!prefs?.toastEnabled) return;
  if (!ignoreReminder) {
    const reminder = readJson(UPDATE_REMIND_AFTER_KEY, null);
    if (reminder?.tag === release.tag && Number(reminder.until) > Date.now()) {
      scheduleReminderToast(release, Number(reminder.until));
      return;
    }
  }
  if (!shouldShowToast(release, prefs)) return;
  const dueWindow = `${release.tag}:${release.fetchedAt || 0}`;
  if (storageGet(globalThis.localStorage, UPDATE_TOAST_SHOWN_KEY) === dueWindow) return;
  storageSet(globalThis.localStorage, UPDATE_TOAST_SHOWN_KEY, dueWindow);

  const existing = document.getElementById("ug-update-toast");
  if (existing) existing.remove();

  const root = document.createElement("div");
  root.id = "ug-update-toast";
  root.className = "toast toast-end toast-bottom z-50";
  root.dataset.releaseTag = release.tag;
  root.setAttribute("role", "status");
  root.setAttribute("aria-live", "polite");
  root.innerHTML = `
    <div class="alert alert-info max-w-md shadow-lg text-body">
      <div class="flex w-full items-start gap-3">
        <div class="flex min-w-0 flex-1 flex-col gap-2">
          <span class="font-medium">${escapeHtml(t("Update available: {{version}}", { version: release.tag }))}</span>
          <div class="flex flex-wrap items-center gap-2">
            <a class="btn btn-sm btn-primary" href="${escapeAttr(releaseUrl(release))}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("Release Notes"))}</a>
            <button type="button" class="btn btn-sm btn-ghost text-info-content hover:bg-info-content hover:text-info focus-visible:bg-info-content focus-visible:text-info" data-update-action="skip">${escapeHtml(t("Skip this version"))}</button>
            <div class="dropdown dropdown-top">
              <button type="button" tabindex="0" class="btn btn-sm btn-ghost text-info-content hover:bg-info-content hover:text-info focus-visible:bg-info-content focus-visible:text-info" data-update-action="remind-menu">${escapeHtml(t("Remind later"))}</button>
              <ul tabindex="0" class="dropdown-content menu rounded-box z-10 w-56 border border-base-300 bg-base-100 p-2 text-base-content shadow-lg">
              <li><button type="button" data-update-action="remind" data-hours="6">6 ${escapeHtml(t("hours"))}</button></li>
              <li><button type="button" data-update-action="remind" data-hours="12">12 ${escapeHtml(t("hours"))}</button></li>
              <li><button type="button" data-update-action="remind" data-hours="24">24 ${escapeHtml(t("hours"))}</button></li>
                <li class="menu-title">${escapeHtml(t("Custom hours"))}</li>
                <li class="px-2 py-1">
                  <input type="number" min="1" step="1" inputmode="numeric" data-update-hours
                    class="input input-bordered input-sm w-full bg-base-100 text-base-content"
                    aria-label="${escapeAttr(t("Reminder hours"))}" placeholder="${escapeAttr(t("hours"))}" />
                  <span class="mt-1 hidden text-caption text-error" data-update-reminder-error role="alert"></span>
                </li>
                <li><button type="button" data-update-action="remind-custom">${escapeHtml(t("Remind me"))}</button></li>
              </ul>
            </div>
          </div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm btn-square shrink-0 text-info-content hover:bg-info-content hover:text-info focus-visible:bg-info-content focus-visible:text-info"
          data-update-action="close" aria-label="${escapeAttr(t("Close"))}" title="${escapeAttr(t("Close"))}">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round"><path d="m18 6-12 12M6 6l12 12"/></svg>
        </button>
      </div>
    </div>`;
  root.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-update-action]");
    if (!btn) return;
    const action = btn.dataset.updateAction;
    if (action === "skip") {
      storageSet(
        globalThis.localStorage,
        UPDATE_TOAST_DISMISSED_KEY,
        JSON.stringify({ tag: release.tag, dismissedAt: Date.now() }),
      );
      root.remove();
    } else if (action === "close") {
      root.remove();
    } else if (action === "remind" || action === "remind-custom") {
      const hours = action === "remind-custom"
        ? Number(root.querySelector("[data-update-hours]")?.value)
        : Number(btn.dataset.hours);
      const reminderError = root.querySelector("[data-update-reminder-error]");
      if (!Number.isSafeInteger(hours) || hours < 1) {
        const input = root.querySelector("[data-update-hours]");
        if (input) {
          input.classList.add("input-error");
          input.setAttribute("aria-invalid", "true");
          input.focus();
        }
        if (reminderError) {
          reminderError.textContent = t("Enter a whole number greater than 0.");
          reminderError.classList.remove("hidden");
        }
        return;
      }
      const until = Date.now() + hours * 3600 * 1000;
      if (!Number.isFinite(until)) return;
      storageSet(
        globalThis.localStorage,
        UPDATE_REMIND_AFTER_KEY,
        JSON.stringify({ tag: release.tag, hours, until }),
      );
      storageSet(globalThis.localStorage, UPDATE_TOAST_SHOWN_KEY, "");
      root.remove();
      scheduleReminderToast(release, until);
    }
  });
  root.addEventListener("input", (ev) => {
    if (!ev.target.matches("[data-update-hours]")) return;
    ev.target.classList.remove("input-error");
    ev.target.removeAttribute("aria-invalid");
    const reminderError = root.querySelector("[data-update-reminder-error]");
    if (reminderError) {
      reminderError.textContent = "";
      reminderError.classList.add("hidden");
    }
  });
  document.body.append(root);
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

export function getFooterVersionHtml(config = {}) {
  const text = getFooterVersionText(config);
  const latest = getLatestReleaseSync();
  const hasUpdate = !!(latest && config.version && isNewerVersion(config.version, latest.tag));
  if (!hasUpdate) return { text, html: escapeHtml(text), hasUpdate: false, latest: null };
  const title = t("New version {{version}} available", { version: latest.tag });
  const sup = `<a href="${escapeAttr(releaseUrl(latest))}" target="_blank" rel="noopener noreferrer" class="ug-update-hint no-underline hover:underline text-warning font-semibold ml-0.5" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}"><sup>↑</sup></a>`;
  const html = text.replace(/^(V[^\s-]+)/, (_, ver) => `${escapeHtml(ver)}${sup}`) || `${escapeHtml(text)}${sup}`;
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

function handleReleaseKnown(release, { ignoreReminder = false } = {}) {
  if (!release) return;
  paintFooter();
  if (lastFooter?.config?.version && isNewerVersion(lastFooter.config.version, release.tag)) {
    showUpdateToast(release, { ignoreReminder });
  }
}

export function refreshUpdateUi() {
  paintFooter();
}

export function applyFooterVersion(config = {}, root = typeof document !== "undefined" ? document : null) {
  if (!root) return false;
  lastFooter = { config, root };
  if (!languageHooked && typeof window !== "undefined") {
    languageHooked = true;
    window.addEventListener("ug:languagechange", paintFooter);
  }
  const ok = paintFooter();
  handleReleaseKnown(getLatestReleaseSync());
  // Soft: never reject — tests and offline hosts must not break page start.
  checkLatestRelease().then(handleReleaseKnown).catch(() => {});
  return ok;
}

export function getVersionUpdateSuperscript(currentVersion) {
  const latest = getLatestReleaseSync();
  if (!latest || !currentVersion || !isNewerVersion(currentVersion, latest.tag)) return "";
  const title = t("New version {{version}} available", { version: latest.tag });
  return `<a href="${escapeAttr(releaseUrl(latest))}" target="_blank" rel="noopener noreferrer" class="ug-update-hint no-underline hover:underline text-warning font-semibold ml-0.5" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}"><sup>↑</sup></a>`;
}

export function getVersionUpdateCaption(currentVersion) {
  const latest = getLatestReleaseSync();
  if (!latest || !currentVersion || !isNewerVersion(currentVersion, latest.tag)) return "";
  const label = t("Update available — {{version}}", { version: latest.tag });
  return `<div class="mt-1 text-caption text-warning font-semibold"><a href="${escapeAttr(releaseUrl(latest))}" target="_blank" rel="noopener noreferrer" class="hover:underline">${escapeHtml(label)}</a></div>`;
}

export async function initUpdateChecks(config = {}) {
  await refreshUpdateStatus();
  applyFooterVersion(config);
}
