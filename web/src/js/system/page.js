/**
 * System Information page controller.
 *
 * Everything the user sees is derived from one `state` object by `render()`, and `render()` runs again
 * on every language change. Nothing is written to the DOM once and left behind - that was the cause of
 * the page not following the language (and of "Loading system information…" coming back after a switch:
 * the status element carried a data-i18n attribute that the DOM translation layer re-applied).
 */
import { esc, formatTime } from "./format.js";
import { TABS, buildView, describeIssue, renderLabel, renderValue, summaryTitle, toDiagnosticsMarkdown } from "./model.js";
import { checkLatestRelease, getVersionUpdateCaption } from "../utils/footer.js";
import { buildServicesView, renderServicesHtml } from "./services.js";
import { renderSystemLogs, stopSystemLogs } from "./logs.js";

const TONE_CLASS = { ok: "text-success", warn: "text-warning", error: "text-error" };
const ALERT_CLASS = { ok: "alert-success", warning: "alert-warning", error: "alert-error" };
const LEVEL_MARK = { error: "✕", warning: "!", info: "i" };

/** Distinguish "wrong address", "server error" and "newer UI than API" instead of one generic message. */
export function classifyReport(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "invalid_response";
  if (data.overview && typeof data.overview === "object") return "ok";
  if (data.application || data.deployment) return "outdated_api"; // schema 1: the API predates this UI
  return "invalid_response";
}

export function describeError(error, t, apiBase) {
  if (error?.code === "invalid_response") return t("The response was not a system information report. Check that the API address is correct.");
  if (error?.code === "outdated_api") return t("The API is older than this web UI and returned an outdated report. Update the backend image.");
  if (error?.status) return t("The server answered with HTTP {{status}}.", { status: error.status });
  if (error?.name === "TypeError") return t("Cannot reach the API at {{url}}. Check API_BASE_URL and that the backend is running.", { url: apiBase });
  return error?.message || t("Unknown error");
}

export async function copyToClipboard(text, doc = document, nav = globalThis.navigator) {
  if (nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path (insecure origins such as http://lan-host have no async clipboard) */
    }
  }
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  doc.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = doc.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

/**
 * @param {object} deps
 * @param {Document} deps.doc
 * @param {(signal: AbortSignal) => Promise<object>} deps.fetchReport
 * @param {(signal: AbortSignal) => Promise<object>} deps.fetchWebInfo
 * @param {(key: string, options?: object) => string} deps.t               UI-language translator
 * @param {(key: string, options?: object) => string} deps.tEnglish        always English (support bundle)
 * @param {() => string} deps.getLanguage
 * @param {() => Array<{code: string}>} deps.getSupportedLanguages
 * @param {(cb: () => void) => () => void} deps.onLanguageChange
 * @param {string} deps.apiBase
 * @param {string} [deps.origin]
 * @param {() => Date} [deps.now]
 * @param {(text: string) => Promise<boolean>} [deps.copyText]
 */
export function createSystemInfoPage({
  doc,
  fetchReport,
  fetchWebInfo,
  t,
  tEnglish,
  getLanguage,
  getSupportedLanguages,
  onLanguageChange,
  apiBase,
  origin = "",
  now = () => new Date(),
  copyText = (text) => copyToClipboard(text, doc),
}) {
  const copy = copyText;
  const $ = (selector) => doc.querySelector(selector);

  const state = {
    report: null,
    web: null,
    error: null, // last load failure (the previous report, if any, stays on screen)
    loading: true,
    loadedAt: null,
    tab: "overview",
    notice: null, // "copied" | "copy_failed"
  };
  let controller = null;
  let noticeTimer = null;
  let disposers = [];

  const ctx = () => ({
    apiBase,
    origin,
    language: getLanguage(),
    supportedLanguages: getSupportedLanguages(),
    web: state.web || {},
  });

  // ------------------------------------------------------------------ render
  function renderStatus() {
    const el = $("#system-info-status");
    if (!el) return;
    const locale = getLanguage();
    let text;
    let tone = "text-muted";
    el.removeAttribute("title");
    if (state.loading && !state.report) {
      text = t("Loading system information…");
    } else if (state.loading) {
      text = t("Refreshing…");
    } else if (state.error) {
      tone = "text-error";
      text = `${t("Unable to load system information")}: ${describeError(state.error, t, apiBase)}`;
      if (state.report) text += ` ${t("Showing the last successful result from {{time}}.", { time: formatTime(state.loadedAt, locale) })}`;
      if (state.error.message) el.setAttribute("title", state.error.message);
    } else if (state.notice === "copied") {
      text = t("Diagnostics copied to the clipboard.");
    } else if (state.notice === "copy_failed") {
      tone = "text-error";
      text = t("Could not copy automatically. Select the text and copy it manually.");
    } else {
      text = t("Updated {{time}}", { time: formatTime(state.loadedAt, locale) });
    }
    el.textContent = text;
    el.className = `text-body ${tone}`;
    el.setAttribute("aria-busy", state.loading ? "true" : "false");
  }

  function renderBanner(view) {
    const el = $("#system-info-banner");
    if (!el) return;
    if (!view) {
      el.innerHTML = "";
      return;
    }
    const issues = view.issues
      .map((issue) => `<li class="flex gap-2"><span class="font-mono shrink-0" aria-hidden="true">${LEVEL_MARK[issue.level] || "•"}</span><span>${esc(describeIssue(issue, t))}</span></li>`)
      .join("");
        const application = view.tabs.overview?.find((card) => card.id === "application");
        const currentVersion = application?.rows.find((item) => item.id === "version")?.value;
        const updateMessage = currentVersion ? getVersionUpdateCaption(String(currentVersion)) : "";
      const bannerLevel = view.level; // === "ok" && updateMessage ? "warning" : view.level;
      const updateItem = updateMessage
        ? `<li class="flex gap-2"><span class="font-mono shrink-0 text-warning" aria-hidden="true">↑</span><span>${updateMessage}</span></li>`
        : "";
        const messages = [issues, updateItem].filter(Boolean).join("");
        el.innerHTML = `<div class="alert ${ALERT_CLASS[bannerLevel]} alert-soft flex-col items-start gap-1" role="status">
          <div class="text-body font-semibold">${esc(summaryTitle(bannerLevel, t))}</div>
          ${messages ? `<ul class="text-body space-y-1">${messages}</ul>` : ""}
    </div>`;
  }

  function renderTabs(view) {
    const el = $("#system-info-tabs");
    if (!el) return;
    if (!view) {
      el.innerHTML = "";
      return;
    }
    const hidden = view.tabs.developer ? "" : `<span class="text-caption text-muted self-center ml-3">${esc(t("The developer section is hidden by the server (SYSTEM_INFO_DETAIL=minimal)."))}</span>`;
    el.innerHTML = TABS.map((tab) => {
      const disabled = !view.tabs[tab.id];
      const active = state.tab === tab.id;
      return `<button type="button" role="tab" data-tab="${tab.id}" aria-selected="${active}" ${disabled ? "disabled" : ""}
        class="tab ${active ? "tab-active" : ""} ${disabled ? "tab-disabled" : ""}">${esc(t(tab.title))}</button>`;
    }).join("") + hidden;
  }

  function renderServices(view) {
    const el = $("#system-info-content");
    if (!el) return;
    if (!view) {
      el.innerHTML = "";
      return;
    }
    const svcView = buildServicesView(view.services);
    el.innerHTML = renderServicesHtml(svcView, { t, locale: getLanguage() });
  }

  function renderCards(view) {
    const el = $("#system-info-content");
    if (!el) return;
    if (!view) {
      el.innerHTML = "";
      return;
    }
    const cards = view.tabs[state.tab];
    if (!cards || cards === true) {
      el.innerHTML = "";
      return;
    }
    const env = { t, locale: getLanguage() };
    el.innerHTML = cards
      .filter((card) => card.rows.length)
      .map((card) => {
        const rows = card.rows
          .map((item) => {
            const v = renderValue(item, env, view);
            const tone = v.missing ? "text-faint" : TONE_CLASS[v.tone] || "";
            const hint = item.hint ? `<div class="text-caption text-muted font-sans">${esc(t(item.hint))}</div>` : "";
            let suffix = item.htmlSuffix || "";
            if (!suffix && card.id === "application" && item.id === "version" && item.value) {
              suffix = getVersionUpdateCaption(String(item.value));
            }
            return `<div class="grid grid-cols-1 md:grid-cols-[minmax(9rem,0.9fr)_minmax(0,1.3fr)] gap-1 md:gap-4 py-2 border-b border-base-content/10 last:border-b-0">
              <dt class="text-body text-muted">${esc(renderLabel(card, item, t))}</dt>
              <dd class="text-body min-w-0 break-words whitespace-pre-wrap ${v.mono ? "font-mono" : ""} ${tone}"${v.title ? ` title="${esc(v.title)}"` : ""}>${esc(v.text)}${suffix}${hint}</dd>
            </div>`;
          })
          .join("");
        return `<section class="rounded-xl border border-base-content/10 bg-base-100/40 p-4" data-card="${card.id}">
          <h2 class="text-title font-semibold mb-2">${esc(t(card.title))}</h2><dl>${rows}</dl></section>`;
      })
      .join("");
  }

  function render() {
    const view = state.report ? buildView(state.report, ctx()) : null;
    if (view && !view.tabs[state.tab]) state.tab = "overview";
    renderStatus();
    renderBanner(view);
    renderTabs(view);
    if (state.tab === "services") {
      stopSystemLogs(doc); // snapshot filters/scroll while Logs DOM may still be present
      renderServices(view);
    } else if (state.tab === "logs") {
      // Full-width single column for the log viewer
      const content = $("#system-info-content");
      if (content) content.className = "grid grid-cols-1 gap-4";
      renderSystemLogs({ doc, apiBase, t });
    } else {
      stopSystemLogs(doc);
      const content = $("#system-info-content");
      if (content) content.className = "grid grid-cols-1 xl:grid-cols-2 gap-4";
      renderCards(view);
    }
    const refresh = $("#refresh-system-info");
    if (refresh) refresh.disabled = state.loading;
    const copyButton = $("#copy-system-info");
    if (copyButton) copyButton.disabled = !state.report;
  }

  // ------------------------------------------------------------------ actions
  async function load() {
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    state.loading = true;
    state.notice = null;
    render();
    try {
      const [report, web] = await Promise.all([fetchReport(mine.signal), fetchWebInfo(mine.signal)]);
      if (mine.signal.aborted) return;
      const kind = classifyReport(report);
      if (kind !== "ok") throw Object.assign(new Error(`Unexpected response (${kind})`), { code: kind });
      state.report = report;
      state.web = web;
      state.error = null;
      state.loadedAt = now();
    } catch (error) {
      if (mine.signal.aborted || error?.name === "AbortError") return;
      state.error = error;
    }
    if (controller === mine) {
      state.loading = false;
      render();
    }
  }

  /** Tab named by the URL: "#services" (canonical) or "?tab=services" (accepted alias); overview otherwise. */
  function tabFromLocation() {
    const loc = doc.defaultView?.location;
    const hash = (loc?.hash || "").replace("#", "");
    if (TABS.some((tab) => tab.id === hash)) return hash;
    const param = new URLSearchParams(loc?.search || "").get("tab");
    return TABS.some((tab) => tab.id === param) ? param : "overview";
  }

  /** Canonical URL of a tab: the hash scheme, without the "?tab=" alias. Overview has no hash. */
  function urlForTab(id) {
    const loc = doc.defaultView.location;
    const query = new URLSearchParams(loc.search);
    query.delete("tab");
    const search = query.toString();
    return `${loc.pathname}${search ? `?${search}` : ""}${id === "overview" ? "" : `#${id}`}`;
  }

  /**
   * Show a tab. A user choice pushes a history entry (Back/Forward walk through tabs); applying a URL
   * (fromHistory) only renders; choosing the tab that is already shown adds no entry.
   */
  function selectTab(id, { fromHistory = false } = {}) {
    if (!TABS.some((tab) => tab.id === id)) return;
    const changed = state.tab !== id;
    state.tab = id;
    if (!fromHistory && changed) {
      try {
        doc.defaultView?.history?.pushState(null, "", urlForTab(id));
      } catch {
        /* history is optional */
      }
    }
    render();
  }

  async function copyDiagnostics() {
    if (!state.report) return;
    const text = toDiagnosticsMarkdown(state.report, { ...ctx(), supportedLanguages: getSupportedLanguages() }, { t: tEnglish, locale: "en" });
    const ok = await copy(text);
    state.notice = ok ? "copied" : "copy_failed";
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      state.notice = null;
      render();
    }, 4000);
    render();
  }

  // ------------------------------------------------------------------ lifecycle
  function start() {
    state.tab = tabFromLocation();
    try {
      // "?tab=" is accepted but rewritten to the hash form, in place
      if (new URLSearchParams(doc.defaultView.location.search).has("tab")) {
        doc.defaultView.history.replaceState(null, "", urlForTab(state.tab));
      }
    } catch {
      /* history is optional */
    }
    const listen = (target, type, handler) => {
      target?.addEventListener(type, handler);
      disposers.push(() => target?.removeEventListener(type, handler));
    };
    listen($("#refresh-system-info"), "click", () => load());
    listen($("#copy-system-info"), "click", () => copyDiagnostics());
    listen($("#system-info-tabs"), "click", (event) => {
      const button = event.target.closest("[data-tab]");
      if (button && !button.disabled) selectTab(button.dataset.tab);
    });
    for (const type of ["popstate", "hashchange"]) {
      listen(doc.defaultView, type, () => selectTab(tabFromLocation(), { fromHistory: true }));
    }
    disposers.push(onLanguageChange(() => render())); // the fix: re-render everything in the new language
    // Re-paint Application version when a newer GitHub release is known
    checkLatestRelease({ source: "system" }).then((rel) => { if (rel) render(); });
    render();
    return load();
  }

  function dispose() {
    controller?.abort();
    clearTimeout(noticeTimer);
    for (const d of disposers) d();
    disposers = [];
  }

  return { start, load, render, dispose, state, selectTab, copyDiagnostics };
}
