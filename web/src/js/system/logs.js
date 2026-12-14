/**
 * Live application log viewer for System Information.
 *
 * - Newest entries at the bottom; auto-refresh only follows the end when the user is pinned there.
 * - Scroll position is never forced to the bottom while the user is reading earlier lines.
 * - Scroll to the top to load the previous page (older batch) and prepend without jumping.
 * - Filter values and result set survive tab switches (module-level state).
 */
import { N_ } from "../i18n.js";
import {
  DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL,
  SYSTEM_LOG_REFRESH_INTERVAL_MIN,
  SYSTEM_LOG_REFRESH_INTERVAL_MAX,
  SYSTEM_LOG_MAX_ITEMS,
  SYSTEM_LOG_PAGE_SIZE,
} from "../config/constants.js";
import { store } from "../state/store.js";
import { fetchWithApiAuth } from "../api/apiAuth.js";
import { iconDownloadLogFiltered, iconDownloadLogAll, iconRefresh } from "../utils/icons.js";

const PAGE_SIZE = SYSTEM_LOG_PAGE_SIZE;
/** Soft cap on rows kept in the DOM — beyond this, stop loading older pages. */
const MAX_ITEMS = SYSTEM_LOG_MAX_ITEMS;
const TOP_THRESHOLD = 48; // px — trigger load-more when within this of the top
const BOTTOM_THRESHOLD = 48; // px — treat as "pinned to live tail"

function clampInterval(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL;
  return Math.max(
    SYSTEM_LOG_REFRESH_INTERVAL_MIN,
    Math.min(SYSTEM_LOG_REFRESH_INTERVAL_MAX, Math.round(n)),
  );
}

/** Read persisted interval from localStorage via store → persistence. */
function loadPersistedInterval() {
  try {
    return clampInterval(store.getSystemLogRefreshInterval());
  } catch {
    return DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL;
  }
}

/** Write interval to localStorage via store → persistence. */
function savePersistedInterval(seconds) {
  const n = clampInterval(seconds);
  try {
    store.setSystemLogRefreshInterval(n);
  } catch {
    /* storage may be unavailable (private mode / quota) */
  }
  return n;
}

const esc = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

let refreshTimer = null;
let busy = false;
/** @type {Array<{timestamp:string,level:string,text:string}>} */
let items = [];
let hasMore = true;
let loadingOlder = false;
/** Explicit pin state updated on scroll — survives async gaps better than a one-shot measure. */
let pinnedToBottom = true;
/** Survives DOM teardown when leaving the Logs tab. Interval seeds from localStorage. */
let savedFilters = {
  start: "",
  end: "",
  level: "ALL",
  interval: loadPersistedInterval(),
};
/** Scroll offset when leaving the tab (restored on return if not pinned). */
let savedScrollTop = 0;

/**
 * Stop the auto-refresh timer (call when leaving the Logs tab).
 * If `doc` is provided and the form is still mounted, snapshot filters + scroll
 * so returning to the tab restores the previous session.
 */
export function stopSystemLogs(doc) {
  if (doc?.querySelector?.("#system-log-start")) {
    const live = readFiltersFromDom(doc);
    const interval = clampInterval(live.interval);
    savedFilters = {
      start: live.start,
      end: live.end,
      level: live.level || "ALL",
      interval,
    };
    savePersistedInterval(interval);
    const output = doc.querySelector("#system-log-output");
    if (output) {
      savedScrollTop = output.scrollTop || 0;
      pinnedToBottom = isNearBottom(output);
    }
  }
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  busy = false;
  loadingOlder = false;
}

function readFiltersFromDom(doc) {
  return {
    start: doc.querySelector("#system-log-start")?.value ?? "",
    end: doc.querySelector("#system-log-end")?.value ?? "",
    level: doc.querySelector("#system-log-level")?.value || "ALL",
    interval: Number(
      doc.querySelector("#system-log-interval")?.value || DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL,
    ),
  };
}

/** Prefer live DOM values; fall back to module state when the form is unmounted. */
function currentFilters(doc) {
  const startEl = doc.querySelector("#system-log-start");
  if (startEl) {
    const live = readFiltersFromDom(doc);
    savedFilters = {
      start: live.start,
      end: live.end,
      level: live.level || "ALL",
      interval: clampInterval(live.interval),
    };
    return { ...savedFilters };
  }
  return { ...savedFilters };
}

function persistFilters(doc) {
  savedFilters = currentFilters(doc);
}

function queryString(filters, { before = null, limit = PAGE_SIZE } = {}) {
  const params = new URLSearchParams();
  if (filters.start) params.set("start", filters.start);
  if (filters.end) params.set("end", filters.end);
  if (before) params.set("before", before);
  params.set("level", filters.level || "ALL");
  params.set("limit", String(limit));
  return params.toString();
}

function isNearBottom(el) {
  if (!el) return true;
  const maxScroll = el.scrollHeight - el.clientHeight;
  if (maxScroll <= 0) return true;
  return maxScroll - el.scrollTop < BOTTOM_THRESHOLD;
}

function isNearTop(el) {
  if (!el) return false;
  return el.scrollTop <= TOP_THRESHOLD;
}

/**
 * Drop a leading ``[ts] [level]`` if the API still sent a full line (older backends).
 * Display already has timestamp + level columns.
 */
const HEADER_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\]\s*\[[^\]]+\]\s*/;

function stripDuplicateHeader(text) {
  return String(text ?? "").replace(HEADER_RE, "");
}

/** Match the closed &lt;select&gt; text colour to the log-row level tones (colour only, standard UI font). */
const LEVEL_SELECT_TONE_CLASSES = ["text-error", "text-warning", "text-muted"];

function syncLevelSelectTone(select) {
  if (!select) return;
  select.classList.remove(...LEVEL_SELECT_TONE_CLASSES);
  const v = String(select.value || "ALL").toUpperCase();
  if (v === "CRITICAL" || v === "ERROR") {
    select.classList.add("text-error");
  } else if (v === "WARNING") {
    select.classList.add("text-warning");
  } else if (v === "DEBUG") {
    select.classList.add("text-muted");
  }
}

/** Coerce one API row into a safe display object; drop garbage. */
function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  try {
    const timestamp = raw.timestamp != null ? String(raw.timestamp) : "";
    const level = raw.level != null ? String(raw.level).toUpperCase() : "INFO";
    const text = stripDuplicateHeader(raw.text != null ? String(raw.text) : "");
    return { timestamp, level, text };
  } catch {
    return null;
  }
}

function normalizeItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const item = normalizeItem(raw);
    if (item) out.push(item);
  }
  return out;
}

/** Parse JSON body with a clear error when the payload is truncated or invalid. */
async function readJsonResponse(response) {
  const raw = await response.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const snippet = raw.slice(0, 80).replace(/\s+/g, " ");
    throw new Error(`Invalid JSON response (${response.status}): ${snippet}`);
  }
}

function rowHtml(item) {
  const level = String(item?.level || "INFO").toUpperCase();
  // Level badge colour + subtle row tint so ERROR/CRITICAL stand out in long lists.
  let badgeTone = "";
  let rowTone = "border-b border-base-content/10";
  if (level === "CRITICAL") {
    badgeTone = "text-error font-semibold";
    rowTone = "border-b border-error/20 bg-error/10 border-l-2 border-l-error";
  } else if (level === "ERROR") {
    badgeTone = "text-error";
    rowTone = "border-b border-error/15 bg-error/5 border-l-2 border-l-error";
  } else if (level === "WARNING") {
    badgeTone = "text-warning";
    rowTone = "border-b border-warning/15 bg-warning/5 border-l-2 border-l-warning";
  } else if (level === "DEBUG") {
    badgeTone = "text-muted";
    rowTone = "border-b border-base-content/10 opacity-80";
  }
  const ts = String(item?.timestamp || "").replace("T", " ");
  return `<div class="grid grid-cols-1 md:grid-cols-[12rem_5rem_minmax(0,1fr)] gap-1 md:gap-3 px-3 py-1 last:border-b-0 font-mono text-caption ${rowTone}" data-ts="${esc(item?.timestamp)}">
      <span class="text-muted whitespace-nowrap">${esc(ts)}</span>
      <span class="${badgeTone}">${esc(level)}</span>
      <span class="whitespace-pre-wrap break-all">${esc(item?.text)}</span>
    </div>`;
}

function renderRows(list, translate) {
  if (!list.length) {
    return `<div class="p-4 text-body text-muted" data-empty="1">${esc(translate("No log entries match these filters."))}</div>`;
  }
  // Build in chunks to avoid one giant join allocating a multi-MB string at once.
  const parts = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    try {
      parts[i] = rowHtml(list[i]);
    } catch {
      parts[i] = "";
    }
  }
  return parts.join("");
}

function updateStatus(status, translate, { loadingTop = false } = {}) {
  if (!status) return;
  status.className = "text-caption text-muted";
  const count = items.length;
  let text = translate("{{count}} log entries", { count });
  if (loadingTop) {
    text = `${translate("Loading older logs…")} · ${text}`;
  } else if (!hasMore && count > 0) {
    text = `${text} · ${translate("No more older logs")}`;
  } else if (hasMore && count > 0) {
    text = `${text} · ${translate("Scroll up for older logs")}`;
  }
  status.textContent = text;
}

function updateDownloadLinks(doc, root, filters) {
  // Filtered view: all matching lines (high limit), current Level / time window.
  const filtered = doc.querySelector("#system-log-download-filtered");
  if (filtered) {
    filtered.dataset.apiUrl = `${root}/api/v1/system/logs?${queryString(filters, { limit: 200000 })}&download=true`;
  }
  // Full archive: active + rotated / gzipped files (no filters).
  const all = doc.querySelector("#system-log-download-all");
  if (all) {
    all.dataset.apiUrl = `${root}/api/v1/system/logs/archive`;
  }
}

function bindDownloadLink(link, status, translate, apiRoot) {
  link?.addEventListener("click", async (event) => {
    event.preventDefault();
    const url = link.dataset.apiUrl;
    if (!url) return;
    try {
      const archive = link.dataset.downloadKind === "archive";
      const ticketResponse = await fetchWithApiAuth(
        `${apiRoot}/api/v1/system/logs/download-ticket?archive=${archive}`,
        { method: "POST" },
      );
      if (!ticketResponse.ok) throw new Error(`HTTP ${ticketResponse.status}`);
      const { ticket } = await ticketResponse.json();
      if (!ticket) throw new Error("Download ticket was not returned");

      const downloadUrl = new URL(
        url,
        link.ownerDocument.defaultView.location.href,
      );
      downloadUrl.searchParams.set("ticket", ticket);
      const download = link.ownerDocument.createElement("a");
      download.href = downloadUrl.toString();
      download.download = link.download || "uptime-guard-logs";
      download.rel = "noopener";
      download.style.display = "none";
      link.ownerDocument.body.appendChild(download);
      download.click();
      download.remove();
    } catch (error) {
      if (status) {
        status.textContent = `${translate("Unable to download logs")}: ${error.message || error}`;
        status.className = "text-caption text-error";
      }
    }
  });
}

/**
 * Mount (or re-mount) the Logs tab UI into #system-info-content.
 * Preserves filter values, item list, and scroll position across tab switches and language re-renders.
 */
export function renderSystemLogs({ doc, apiBase, t: translate }) {
  const host = doc.querySelector("#system-info-content");
  if (!host) return;

  // Snapshot scroll/pin from the existing output if still mounted; otherwise use module state.
  const oldOutput = host.querySelector("#system-log-output");
  if (oldOutput) {
    savedScrollTop = oldOutput.scrollTop || 0;
    pinnedToBottom = isNearBottom(oldOutput);
    // Flush any in-DOM filter edits before teardown.
    persistFilters(doc);
  }
  const wasPinned = pinnedToBottom;
  const restoreScroll = savedScrollTop;
  const keepItems = items.slice();
  const keepHasMore = hasMore;
  const filtersToRestore = { ...savedFilters };

  host.className = "grid grid-cols-1 gap-4";
  host.innerHTML = `
    <section class="rounded-xl border border-base-content/10 bg-base-100/40 p-4 space-y-3" data-card="logs">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div class="flex flex-wrap items-end gap-3">
          <label class="form-control gap-1">
            <span class="text-caption text-muted">${esc(translate("From"))}</span>
            <input id="system-log-start" type="datetime-local" class="input input-bordered input-sm" />
          </label>
          <label class="form-control gap-1">
            <span class="text-caption text-muted">${esc(translate("To"))}</span>
            <input id="system-log-end" type="datetime-local" class="input input-bordered input-sm" />
          </label>
          <label class="form-control gap-1">
            <span class="text-caption text-muted">${esc(translate("Log level"))}</span>
            <select id="system-log-level" class="select select-bordered select-sm">
              <option value="ALL">${esc(translate("All levels"))}</option>
              <option value="DEBUG" class="text-muted bg-base-200">DEBUG</option>
              <option value="INFO">INFO</option>
              <option value="WARNING" class="text-warning bg-warning/10">WARNING</option>
              <option value="ERROR" class="text-error bg-error/10">ERROR</option>
              <option value="CRITICAL" class="text-error bg-error/15">CRITICAL</option>
            </select>
          </label>
        </div>
        <div class="flex flex-wrap items-end gap-2">
          <a id="system-log-download-filtered"
             data-download-kind="filtered"
             class="btn btn-sm btn-ghost btn-square"
             href="#"
             download="uptime-guard-filtered.log"
             title="${esc(translate("Download filtered logs"))}"
             aria-label="${esc(translate("Download filtered logs"))}">${iconDownloadLogFiltered(16)}</a>
          <a id="system-log-download-all"
             data-download-kind="archive"
             class="btn btn-sm btn-ghost btn-square"
             href="#"
             download="uptime-guard-logs.zip"
             title="${esc(translate("Download all log files"))}"
             aria-label="${esc(translate("Download all log files"))}">${iconDownloadLogAll(16)}</a>
          <button id="system-log-refresh"
                  type="button"
                  class="btn btn-sm btn-ghost btn-square"
                  title="${esc(translate("Refresh now"))}"
                  aria-label="${esc(translate("Refresh now"))}">${iconRefresh()}</button>
          <label class="form-control gap-1">
            <span class="text-caption text-muted">${esc(translate("Refresh interval (seconds)"))}</span>
            <input id="system-log-interval" type="number" min="1" max="300" step="1" class="input input-bordered input-sm w-20" />
          </label>
        </div>
      </div>
      <div id="system-log-status" class="text-caption text-muted" role="status" aria-live="polite"></div>
      <div id="system-log-output" class="max-h-[65vh] overflow-auto rounded-lg border border-base-content/10 bg-base-200/30" tabindex="0" aria-label="${esc(translate("Log output"))}"></div>
    </section>`;

  const startEl = doc.querySelector("#system-log-start");
  const endEl = doc.querySelector("#system-log-end");
  const levelEl = doc.querySelector("#system-log-level");
  const intervalEl = doc.querySelector("#system-log-interval");
  const output = doc.querySelector("#system-log-output");
  const status = doc.querySelector("#system-log-status");

  // Always restore from module-level savedFilters (survives tab switches).
  if (startEl) startEl.value = filtersToRestore.start || "";
  if (endEl) endEl.value = filtersToRestore.end || "";
  if (levelEl) {
    levelEl.value = filtersToRestore.level || "ALL";
    syncLevelSelectTone(levelEl);
  }
  if (intervalEl) {
    // Prefer localStorage (cross-session) over in-memory module state.
    const interval = clampInterval(
      filtersToRestore.interval || loadPersistedInterval(),
    );
    intervalEl.value = String(interval);
    savedFilters.interval = interval;
  }

  const root = String(apiBase || "").replace(/\/+$/, "");
  bindDownloadLink(doc.querySelector("#system-log-download-filtered"), status, translate, root);
  bindDownloadLink(doc.querySelector("#system-log-download-all"), status, translate, root);

  items = keepItems;
  hasMore = keepHasMore;
  pinnedToBottom = wasPinned;

  if (items.length) {
    output.innerHTML = renderRows(items, translate);
    if (wasPinned) {
      output.scrollTop = output.scrollHeight;
    } else {
      output.scrollTop = restoreScroll;
    }
    pinnedToBottom = isNearBottom(output);
    updateStatus(status, translate);
  }

  /**
   * Full reload of the newest page (filter change / manual "Refresh now").
   * @param {{ followBottom?: boolean }} opts
   */
  const reloadNewest = async ({ followBottom = true } = {}) => {
    if (busy) return;
    if (!doc.querySelector("#system-log-output")) {
      stopSystemLogs();
      return;
    }
    busy = true;
    persistFilters(doc);
    const filters = currentFilters(doc);
    if (status) status.className = "text-caption text-muted";
    try {
      const response = await fetchWithApiAuth(`${root}/api/v1/system/logs?${queryString(filters)}`, {
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await readJsonResponse(response);
      if (!doc.querySelector("#system-log-output")) return;
      items = normalizeItems(data.items);
      hasMore = data.has_more !== false && items.length >= PAGE_SIZE && items.length < MAX_ITEMS;
      output.innerHTML = renderRows(items, translate);
      if (followBottom) {
        output.scrollTop = output.scrollHeight;
        pinnedToBottom = true;
      } else {
        output.scrollTop = 0;
        pinnedToBottom = isNearBottom(output);
      }
      savedScrollTop = output.scrollTop;
      updateStatus(status, translate);
      updateDownloadLinks(doc, root, filters);
    } catch (error) {
      if (status) {
        status.textContent = `${translate("Unable to load logs")}: ${error.message || error}`;
        status.className = "text-caption text-error";
      }
    } finally {
      busy = false;
    }
  };

  /**
   * Interval auto-refresh: append only newer rows. Never force scroll to bottom
   * unless the user is still pinned to the live tail after the request returns.
   */
  const refreshTail = async () => {
    if (busy || loadingOlder) return;
    if (!doc.querySelector("#system-log-output")) {
      stopSystemLogs();
      return;
    }

    const wasPinnedBefore = pinnedToBottom || isNearBottom(output);
    if (!wasPinnedBefore && items.length) return;

    busy = true;
    const filters = currentFilters(doc);
    try {
      const response = await fetchWithApiAuth(`${root}/api/v1/system/logs?${queryString(filters)}`, {
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await readJsonResponse(response);
      if (!doc.querySelector("#system-log-output")) return;

      const fresh = normalizeItems(data.items);
      const stillPinned = pinnedToBottom || isNearBottom(output);

      if (!items.length) {
        items = fresh;
        hasMore = data.has_more !== false && fresh.length >= PAGE_SIZE && items.length < MAX_ITEMS;
        output.innerHTML = renderRows(items, translate);
        if (stillPinned) {
          output.scrollTop = output.scrollHeight;
          pinnedToBottom = true;
        }
      } else {
        const newestTs = items[items.length - 1]?.timestamp || "";
        const additions = fresh.filter((row) => (row.timestamp || "") > newestTs);
        if (additions.length) {
          const tailTexts = new Set(items.slice(-50).map((r) => r.text));
          const unique = additions.filter((r) => !tailTexts.has(r.text));
          if (unique.length) {
            items = items.concat(unique);
            // Keep the live buffer bounded when following the tail for a long time.
            if (items.length > MAX_ITEMS) {
              const drop = items.length - MAX_ITEMS;
              items = items.slice(drop);
              // Rebuild once when trimming — rare path.
              output.innerHTML = renderRows(items, translate);
            } else {
              const frag = doc.createElement("div");
              frag.innerHTML = unique.map(rowHtml).join("");
              while (frag.firstChild) output.appendChild(frag.firstChild);
            }
            if (stillPinned) {
              output.scrollTop = output.scrollHeight;
              pinnedToBottom = true;
            }
          }
        }
      }
      savedScrollTop = output.scrollTop;
      updateStatus(status, translate);
      updateDownloadLinks(doc, root, filters);
    } catch (error) {
      if (status) {
        status.textContent = `${translate("Unable to load logs")}: ${error.message || error}`;
        status.className = "text-caption text-error";
      }
    } finally {
      busy = false;
    }
  };

  /** Load the previous (older) page and prepend, preserving visual position. */
  const loadOlder = async () => {
    if (busy || loadingOlder || !hasMore || !items.length) return;
    if (items.length >= MAX_ITEMS) {
      hasMore = false;
      updateStatus(status, translate);
      return;
    }
    if (!doc.querySelector("#system-log-output")) return;

    const oldestTs = items[0]?.timestamp;
    if (!oldestTs) return;

    loadingOlder = true;
    pinnedToBottom = false;
    updateStatus(status, translate, { loadingTop: true });
    const filters = currentFilters(doc);
    const prevHeight = output.scrollHeight;
    const prevTop = output.scrollTop;

    try {
      const response = await fetchWithApiAuth(
        `${root}/api/v1/system/logs?${queryString(filters, { before: oldestTs })}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await readJsonResponse(response);
      if (!doc.querySelector("#system-log-output")) return;

      const older = normalizeItems(data.items);
      hasMore =
        (data.has_more === true || (data.has_more !== false && older.length >= PAGE_SIZE)) &&
        items.length + older.length < MAX_ITEMS;
      if (!older.length) {
        hasMore = false;
        updateStatus(status, translate);
        return;
      }

      const existing = new Set(items.slice(0, 20).map((r) => r.text));
      let unique = older.filter((r) => !existing.has(r.text));
      if (!unique.length) {
        hasMore = false;
        updateStatus(status, translate);
        return;
      }

      // Respect the soft cap when prepending a large older page.
      const room = Math.max(0, MAX_ITEMS - items.length);
      if (unique.length > room) {
        unique = unique.slice(unique.length - room);
        hasMore = false;
      }

      items = unique.concat(items);
      const frag = doc.createElement("div");
      frag.innerHTML = unique.map(rowHtml).join("");
      const first = output.firstChild;
      while (frag.firstChild) {
        output.insertBefore(frag.firstChild, first);
      }
      output.scrollTop = output.scrollHeight - prevHeight + prevTop;
      savedScrollTop = output.scrollTop;
      pinnedToBottom = false;
      updateStatus(status, translate);
    } catch (error) {
      if (status) {
        status.textContent = `${translate("Unable to load logs")}: ${error.message || error}`;
        status.className = "text-caption text-error";
      }
    } finally {
      loadingOlder = false;
    }
  };

  const onScroll = () => {
    pinnedToBottom = isNearBottom(output);
    savedScrollTop = output.scrollTop;
    if (isNearTop(output)) {
      loadOlder();
    }
  };

  const resetTimer = () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const seconds = clampInterval(currentFilters(doc).interval);
    refreshTimer = setInterval(() => {
      refreshTail();
    }, seconds * 1000);
  };

  doc.querySelector("#system-log-refresh")?.addEventListener("click", () => {
    persistFilters(doc);
    items = [];
    hasMore = true;
    pinnedToBottom = true;
    reloadNewest({ followBottom: true });
  });
  for (const el of [startEl, endEl, levelEl]) {
    el?.addEventListener("change", () => {
      if (el === levelEl) syncLevelSelectTone(levelEl);
      persistFilters(doc);
      items = [];
      hasMore = true;
      // After applying filters, jump to the newest matching rows (live tail).
      pinnedToBottom = true;
      reloadNewest({ followBottom: true });
    });
  }
  intervalEl?.addEventListener("change", () => {
    const v = savePersistedInterval(intervalEl.value);
    intervalEl.value = String(v);
    persistFilters(doc);
    resetTimer();
  });
  // Also persist while typing dates (before change fires on blur).
  for (const el of [startEl, endEl]) {
    el?.addEventListener("input", () => persistFilters(doc));
  }
  output?.addEventListener("scroll", onScroll, { passive: true });

  // Ctrl+A (Windows/Linux) / Cmd+A (macOS): select all visible log rows.
  output?.addEventListener("keydown", (event) => {
    const key = event.key?.toLowerCase?.() || "";
    if (key !== "a") return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    const selection = doc.defaultView?.getSelection?.();
    if (!selection || !output) return;
    try {
      const range = doc.createRange();
      range.selectNodeContents(output);
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      /* selection API unavailable */
    }
  });

  // Persist filters once more after restore so module state matches the form.
  persistFilters(doc);
  resetTimer();
  if (!items.length) {
    pinnedToBottom = true;
    reloadNewest({ followBottom: true });
  } else {
    updateDownloadLinks(doc, root, currentFilters(doc));
  }
}
