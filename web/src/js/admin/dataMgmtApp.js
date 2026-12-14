/**
 * Data tab controller: schema backups (list, back up now, verify, download, delete, restore), seed data, schedule and
 * retention, the operations log and manual Maintenance.
 *
 * The backend protects APIs with one shared token; this controller keeps it in sessionStorage (this tab only,
 * never in a long-lived URL: downloads use a short-lived ticket) and shows an unlock form until the server accepts it.
 * Restore is only offered when the server reports DATA_MGMT_ALLOW_RESTORE.
 */
import { createDataMgmtClient, DataMgmtError, MODULE_DISABLED } from "../api/dataMgmtClient.js";
import {
  API_AUTH_TOKEN_STORAGE_KEY,
  clearApiAuthToken,
  setApiAuthToken,
} from "../api/apiAuth.js";
import { createDataMgmtService, newIdempotencyKey } from "../services/dataMgmtService.js";
import { DEFAULT_API_BASE, ADMIN_PAGE_SIZES } from "../config/constants.js";
import { store } from "../state/store.js";
import { t } from "../i18n.js";
import { mountCronInput } from "../components/CronInput.js";
import { escapeHTML } from "../utils/html.js";
import {
  ACTIVE_TASK_STATUSES,
  auditActionLabel,
  auditResultLabel,
  backupStatusBadge,
  backupStatusLabel,
  checksumLabel,
  describeError,
  errorLabel,
  formatBytes,
  formatDuration,
  formatTime,
  problemLabel,
  taskStageLabel,
  taskStatusBadge,
  taskStatusLabel,
  taskTypeLabel,
  triggerLabel,
  warningBadge,
  warningLabel,
} from "../utils/dataMgmtFormat.js";
import {
  iconCopy,
  iconDelete,
  iconDetail,
  iconDownloadDump,
  iconDownloadSeeddata,
  iconImportSeeddata,
  iconNext,
  iconPrevious,
  iconRestore,
  iconVerify,
} from "../utils/icons.js";

const TOKEN_KEY = API_AUTH_TOKEN_STORAGE_KEY;
/** Last Task-details log body (#dm-task-log). */
let lastTaskLogText = "";

const POLL_MS = 2000;
const VIEWS = ["overview", "backups", "seed", "policy", "operations"];
const PAGE_SIZES = ADMIN_PAGE_SIZES;

/** sessionStorage with a safe fallback (private mode / tests). */
function memoryOrSessionStore(storage) {
  const mem = new Map();
  const real = storage ?? (typeof sessionStorage !== "undefined" ? sessionStorage : null);
  return {
    get() {
      try {
        return real ? real.getItem(TOKEN_KEY) || "" : mem.get(TOKEN_KEY) || "";
      } catch {
        return mem.get(TOKEN_KEY) || "";
      }
    },
    set(v) {
      try {
        if (real) real.setItem(TOKEN_KEY, v);
        else mem.set(TOKEN_KEY, v);
      } catch {
        mem.set(TOKEN_KEY, v);
      }
    },
    clear() {
      mem.delete(TOKEN_KEY);
      try {
        real?.removeItem(TOKEN_KEY);
      } catch {
        /* ignore */
      }
    },
  };
}

/** Click a detached <a>. MouseEvent is more reliable than click() after an await in some Chrome builds. */
function clickLink(a, doc) {
  const win = doc.defaultView || globalThis;
  if (typeof win.MouseEvent === "function") {
    a.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, view: win }));
  } else {
    a.click();
  }
}

/**
 * Save a Blob as a file.
 * Chrome on plain HTTP often leaves the download shelf at 100% when the blob URL is revoked too
 * early or when the MIME is previewable (e.g. application/json). Prefer the File System Access
 * API in secure contexts; otherwise force octet-stream and keep the object URL for a minute.
 */
async function defaultSaveBlob(blob, filename, doc = document) {
  const name = filename || blob._suggestedName || "download";
  const fileBlob =
    blob.type === "application/octet-stream"
      ? blob
      : new Blob([blob], { type: "application/octet-stream" });

  const win = doc.defaultView || globalThis;
  if (typeof win.showSaveFilePicker === "function") {
    try {
      const handle = await win.showSaveFilePicker({
        suggestedName: name,
        types: [
          {
            description: t("File"), // File System Access API picker label
            accept: { "application/octet-stream": [`.${String(name).split(".").pop() || "bin"}`] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(fileBlob);
      await writable.close();
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return; // user cancelled the picker
      // Fall through to <a download> (picker unavailable or failed).
    }
  }

  const url = URL.createObjectURL(fileBlob);
  const a = doc.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  doc.body.appendChild(a);
  clickLink(a, doc);
  a.remove();
  // Do not revoke immediately: Chrome may still stream from the blob URL after the click.
  win.setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }, 60_000);
}

/** Trigger a same-origin navigation download (works on HTTP Chrome; no blob: URL). */
function nativeNavigateDownload(url, filename, doc = document) {
  const a = doc.createElement("a");
  a.href = url;
  if (filename) a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  doc.body.appendChild(a);
  clickLink(a, doc);
  a.remove();
}

export function createDataMgmtApp(options = {}) {

  const root = options.root || document;
  const tokenStore = memoryOrSessionStore(options.storage);
  const saveBlob = options.saveBlob || ((blob, name) => defaultSaveBlob(blob, name, root.ownerDocument || document));
  const pollMs = options.pollMs ?? POLL_MS;

  let apiBase = options.apiBase || DEFAULT_API_BASE;
  let service = null;

  let features = { allow_restore: false, restore_confirm_phrase: null };
  let authorized = false;
  let view = "overview";
  // Set by the admin shell: called when the user (not a restored URL) picks a view, so it can push history.
  let viewChangeListener = null;
  let isActive = false;
  let backups = { items: [], total: 0, offset: 0 };
  let pageSize = store.getAdminDataMgmtBackupsPageSize();
  let maintenance = { forced: null };
  const filters = { status: "", trigger: "", q: "" };
  const seedFilters = { source: "", q: "" };
  let seedImportTarget = null;
  const taskFilters = { status: "", type: "", q: "" };
  const auditFilters = { action: "", result: "", q: "" };
  let tasksPage = { items: [], total: 0, offset: 0, pageSize: 25 };
  let auditPage = { items: [], total: 0, offset: 0, pageSize: 25 };
  let seedsPageSize = store.getAdminDataMgmtSeedsPageSize();
  let seedsOffset = 0;
  let tasksPageSize = store.getAdminDataMgmtTasksPageSize();
  let auditPageSize = store.getAdminDataMgmtAuditPageSize();
  const seenActive = new Map(); // task_id -> {type, backup_id}, to announce when a task finishes
  let pollTimer = null;
  let bound = false;
  let createKey = null;
  let deleteKey = null;
  let deleteTarget = "";
  let busy = false;
  /** Last retention-preview payload so language switches can re-render the summary. */
  let lastCleanupPreview = null;

  const cssEscape = (v) =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(v) : String(v).replace(/["\\\]]/g, "\\$&");
  const el = (id) => root.getElementById?.(id) ?? document.getElementById(id);

  // ---- plumbing -----------------------------------------------------------------------------------------
  function setApiBase(base) {
    apiBase = (base || DEFAULT_API_BASE).replace(/\/+$/, "");
    const client = createDataMgmtClient({
      baseUrl: apiBase,
      getToken: () => tokenStore.get(),
      fetchImpl: options.fetchImpl,
    });
    service = createDataMgmtService({ client });
  }
  setApiBase(apiBase);

  function toast(msg, type = "info") {
    const box = el("toast-box");
    if (!box) {
      console.log(`[toast:${type}]`, msg);
      return;
    }
    const cls = type === "error" ? "alert-error" : type === "success" ? "alert-success" : type === "warning" ? "alert-warning" : "alert-info";
    const node = (root.ownerDocument || document).createElement("div");
    node.className = `alert ${cls} shadow-lg text-body`;
    node.innerHTML = `<span>${escapeHTML(msg)}</span>`;
    box.appendChild(node);
    setTimeout(() => node.remove(), 4000);
  }

  function show(id, on) {
    el(id)?.classList.toggle("hidden", !on);
  }

  function setText(id, text) {
    const n = el(id);
    if (n) n.textContent = text;
  }

  /** Copy plain text; try selecting #dm-task-log first so clipboard matches the UI. */
  async function copyPlainText(text) {
    const value = String(text ?? "");
    const pre = document.getElementById("dm-task-log");
    if (pre) {
      if (pre.textContent !== value) pre.textContent = value;
      const sel = window.getSelection?.();
      try {
        const range = document.createRange();
        range.selectNodeContents(pre);
        sel?.removeAllRanges?.();
        sel?.addRange?.(range);
        if (document.execCommand("copy")) {
          sel?.removeAllRanges?.();
          return;
        }
      } catch (_) {
        /* fall through */
      }
      sel?.removeAllRanges?.();
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;width:2px;height:2px;opacity:0;";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (!ok) throw new Error("execCommand copy failed");
  }


  /** A failed call: a rejected token sends the user back to the unlock form, anything else is a toast. */
  function fail(err, { quiet = false } = {}) {
    if (err instanceof DataMgmtError && err.code === "unauthorized") {
      lock(describeError(err));
      return;
    }
    if (err instanceof DataMgmtError && err.code === MODULE_DISABLED) {
      lock(describeError(err), { keepToken: true });
      return;
    }
    if (!quiet) toast(describeError(err), "error");
  }

  // ---- gate ---------------------------------------------------------------------------------------------
  function showGate(message = "") {
    authorized = false;
    show("dm-gate", true);
    show("dm-main", false);
    const msg = el("dm-gate-msg");
    if (msg) {
      msg.textContent = message;
      msg.classList.toggle("hidden", !message);
    }
  }

  function lock(message = "", { keepToken = false } = {}) {
    stopPolling();
    if (!keepToken) {
      tokenStore.clear();
      clearApiAuthToken(options.storage);
    }
    const input = el("dm-token");
    if (input) input.value = "";
    showGate(message);
  }

  async function unlock(token) {
    const value = String(token || "").trim();
    if (!value) return;
    tokenStore.set(value);
    setApiAuthToken(value, options.storage);
    try {
      const overview = await service.overview();
      if (overview?.features) features = overview.features;
      authorized = true;
      show("dm-gate", false);
      show("dm-main", true);
      renderOverview(overview);
      setView(view, { load: view !== "overview" });
    } catch (err) {
      tokenStore.clear();
      showGate(describeError(err));
    }
  }

  // ---- views --------------------------------------------------------------------------------------------
  function setView(name, { load = true } = {}) {
    view = VIEWS.includes(name) ? name : "overview";
    for (const v of VIEWS) show(`dm-view-${v}`, v === view);
    root.querySelectorAll?.(".dm-subtab").forEach((b) => b.classList.toggle("tab-active", b.dataset.dm === view));
    if (!load || !authorized) return;
    if (view === "overview") void loadOverview();
    if (view === "backups") void loadBackups();
    if (view === "policy") void loadPolicy();
    if (view === "seed") void loadSeeds();
    if (view === "operations") {
      void loadTasks();
      void loadAudit();
    }
  }

  async function refreshAll() {
    if (!authorized) return;
    await Promise.all([
      loadOverview(),
      view === "backups" ? loadBackups() : null,
      view === "policy" ? loadPolicy() : null,
      view === "seed" ? loadSeeds() : null,
      view === "operations" ? Promise.all([loadTasks(), loadAudit()]) : null,
    ]);
  }

  // ---- overview -------------------------------------------------------------------------------------------
  async function loadOverview() {
    try {
      const o = await service.overview();
      if (o?.features) features = o.features;
      renderOverview(o);
    } catch (err) {
      fail(err);
    }
  }

  function renderOverview(o) {
    const warnings = el("dm-warnings");
    if (warnings) {
      warnings.innerHTML = (o.warnings || [])
        .map(
          (w) => `<div class="flex items-start gap-2 p-2 rounded-lg bg-base-100/40 border border-base-content/10">
            <!-- UG-MOBILE-LAYOUT-20261030 -->
            <span class="badge badge-sm whitespace-nowrap shrink-0 ${warningBadge(w.severity)} mt-0.5">${escapeHTML(severityLabel(w.severity))}</span>
            <span class="text-body min-w-0">${escapeHTML(warningLabel(w.code, w.message, w))}</span>
          </div>`,
        )
        .join("");
    }
    const latest = o.latest_completed;
    setText("dm-ov-latest", latest ? formatTime(latest.created_at) : t("None yet"));
    setText(
      "dm-ov-latest-meta",
      latest ? t("{{size}} · {{source}}", { size: formatBytes(latest.size_bytes), source: triggerLabel(latest.trigger) }) : "",
    );
    const c = o.counts || {};
    setText(
      "dm-ov-counts",
      t("{{completed}} completed · {{incomplete}} incomplete · {{corrupt}} corrupt", {
        completed: c.completed || 0,
        incomplete: c.incomplete || 0,
        corrupt: c.corrupt || 0,
      }),
    );
    setText("dm-ov-size", t("{{size}} in total", { size: formatBytes(o.total_size_bytes) }));
    setText(
      "dm-ov-disk",
      o.disk ? t("{{free}} free of {{total}}", { free: formatBytes(o.disk.free_bytes), total: formatBytes(o.disk.total_bytes) }) : "-",
    );
    const w = o.worker || {};
    setText("dm-ov-worker", w.alive ? t("Running") : t("Not running"));
    setText("dm-ov-worker-meta", w.last_seen ? t("Last seen {{time}}", { time: formatTime(w.last_seen) }) : "");
    const f = o.last_failed_task;
    setText("dm-ov-failed", f ? t("{{task}}: {{reason}}", { task: taskTypeLabel(f.type), reason: errorLabel(f.error_code) || f.error_code || "-" }) : t("None"));
    setText("dm-ov-failed-meta", f ? formatTime(f.finished_at) : "");
    const seed = o.seed || {};
    const latestSeed = seed.latest;
    if (!seed.count) {
      setText("dm-ov-seed", t("None yet"));
      setText("dm-ov-seed-meta", "");
    } else {
      setText(
        "dm-ov-seed",
        t("{{count}} on server · {{size}}", {
          count: seed.count,
          size: formatBytes(seed.total_size_bytes || 0),
        }),
      );
      setText(
        "dm-ov-seed-meta",
        latestSeed
          ? t("Latest {{time}} · {{with_backup}} with schema backup", {
            time: formatTime(latestSeed.created_at),
            with_backup: seed.with_backup || 0,
          })
          : "",
      );
    }
    renderMaintenance(o.system_state || {});
  }

  function severityLabel(sev) {
    return sev === "error" ? t("Problem") : sev === "warning" ? t("Warning") : t("Note");
  }

  function renderMaintenance(state) {
    const forced = state.forced_maintenance;
    maintenance = { forced };
    const btn = el("dm-maint-toggle");
    let text;
    let meta = "";
    if (!forced) {
      text = t("Monitoring is running");
    } else if (forced.reason === "manual") {
      text = t("Paused manually");
      meta = t("Since {{time}}", { time: formatTime(forced.since) });
    } else {
      text = t("Paused by a data operation");
      meta = t("Since {{time}}", { time: formatTime(forced.since) });
    }
    if (state.write_lock) meta = `${meta} ${t("Changes are blocked while it runs.")}`.trim();
    setText("dm-ov-state", text);
    setText("dm-ov-state-meta", meta);
    if (btn) {
      btn.textContent = forced ? t("Resume monitoring") : t("Pause monitoring");
      btn.disabled = Boolean(forced && forced.reason !== "manual");
    }
  }

  async function toggleMaintenance() {
    const enable = !maintenance.forced;
    try {
      const state = await service.setMaintenance(enable);
      renderMaintenance(state);
      toast(enable ? t("Monitoring paused.") : t("Monitoring resumed."), "success");
    } catch (err) {
      fail(err);
    }
  }

  // ---- backups ---------------------------------------------------------------------------------------------
  async function loadBackups() {
    try {
      const body = await service.listBackups({ ...filters, limit: pageSize, offset: backups.offset });
      if (body.items.length === 0 && body.total > 0 && backups.offset > 0) {
        backups.offset = Math.max(0, (Math.ceil(body.total / pageSize) - 1) * pageSize);
        return loadBackups();
      }
      backups = { items: body.items, total: body.total, offset: body.offset };
      renderBackups();
    } catch (err) {
      fail(err);
    }
  }


  // Render a compact mobile-card view from the existing table rows.
  // The table remains the source of truth, so filtering, paging and labels stay in sync.
  function syncMobileCards(tbodyId, cardsId, titleIndex = 1) {
    const body = el(tbodyId);
    const host = el(cardsId);
    if (!body || !host) return;
    const table = body.closest("table");
    const labels = Array.from(table?.querySelectorAll("thead th") || []).map((th) => th.textContent.trim());
    host.innerHTML = "";
    Array.from(body.rows).forEach((row) => {
      const cells = Array.from(row.cells);
      const card = document.createElement("article");
      card.className = "rounded-xl border border-base-content/10 bg-base-100/40 p-3 flex flex-col gap-3";
      if (cells.length === 1 || cells[0]?.colSpan > 1) {
        const empty = document.createElement("div");
        empty.className = "text-center text-muted py-3";
        empty.innerHTML = cells[0]?.innerHTML || "";
        card.append(empty);
        host.append(card);
        return;
      }
      const head = document.createElement("div");
      head.className = "flex items-start justify-between gap-3";
      const title = document.createElement("div");
      title.className = "min-w-0 flex-1 font-semibold break-words";
      title.innerHTML = cells[titleIndex]?.innerHTML || cells[0]?.innerHTML || "";
      head.append(title);
      if (titleIndex !== 0 && cells[0]) {
        const meta = document.createElement("div");
        meta.className = "shrink-0 text-caption text-muted font-mono";
        meta.innerHTML = cells[0].innerHTML;
        head.append(meta);
      }
      card.append(head);
      const details = document.createElement("dl");
      details.className = "grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-2 text-body";
      let actionRow = null;
      cells.forEach((cell, index) => {
        if (index === titleIndex || index === 0) return;
        if (cell.querySelector("button")) {
          const actions = document.createElement("div");
          actions.className = "flex flex-wrap items-center justify-end gap-1 border-t border-base-content/10 pt-2";
          actions.innerHTML = cell.innerHTML;
          actionRow = actions;
          return;
        }
        const dt = document.createElement("dt");
        dt.className = "text-caption text-muted self-start";
        dt.textContent = labels[index] || "";
        const dd = document.createElement("dd");
        dd.className = "min-w-0 break-words";
        dd.innerHTML = cell.innerHTML;
        details.append(dt, dd);
      });
      if (details.childNodes.length) card.append(details);
      if (actionRow) card.append(actionRow);
      host.append(card);
    });
    if (!host.dataset.proxyBound) {
      host.dataset.proxyBound = "1";
      host.addEventListener("click", (event) => {
        const button = event.target.closest("button");
        if (!button) return;
        const originalBody = el(tbodyId);
        const action = button.dataset.action;
        const id = button.dataset.id;
        let selector = "";
        if (action && id != null) {
          const safeId = window.CSS?.escape ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
          selector = `button[data-action="${action}"][data-id="${safeId}"]`;
        } else if (id != null) {
          const cls = Array.from(button.classList).find((value) => value.startsWith("btn-") && !["btn-square", "btn-delete"].includes(value));
          if (cls) {
            const safeId = window.CSS?.escape ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
            selector = `button.${cls}[data-id="${safeId}"]`;
          }
        }
        const original = selector ? originalBody?.querySelector(selector) : null;
        if (original && !original.disabled) original.click();
      });
    }
  }

  function renderBackups() {
    const body = el("dm-backups-tbody");
    if (!body) return;
    if (backups.items.length === 0) {
      body.innerHTML = `<tr><td colspan="7" class="text-center text-muted">${escapeHTML(t("No backups found."))}</td></tr>`;
      syncMobileCards("dm-backups-tbody", "dm-backups-cards");
    } else {
      body.innerHTML = backups.items
        .map((b) => {
          const id = escapeHTML(b.backup_id);
          const quiet = b.quiesced === true ? `<span class="badge badge-xs badge-ghost h-auto whitespace-normal text-center" title="${escapeHTML(t("Monitoring was paused while this backup ran"))}">${escapeHTML(t("Paused"))}</span>` : "";
          const seedBadge = b.has_seed
            ? ` <span class="badge badge-xs badge-info" title="${escapeHTML(t("Companion seed data was exported with this backup"))}">${escapeHTML(t("Seed"))}</span>`
            : "";
          return `<tr data-id="${id}">
            <td class="whitespace-nowrap">${escapeHTML(formatTime(b.created_at))}</td>
            <td><button type="button" class="link link-hover font-mono text-left break-all" data-action="detail" data-id="${id}">${id}</button>${seedBadge}${b.note ? `<div class="text-caption text-muted">${escapeHTML(b.note)}</div>` : ""}</td>
            <td>${escapeHTML(b.app_version || "-")}</td>
            <td class="whitespace-nowrap">${escapeHTML(formatBytes(b.size_bytes))}</td>
            <td><div class="inline-flex items-center gap-1 flex-wrap">${escapeHTML(triggerLabel(b.trigger))}${quiet ? ` ${quiet}` : ""}</div></td>
            <td><span class="badge badge-sm h-auto whitespace-normal text-center ${backupStatusBadge(b.status)}">${escapeHTML(backupStatusLabel(b.status))}</span>
              ${b.checksum !== "unverified" ? `<div class="text-caption text-muted">${escapeHTML(checksumLabel(b.checksum))}</div>` : ""}</td>
            <td class="text-right whitespace-nowrap">
              <button type="button" class="btn btn-square w-7 h-7" data-action="download" data-id="${id}" title="${escapeHTML(t("Download schema dump"))}" ${b.status === "completed" ? "" : "disabled"}>${iconDownloadDump()}</button>
              <button type="button" class="btn btn-square w-7 h-7" data-action="download-seed" data-id="${id}" title="${escapeHTML(t("Download seed data"))}" ${b.has_seed ? "" : "disabled"}>${iconDownloadSeeddata()}</button>
              <button type="button" class="btn btn-square w-7 h-7" data-action="verify" data-id="${id}" title="${escapeHTML(t("Verify"))}" ${b.status === "incomplete" ? "disabled" : ""}>${iconVerify()}</button>
              <button type="button" class="btn btn-square w-7 h-7" data-action="detail" data-id="${id}" title="${escapeHTML(t("Details"))}">${iconDetail()}</button>
              ${features.allow_restore && b.status === "completed" ? `<button type="button" class="btn btn-square w-7 h-7 text-warning" data-action="restore" data-id="${id}" title="${escapeHTML(t("Restore"))}">${iconRestore()}</button>` : ""}
              <button type="button" class="btn btn-square w-7 h-7 btn-delete text-error" data-action="delete" data-id="${id}" title="${escapeHTML(t("Delete"))}">${iconDelete()}</button>
            </td></tr>`;
        })
        .join("");
      syncMobileCards("dm-backups-tbody", "dm-backups-cards");
    }
    renderPager();
  }

  function setPageSize(next) {
    pageSize = PAGE_SIZES.includes(Number(next)) ? Number(next) : 25;
    store.setAdminDataMgmtBackupsPageSize(pageSize);
    backups.offset = 0;
    void loadBackups();
  }

  function setBackupPage(nextPage) {
    const totalPages = Math.max(1, Math.ceil((backups.total || 0) / pageSize));
    const page = Math.min(totalPages, Math.max(1, Number(nextPage) || 1));
    backups.offset = (page - 1) * pageSize;
    void loadBackups();
  }

  function renderPager() {
    const host = el("dm-backups-pager");
    if (!host) return;
    const { total, offset } = backups;
    const size = pageSize;
    const totalPages = Math.max(1, Math.ceil((total || 0) / size));
    const currentPage = total ? Math.floor(offset / size) + 1 : 1;
    const from = total ? offset + 1 : 0;
    const to = total ? Math.min(offset + size, total) : 0;
    const buttons = [
      { label: iconPrevious(), page: currentPage - 1, disabled: currentPage <= 1, title: t("Previous page") },
      { label: iconNext(), page: currentPage + 1, disabled: currentPage >= totalPages || total === 0, title: t("Next page") },
    ];
    host.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2 text-caption">
        <div class="text-muted">${escapeHTML(t("{{from}}–{{to}} of {{total}}", { from, to, total }))}</div>
        <div class="flex items-center gap-2">
          <label class="flex items-center gap-1 text-muted whitespace-nowrap shrink-0">
            <span>${escapeHTML(t("Rows"))}</span>
            <select class="select select-bordered select-sm pager-size" aria-label="${escapeHTML(t("Rows per page"))}">
              ${PAGE_SIZES.map((n) => `<option value="${n}" ${n === size ? "selected" : ""}>${n}</option>`).join("")}
            </select>
          </label>
          <span class="min-w-[4rem] text-center">${escapeHTML(t("Page {{current}} / {{total}}", { current: currentPage, total: totalPages }))}</span>
          ${buttons.map((b) => `<button type="button" class="btn btn-ghost btn-sm pager-page" data-page="${b.page}" title="${escapeHTML(b.title)}" ${b.disabled ? "disabled" : ""}>${b.label}</button>`).join("")}
        </div>
      </div>`;
    host.querySelector(".pager-size")?.addEventListener("change", (e) => setPageSize(e.target.value));
    host.querySelectorAll(".pager-page").forEach((btn) => {
      btn.addEventListener("click", () => setBackupPage(btn.dataset.page));
    });
  }

  function renderListPager(hostId, state, onChange) {
    const host = el(hostId);
    if (!host) return;
    const total = state.total || 0;
    const size = state.pageSize || 25;
    const offset = state.offset || 0;
    const totalPages = Math.max(1, Math.ceil((total || 0) / size));
    const currentPage = total ? Math.floor(offset / size) + 1 : 1;
    const from = total ? offset + 1 : 0;
    const to = total ? Math.min(offset + size, total) : 0;
    const buttons = [
      { label: iconPrevious(), page: currentPage - 1, disabled: currentPage <= 1, title: t("Previous page") },
      { label: iconNext(), page: currentPage + 1, disabled: currentPage >= totalPages || total === 0, title: t("Next page") },
    ];
    host.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2 text-caption">
        <div class="text-muted">${escapeHTML(t("{{from}}–{{to}} of {{total}}", { from, to, total }))}</div>
        <div class="flex items-center gap-2">
          <label class="flex items-center gap-1 text-muted whitespace-nowrap shrink-0">
            <span>${escapeHTML(t("Rows"))}</span>
            <select class="select select-bordered select-sm pager-size" aria-label="${escapeHTML(t("Rows per page"))}">
              ${PAGE_SIZES.map((n) => `<option value="${n}" ${n === size ? "selected" : ""}>${n}</option>`).join("")}
            </select>
          </label>
          <span class="min-w-[4rem] text-center">${escapeHTML(t("Page {{current}} / {{total}}", { current: currentPage, total: totalPages }))}</span>
          ${buttons.map((b) => `<button type="button" class="btn btn-ghost btn-sm pager-page" data-page="${b.page}" title="${escapeHTML(b.title)}" ${b.disabled ? "disabled" : ""}>${b.label}</button>`).join("")}
        </div>
      </div>`;
    host.querySelector(".pager-size")?.addEventListener("change", (e) => {
      onChange({ pageSize: Number(e.target.value) || 25, offset: 0 });
    });
    host.querySelectorAll(".pager-page").forEach((btn) => {
      btn.addEventListener("click", () => {
        const page = Number(btn.dataset.page);
        if (!Number.isFinite(page) || page < 1) return;
        onChange({ offset: (page - 1) * size });
      });
    });
  }


  async function runBusy(fn) {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } finally {
      busy = false;
    }
  }

  async function downloadBackup(id) {
    await runBusy(async () => {
      const btn = el("dm-backups-tbody")?.querySelector?.(`[data-action="download"][data-id="${cssEscape(id)}"]`);
      if (btn) {
        btn.disabled = true;
        btn.classList.add("loading");
      }
      toast(t("Downloading {{id}}…", { id }), "info");
      try {
        // Prefer ticket + native navigation: Chrome blocks blob: downloads on plain HTTP.
        const ticketResp = await service.backupDownloadTicket(id);
        const url = service.backupDownloadUrl(id, ticketResp.ticket);
        nativeNavigateDownload(url, `${id}.dump`, root.ownerDocument || document);
        toast(t("Download started for {{id}}.", { id }), "success");
      } catch (err) {
        // Fallback: buffer in memory (HTTPS / browsers that allow blob: saves).
        try {
          const blob = await service.downloadBackup(id);
          if (!blob || (typeof blob.size === "number" && blob.size === 0)) {
            throw new DataMgmtError({ code: "download_empty", message: t("Download produced an empty file.") });
          }
          await saveBlob(blob, blob._suggestedName || `${id}.dump`);
          toast(t("Downloaded {{id}} ({{size}}).", { id, size: formatBytes(blob.size) }), "success");
        } catch (err2) {
          fail(err2);
        }
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.classList.remove("loading");
        }
      }
    });
  }

  async function verifyBackup(id) {
    await runBusy(async () => {
      try {
        const r = await service.verifyBackup(id);
        if (r.result === "ok") toast(t("{{id}}: checksum verified.", { id }), "success");
        else toast(t("{{id}}: the checksum does not match the manifest.", { id }), "error");
        await loadBackups();
      } catch (err) {
        fail(err);
      }
    });
  }

  async function showDetail(id) {
    try {
      const b = await service.getBackup(id);
      const rows = [
        [t("Backup"), b.backup_id],
        [t("Status"), backupStatusLabel(b.status)],
        [t("Created"), formatTime(b.created_at)],
        [t("Size"), formatBytes(b.size_bytes)],
        [t("Source"), triggerLabel(b.trigger)],
        [t("Checksum"), checksumLabel(b.checksum)],
        [t("App version"), b.app_version || "-"],
        [t("App commit"), b.app_commit || "-"],
        [t("Database"), b.source_db || "-"],
        [t("Schema revision"), b.alembic || "-"],
        [t("PostgreSQL tools"), b.pg_dump_version || "-"],
        [t("Monitoring paused"), b.quiesced === null ? "-" : b.quiesced ? t("Yes") : t("No")],
        [t("Scheduled jobs included"), b.has_cron_sql ? t("Yes") : t("No")],
        [t("Seed data included"), b.has_seed ? t("Yes") + (b.seed_size_bytes != null ? ` (${formatBytes(b.seed_size_bytes)})` : "") : t("No")],
        [t("Note"), t(b.note) || "-"],
      ];
      if (b.problems?.length) rows.push([t("Problems"), b.problems.map(problemLabel).join(" ")]);
      fillDefinitionList("dm-detail-body", rows);
      el("dm-detail-modal")?.showModal?.();
    } catch (err) {
      fail(err);
    }
  }

  function fillDefinitionList(id, rows) {
    const dl = el(id);
    if (!dl) return;
    dl.innerHTML = rows
      .map(([k, v]) => `<dt class="text-muted">${escapeHTML(k)}</dt><dd class="break-all">${escapeHTML(v)}</dd>`)
      .join("");
  }

  // ---- back up now ---------------------------------------------------------------------------------------
  function openBackupModal() {
    createKey = newIdempotencyKey(); // one key per dialog: a double click or a retry never makes a second task
    const form = el("dm-backup-form");
    form?.reset();
    show("dm-backup-error", false);
    const submit = el("dm-backup-submit");
    if (submit) submit.disabled = false;
    el("dm-backup-modal")?.showModal?.();
  }

  function closeModal(id) {
    el(id)?.close?.();
  }

  async function submitBackup(ev) {
    ev?.preventDefault?.();
    const form = el("dm-backup-form");
    const submit = el("dm-backup-submit");
    const note = form?.elements?.note?.value?.trim() || "";
    const quiesce = Boolean(form?.elements?.quiesce?.checked);
    const include_seed = Boolean(form?.elements?.include_seed?.checked);
    if (submit) submit.disabled = true;
    try {
      const task = await service.createBackup({ note, quiesce, include_seed }, createKey);
      closeModal("dm-backup-modal");
      toast(t("Backup started. Follow its progress in the operations log."), "success");
      trackTask(task);
      startPolling();
      if (view === "operations") void loadTasks();
    } catch (err) {
      if (err instanceof DataMgmtError && (err.code === "unauthorized" || err.code === MODULE_DISABLED)) {
        closeModal("dm-backup-modal");
        fail(err);
        return;
      }
      const box = el("dm-backup-error");
      if (box) {
        box.textContent = describeError(err);
        box.classList.remove("hidden");
        box.classList.add("text-error");
      }
      if (submit) submit.disabled = false;
    }
  }

  // ---- delete ----------------------------------------------------------------------------------------------
  function fillConfirmFromId(idElId, inputId, submitSync) {
    const id = el(idElId)?.textContent?.trim() || "";
    const input = el(inputId);
    if (!input || !id) return;
    input.value = id;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    submitSync?.();
    input.focus?.();
  }

  function openDeleteModal(id) {
    deleteKey = newIdempotencyKey();
    deleteTarget = id;
    setText("dm-delete-id", id);
    const copyBtn = el("dm-delete-copy-id");
    if (copyBtn) {
      copyBtn.innerHTML = iconCopy();
      copyBtn.title = t("Fill confirm field");
    }
    const input = el("dm-delete-confirm");
    if (input) input.value = "";
    const submit = el("dm-delete-submit");
    if (submit) submit.disabled = true;
    show("dm-delete-error", false);
    el("dm-delete-modal")?.showModal?.();
    input?.focus?.();
  }

  function onDeleteInput() {
    const submit = el("dm-delete-submit");
    if (submit) submit.disabled = el("dm-delete-confirm")?.value !== deleteTarget;
  }

  async function submitDelete(ev) {
    ev?.preventDefault?.();
    if (el("dm-delete-confirm")?.value !== deleteTarget) return;
    const submit = el("dm-delete-submit");
    if (submit) submit.disabled = true;
    try {
      const task = await service.deleteBackup(deleteTarget, deleteKey);
      closeModal("dm-delete-modal");
      toast(t("Deleting {{id}}…", { id: deleteTarget }), "info");
      trackTask(task);
      startPolling();
    } catch (err) {
      if (err instanceof DataMgmtError && (err.code === "unauthorized" || err.code === MODULE_DISABLED)) {
        closeModal("dm-delete-modal");
        fail(err);
        return;
      }
      const box = el("dm-delete-error");
      if (box) {
        box.textContent = describeError(err);
        box.classList.remove("hidden");
        box.classList.add("text-error");
      }
      onDeleteInput();
    }
  }

  // ---- tasks and audit --------------------------------------------------------------------------------------
  async function loadTasks() {
    try {
      const body = await service.listTasks({
        status: taskFilters.status || undefined,
        type: taskFilters.type || undefined,
        q: taskFilters.q || undefined,
        limit: tasksPageSize,
        offset: tasksPage.offset || 0,
      });
      tasksPage = {
        items: body.items || [],
        total: body.total || 0,
        offset: body.offset || 0,
        pageSize: tasksPageSize,
      };
      renderTasks(tasksPage.items);
      renderListPager("dm-tasks-pager", tasksPage, ({ pageSize: nextSize, offset }) => {
        if (nextSize != null) {
          tasksPageSize = PAGE_SIZES.includes(Number(nextSize)) ? Number(nextSize) : tasksPageSize;
          store.setAdminDataMgmtTasksPageSize(tasksPageSize);
          tasksPage.offset = 0;
        }
        if (offset != null) tasksPage.offset = offset;
        void loadTasks();
      });
      reconcile(body.items || []);
    } catch (err) {
      fail(err);
    }
  }

  function renderTasks(items) {
    const body = el("dm-tasks-tbody");
    if (!body) return;
    if (!items.length) {
      body.innerHTML = `<tr><td colspan="6" class="text-center text-muted">${escapeHTML(t("No tasks yet."))}</td></tr>`;
      syncMobileCards("dm-tasks-tbody", "dm-tasks-cards");
      return;
    }
    body.innerHTML = items
      .map((k) => {
        const active = ACTIVE_TASK_STATUSES.includes(k.status);
        const stage = active ? `<div class="text-caption text-muted">${escapeHTML(taskStageLabel(k.stage))}</div>` : "";
        const fault = k.status === "failed" && k.error_code ? `<div class="text-caption text-error">${escapeHTML(errorLabel(k.error_code) || k.error_code)}</div>` : "";
        return `<tr>
          <td class="whitespace-nowrap">${escapeHTML(formatTime(k.created_at))}</td>
          <td>${escapeHTML(taskTypeLabel(k.type))}</td>
          <td class="font-mono break-all">${escapeHTML(k.backup_id || "-")}</td>
          <td><span class="badge badge-sm h-auto whitespace-normal text-center ${taskStatusBadge(k.status)}">${escapeHTML(taskStatusLabel(k.status))}</span>${stage}${fault}</td>
          <td>${escapeHTML(formatDuration(k.started_at, k.finished_at))}</td>
          <td class="text-right whitespace-nowrap">
            <button type="button" class="btn btn-square w-7 h-7" data-action="task-detail" data-id="${escapeHTML(k.task_id)}" title="${escapeHTML(t("Details"))}">${iconDetail()}</button>
            ${k.cancellable ? `<button type="button" class="btn btn-ghost btn-sm" data-action="task-cancel" data-id="${escapeHTML(k.task_id)}">${escapeHTML(t("Cancel"))}</button>` : ""}
          </td></tr>`;
      })
      .join("");
    syncMobileCards("dm-tasks-tbody", "dm-tasks-cards");
  }

  async function showTask(id) {
    try {
      const k = await service.getTask(id);
      const rows = [
        [t("Task"), taskTypeLabel(k.type)],
        [t("Status"), taskStatusLabel(k.status)],
        [t("Step"), taskStageLabel(k.stage)],
        [t("Backup"), k.backup_id || "-"],
        [t("Created"), formatTime(k.created_at)],
        [t("Started"), formatTime(k.started_at)],
        [t("Finished"), formatTime(k.finished_at)],
        [t("Duration"), formatDuration(k.started_at, k.finished_at)],
      ];
      if (k.error_code) rows.push([t("Error"), `${errorLabel(k.error_code) || k.error_code} (${k.error_code})`]);
      if (k.parameters?.note) rows.push([t("Note"), k.parameters.note]);
      if (k.type === "backup") rows.push([t("Monitoring paused"), k.parameters?.quiesce ? t("Yes") : t("No")]);
      rows.push([t("Task id"), k.task_id]);
      fillDefinitionList("dm-task-body", rows);
      lastTaskLogText =
        (k.log_tail && String(k.log_tail)) ||
        (k.error_summary && String(k.error_summary)) ||
        t("No log output.");
      setText("dm-task-log", lastTaskLogText);

      // Log label + copy in the SAME dl grid so the icon lines up with Task id values
      const dl = el("dm-task-body");
      if (dl) {
        const dt = document.createElement("dt");
        dt.className = "text-muted";
        dt.textContent = t("Log");
        const dd = document.createElement("dd");
        dd.className = "break-all";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.id = "dm-task-log-copy";
        btn.className = "btn btn-ghost btn-xs btn-square";
        btn.title = t("Copy log");
        btn.setAttribute("aria-label", t("Copy log"));
        btn.innerHTML = iconCopy();
        const logSnapshot = lastTaskLogText;
        btn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const payload = String(
            logSnapshot ||
              document.getElementById("dm-task-log")?.innerText ||
              document.getElementById("dm-task-log")?.textContent ||
              "",
          );
          if (!payload) {
            toast(t("No log output."), "info");
            return;
          }
          try {
            await copyPlainText(payload);
            toast(t("Copied to clipboard"), "success");
          } catch (err) {
            console.warn("[dataMgmt] copy log failed", err, payload.slice(0, 120));
            toast(t("Copy failed"), "error");
          }
        });
        dd.appendChild(btn);
        dl.append(dt, dd);
      }

      el("dm-task-modal")?.showModal?.();
    } catch (err) {
      fail(err);
    }
  }

  async function cancelTask(id) {
    await runBusy(async () => {
      try {
        await service.cancelTask(id);
        toast(t("Task cancelled."), "success");
        await loadTasks();
      } catch (err) {
        fail(err);
        await loadTasks();
      }
    });
  }

  async function loadAudit() {
    try {
      const body = await service.auditEvents({
        action: auditFilters.action || undefined,
        result: auditFilters.result || undefined,
        q: auditFilters.q || undefined,
        limit: auditPageSize,
        offset: auditPage.offset || 0,
      });
      auditPage = {
        items: body.items || [],
        total: body.total || 0,
        offset: body.offset || 0,
        pageSize: auditPageSize,
      };
      const tbody = el("dm-audit-tbody");
      if (!tbody) return;
      if (!auditPage.items.length) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">${escapeHTML(t("No events yet."))}</td></tr>`;
      } else {
        tbody.innerHTML = auditPage.items
          .map(
            (e) => `<tr>
            <td class="whitespace-nowrap">${escapeHTML(formatTime(e.ts || e.time || e.created_at))}</td>
            <td>${escapeHTML(auditActionLabel(e.action))}</td>
            <td class="font-mono text-caption break-all">${escapeHTML(e.object || e.backup_id || "-")}</td>
            <td>${escapeHTML(auditResultLabel(e.result))}</td>
            <td class="text-caption">${escapeHTML(e.src_ip || "-")}</td>
          </tr>`,
          )
          .join("");
      }
      syncMobileCards("dm-audit-tbody", "dm-audit-cards");
      renderListPager("dm-audit-pager", auditPage, ({ pageSize: nextSize, offset }) => {
        if (nextSize != null) {
          auditPageSize = PAGE_SIZES.includes(Number(nextSize)) ? Number(nextSize) : auditPageSize;
          store.setAdminDataMgmtAuditPageSize(auditPageSize);
          auditPage.offset = 0;
        }
        if (offset != null) auditPage.offset = offset;
        void loadAudit();
      });
    } catch (err) {
      fail(err);
    }
  }

  // ---- following tasks until they finish -----------------------------------------------------------------------
  function trackTask(task) {
    if (task && ACTIVE_TASK_STATUSES.includes(task.status)) {
      seenActive.set(task.task_id, { type: task.type, backup_id: task.backup_id });
    }
  }

  /** Announce tasks that were running and are done now; refresh what they changed. */
  function reconcile(items) {
    let changed = false;
    for (const k of items) {
      if (ACTIVE_TASK_STATUSES.includes(k.status)) {
        seenActive.set(k.task_id, { type: k.type, backup_id: k.backup_id });
        continue;
      }
      if (!seenActive.has(k.task_id)) continue;
      seenActive.delete(k.task_id);
      changed = true;
      if (k.status === "completed") {
        if (k.type === "delete" && k.parameters?.kind === "seed") toast(t("Seed {{id}} deleted.", { id: k.backup_id }), "success");
        else if (k.type === "delete") toast(t("Backup {{id}} deleted.", { id: k.backup_id }), "success");
        else if (k.type === "seed_export") toast(t("Seed exported to server as {{id}}.", { id: k.backup_id }), "success");
        else if (k.type === "restore") toast(t("Restore of {{id}} completed.", { id: k.backup_id }), "success");
        else if (k.type === "cleanup") toast(t("Retention cleanup completed."), "success");
        else toast(t("Backup {{id}} created.", { id: k.backup_id }), "success");
      } else if (k.status === "failed") {
        toast(`${taskTypeLabel(k.type)}: ${errorLabel(k.error_code) || k.error_code || t("Failed")}`, "error");
      }
    }
    if (changed && authorized) {
      void loadOverview();
      if (view === "backups") void loadBackups();
      if (view === "seed") void loadSeeds();
    }
    return items.some((k) => ACTIVE_TASK_STATUSES.includes(k.status));
  }

  async function pollOnce() {
    if (!authorized || !isActive) return false;
    try {
      const body = await service.listTasks({ limit: 20 });
      if (view === "operations") renderTasks(body.items);
      return reconcile(body.items);
    } catch (err) {
      fail(err, { quiet: true });
      return false;
    }
  }

  function startPolling() {
    if (pollTimer || pollMs <= 0) return;
    const tick = async () => {
      pollTimer = null;
      const more = await pollOnce();
      if (more && authorized && isActive) pollTimer = setTimeout(tick, pollMs);
    };
    pollTimer = setTimeout(tick, pollMs);
  }

  function stopPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  }


  // ---- seed data -------------------------------------------------------------------------------------------
  let seeds = { items: [], total: 0 };

  async function loadSeeds() {
    try {
      const body = await service.listSeeds({ limit: 200, offset: 0 });
      seeds = { items: body.items || [], total: body.total || 0 };
      renderSeeds();
    } catch (err) {
      fail(err);
    }
  }

  function filteredSeeds() {
    const q = (seedFilters.q || "").toLowerCase();
    return (seeds.items || []).filter((s) => {
      if (seedFilters.source && s.source !== seedFilters.source) return false;
      if (!q) return true;
      const hay = `${s.seed_id || ""} ${s.note || ""} ${s.app_version || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function renderSeeds() {
    const body = el("dm-seeds-tbody");
    if (!body) return;
    const items = filteredSeeds();
    if (!items.length) {
      body.innerHTML = `<tr><td colspan="6" class="text-center text-muted">${escapeHTML(t("No seed data on the server yet."))}</td></tr>`;
      syncMobileCards("dm-seeds-tbody", "dm-seeds-cards");
    }
    // The list is filtered in the browser (the server returns every seed), so it is paged here as well.
    if (seedsOffset >= items.length) seedsOffset = Math.max(0, Math.floor((items.length - 1) / seedsPageSize) * seedsPageSize);
    renderListPager("dm-seeds-pager", { total: items.length, pageSize: seedsPageSize, offset: seedsOffset }, ({ pageSize: nextSize, offset }) => {
      if (nextSize != null) {
        seedsPageSize = PAGE_SIZES.includes(Number(nextSize)) ? Number(nextSize) : seedsPageSize;
        store.setAdminDataMgmtSeedsPageSize(seedsPageSize);
        seedsOffset = 0;
      }
      if (offset != null) seedsOffset = offset;
      renderSeeds();
    });
    if (!items.length) return;
    body.innerHTML = items
      .slice(seedsOffset, seedsOffset + seedsPageSize)
      .map((s) => {
        const id = escapeHTML(s.seed_id);
        const source =
          s.source === "backup"
            ? `<span class="badge badge-sm badge-info h-auto whitespace-normal text-center">${escapeHTML(t("With schema backup"))}</span>`
            : `<span class="badge badge-sm badge-ghost h-auto whitespace-normal text-center">${escapeHTML(t("Standalone"))}</span>`;
        const attached = s.source === "backup";
        const deleteTitle = attached
          ? t("This seed is tied to a schema backup. Delete the schema backup to remove both.")
          : t("Delete");
        const deleteCls = attached
          ? 'btn btn-square w-7 h-7 text-error btn-g-delete disabled:text-faint!'
          : 'btn btn-square w-7 h-7 btn-delete text-error';
        return `<tr data-id="${id}">
          <td class="whitespace-nowrap">${escapeHTML(formatTime(s.created_at))}</td>
          <td class="font-mono break-all">${id}${s.note ? `<div class="text-caption text-muted">${escapeHTML(s.note)}</div>` : ""}</td>
          <td>${escapeHTML(s.app_version || "-")}</td>
          <td>${source}</td>
          <td class="whitespace-nowrap">${escapeHTML(formatBytes(s.size_bytes))}</td>
          <td class="text-right whitespace-nowrap">
            <button type="button" class="btn btn-square w-7 h-7" data-action="seed-download" data-id="${id}" title="${escapeHTML(t("Download seed data"))}">${iconDownloadSeeddata()}</button>
            <button type="button" class="btn btn-square w-7 h-7" data-action="seed-import" data-id="${id}" title="${escapeHTML(t("Import seed data"))}">${iconImportSeeddata()}</button>
            <button type="button" class="${deleteCls}" data-action="seed-delete" data-id="${id}" title="${escapeHTML(deleteTitle)}" ${attached ? "disabled" : ""}>${iconDelete()}</button>
          </td></tr>`;
      })
      .join("");
    syncMobileCards("dm-seeds-tbody", "dm-seeds-cards");
  }

  async function exportSeedToServer() {
    await runBusy(async () => {
      try {
        const task = await service.exportSeedToServer(newIdempotencyKey());
        toast(t("Seed export queued. Follow its progress in the operations log."), "success");
        trackTask(task);
        startPolling();
        if (view === "operations") void loadTasks();
        // Refresh seed list shortly; also when the task finishes via reconcile.
        setTimeout(() => {
          void loadSeeds();
          void loadOverview();
        }, 2500);
      } catch (err) {
        fail(err);
      }
    });
  }

  async function downloadSeedFile(id) {
    await runBusy(async () => {
      try {
        const ticketResp = await service.seedDownloadTicket(id);
        const url = service.seedDownloadUrl(id, ticketResp.ticket);
        nativeNavigateDownload(url, `${id}.seed.json`, root.ownerDocument || document);
        toast(t("Download started for {{id}}.", { id }), "success");
      } catch (err) {
        try {
          const blob = await service.downloadSeed(id);
          await saveBlob(blob, blob._suggestedName || `${id}.seed.json`);
          toast(t("Downloaded seed {{id}}.", { id }), "success");
        } catch (err2) {
          fail(err2);
        }
      }
    });
  }

  function openSeedImportModal(id) {
    const s = (seeds.items || []).find((x) => x.seed_id === id) || { seed_id: id };
    seedImportTarget = s;
    const set = (nid, val) => {
      const n = el(nid);
      if (n) n.textContent = val ?? "-";
    };
    set("dm-si-id", s.seed_id || id);
    set("dm-si-created", formatTime(s.created_at) || "-");
    set("dm-si-size", formatBytes(s.size_bytes || 0));
    set(
      "dm-si-source",
      s.source === "backup" ? t("With schema backup") : t("Standalone"),
    );
    set("dm-si-version", s.app_version || "-");
    const from = el("dm-si-from");
    if (from) from.value = "server";
    const mode = el("dm-si-mode");
    if (mode) mode.value = "merge";
    const file = el("dm-si-file");
    if (file) file.value = "";
    show("dm-si-file-wrap", false);
    show("dm-si-error", false);
    el("dm-seed-import-modal")?.showModal?.();
  }

  function onSeedImportFromChange() {
    const from = el("dm-si-from")?.value;
    show("dm-si-file-wrap", from === "local");
  }

  async function applySeedImport() {
    const from = el("dm-si-from")?.value || "server";
    const mode = el("dm-si-mode")?.value || "merge";
    const id = seedImportTarget?.seed_id;
    const version = seedImportTarget?.app_version || "-";
    const summary =
      from === "server"
        ? t("Import seed {{id}} from the server into the live database using mode {{mode}}? App version: {{version}}.", {
          id: id || "-",
          mode,
          version,
        })
        : t("Import the selected local seed file into the live database using mode {{mode}}?", { mode });
    if (!window.confirm(summary)) return;
    if (from === "server") {
      if (!id) return;
      await runBusy(async () => {
        try {
          await service.importSeedFromServer(id, mode);
          el("dm-seed-import-modal")?.close?.();
          toast(t("Imported seed {{id}} (mode: {{mode}}).", { id, mode }), "success");
        } catch (err) {
          const box = el("dm-si-error");
          if (box) {
            box.textContent = describeError(err);
            box.classList.remove("hidden");
            box.classList.add("text-error");
          } else fail(err);
        }
      });
      return;
    }
    const file = el("dm-si-file")?.files?.[0];
    if (!file) {
      const box = el("dm-si-error");
      if (box) {
        box.textContent = t("Choose a JSON file to upload.");
        box.classList.remove("hidden");
        box.classList.add("text-error");
      }
      return;
    }
    await runBusy(async () => {
      try {
        const body = JSON.parse(await file.text());
        await service.importSeedBody(body, mode);
        el("dm-seed-import-modal")?.close?.();
        toast(t("Imported seed from file (mode: {{mode}}).", { mode }), "success");
      } catch (err) {
        const text = err instanceof SyntaxError ? t("Seed file is not valid JSON.") : describeError(err);
        const box = el("dm-si-error");
        if (box) {
          box.textContent = text;
          box.classList.remove("hidden");
          box.classList.add("text-error");
        } else toast(text, "error");
      }
    });
  }

  // Deleting a seed asks for its id, like deleting a backup: the file goes for good.
  let seedDeleteKey = null;
  let seedDeleteTarget = "";

  function openSeedDeleteModal(id) {
    seedDeleteKey = newIdempotencyKey();
    seedDeleteTarget = id;
    setText("dm-seed-delete-id", id);
    const copyBtn = el("dm-seed-delete-copy-id");
    if (copyBtn) {
      copyBtn.innerHTML = iconCopy();
      copyBtn.title = t("Fill confirm field");
    }
    const input = el("dm-seed-delete-confirm");
    if (input) input.value = "";
    const submit = el("dm-seed-delete-submit");
    if (submit) submit.disabled = true;
    show("dm-seed-delete-error", false);
    el("dm-seed-delete-modal")?.showModal?.();
    input?.focus?.();
  }

  function onSeedDeleteInput() {
    const submit = el("dm-seed-delete-submit");
    if (submit) submit.disabled = el("dm-seed-delete-confirm")?.value !== seedDeleteTarget;
  }

  async function submitSeedDelete(ev) {
    ev?.preventDefault?.();
    if (el("dm-seed-delete-confirm")?.value !== seedDeleteTarget) return;
    const submit = el("dm-seed-delete-submit");
    if (submit) submit.disabled = true;
    try {
      const task = await service.deleteSeed(seedDeleteTarget, seedDeleteKey);
      closeModal("dm-seed-delete-modal");
      toast(t("Deleting {{id}}…", { id: seedDeleteTarget }), "info");
      trackTask(task);
      startPolling();
    } catch (err) {
      if (err instanceof DataMgmtError && (err.code === "unauthorized" || err.code === MODULE_DISABLED)) {
        closeModal("dm-seed-delete-modal");
        fail(err);
        return;
      }
      const box = el("dm-seed-delete-error");
      if (box) {
        box.textContent = describeError(err);
        box.classList.remove("hidden");
        box.classList.add("text-error");
      }
      onSeedDeleteInput();
    }
  }

  // ---- events ---------------------------------------------------------------------------------------------------

  let restoreTarget = null;

  function openRestoreModal(id) {
    restoreTarget = id;
    const phrase = features.restore_confirm_phrase || "RESTORE";
    const b = (backups.items || []).find((x) => x.backup_id === id);
    const idEl = el("dm-restore-id");
    const phEl = el("dm-restore-phrase");
    const verEl = el("dm-restore-version");
    const input = el("dm-restore-confirm");
    const submit = el("dm-restore-submit");
    if (idEl) idEl.textContent = id;
    if (phEl) phEl.textContent = phrase;
    if (verEl) verEl.textContent = b?.app_version || "-";
    if (input) input.value = "";
    if (submit) submit.disabled = true;
    el("dm-restore-modal")?.showModal?.();
  }

  function onRestoreInput() {
    const phrase = features.restore_confirm_phrase || "RESTORE";
    const submit = el("dm-restore-submit");
    if (submit) submit.disabled = el("dm-restore-confirm")?.value !== phrase;
  }

  async function submitRestore() {
    const phrase = features.restore_confirm_phrase || "RESTORE";
    if (el("dm-restore-confirm")?.value !== phrase || !restoreTarget) return;
    const id = restoreTarget;
    const version = el("dm-restore-version")?.textContent || "-";
    if (
      !window.confirm(
        t("Replace the live database schema with backup {{id}} (app version {{version}})? A protective backup is taken first. This cannot be undone from the UI.", {
          id,
          version,
        }),
      )
    ) {
      return;
    }
    el("dm-restore-modal")?.close?.();
    await runBusy(async () => {
      try {
        const task = await service.restoreBackup(id, { confirm: phrase }, newIdempotencyKey());
        toast(t("Restore queued. Follow its progress in the operations log."), "success");
        trackTask(task);
        startPolling();
        if (view === "operations") void loadTasks();
      } catch (err) {
        fail(err);
      }
    });
  }

  // ---- policy (Cron Triggers) -----------------------------------------------------------------------------------
  const cronInputs = {};

  function mountPolicyCronInputs() {
    for (const job of ["backup", "cleanup"]) {
      const input = el(`dm-pol-${job}-cron`);
      if (!input || cronInputs[job]) continue;
      cronInputs[job] = mountCronInput({
        input,
        preset: el(`dm-pol-${job}-preset`),
        previewEl: el(`dm-pol-${job}-preview`),
        errorEl: el(`dm-pol-${job}-error`),
        warningEl: el(`dm-pol-${job}-warn`),
        preview: (cron, signal) => service.previewSchedule(cron, signal),
        formatTime,
      });
    }
  }

  function showNextRuns(data) {
    const line = (id, text) => {
      const node = el(id);
      if (node) node.textContent = text;
    };
    line(
      "dm-pol-next",
      data.next_scheduled_backup
        ? t("Next scheduled backup: {{time}}", { time: formatTime(data.next_scheduled_backup) })
        : t("Scheduled backups are off."),
    );
    line(
      "dm-pol-next-cleanup",
      data.next_scheduled_cleanup
        ? t("Next scheduled cleanup: {{time}}", { time: formatTime(data.next_scheduled_cleanup) })
        : t("Scheduled cleanup is off."),
    );
  }

  async function loadPolicy() {
    try {
      const data = await service.getPolicy();
      const p = data.policy || {};
      const set = (id, val, isCheck) => {
        const node = el(id);
        if (!node) return;
        if (isCheck) node.checked = Boolean(val);
        else node.value = val ?? "";
      };
      mountPolicyCronInputs();
      set("dm-pol-backup-enabled", p.backup?.enabled, true);
      set("dm-pol-backup-grace", p.backup?.misfire_grace_minutes ?? 120, false);
      set("dm-pol-quiesce", p.backup?.quiesce, true);
      set("dm-pol-seed", p.backup?.include_seed !== false, true);
      set("dm-pol-cleanup-enabled", p.cleanup?.enabled, true);
      set("dm-pol-cleanup-grace", p.cleanup?.misfire_grace_minutes ?? 720, false);
      set("dm-pol-keep-last", p.retention?.keep_last ?? 7, false);
      set("dm-pol-keep-days", p.retention?.keep_days ?? 30, false);
      set("dm-pol-ops-log-days", p.ops_log_retain_days ?? 90, false);
      await Promise.all([
        cronInputs.backup?.setValue(p.backup?.cron ?? "0 2 * * *"),
        cronInputs.cleanup?.setValue(p.cleanup?.cron ?? "30 3 * * *"),
      ]);
      const note = el("dm-pol-migrated");
      if (note) {
        note.textContent = p.migration_note
          ? t("The old backup interval ({{old}}) could not be converted exactly and was set to daily 02:00. Check it, then change anything to save.", { old: p.migration_note.replace("interval_hours=", "") + " h" })
          : "";
        note.classList.toggle("hidden", !p.migration_note);
      }
      showNextRuns(data);
    } catch (err) {
      fail(err);
    }
  }

  // The policy form has no Save button: a change is stored when the field is left (checkboxes: at once).
  const POLICY_FIELDS = [
    { id: "dm-pol-backup-grace", min: 0, max: 10080 },
    { id: "dm-pol-cleanup-grace", min: 0, max: 10080 },
    { id: "dm-pol-keep-last", min: 1, max: 365 },
    { id: "dm-pol-keep-days", min: 1, max: 3650 },
    { id: "dm-pol-ops-log-days", min: 0, max: 3650 },
  ];
  let policySaving = false;
  let policyAgain = false;

  /** The form as a request body; null when a number is out of range; false when a Cron expression is not acceptable. */
  async function readPolicyForm() {
    for (const f of POLICY_FIELDS) {
      const node = el(f.id);
      const n = Number(node?.value);
      if (!node || node.value === "" || !Number.isInteger(n) || n < f.min || n > f.max) {
        toast(t("Enter a whole number from {{min}} to {{max}}.", { min: f.min, max: f.max }), "error");
        return null;
      }
    }
    for (const job of ["backup", "cleanup"]) {
      await cronInputs[job]?.flush(); // make sure the shown preview belongs to the value being saved
      if (cronInputs[job] && !cronInputs[job].isValid()) {
        // Keep what the user typed: the reason is shown under the field, nothing is saved or reloaded.
        toast(el(`dm-pol-${job}-error`)?.textContent || t("Invalid Cron expression."), "error");
        return false;
      }
    }
    const checked = (id) => Boolean(el(id)?.checked);
    const num = (id) => Number(el(id).value);
    return {
      backup: {
        enabled: checked("dm-pol-backup-enabled"),
        cron: cronInputs.backup.getValue(),
        quiesce: checked("dm-pol-quiesce"),
        include_seed: checked("dm-pol-seed"),
        misfire_grace_minutes: num("dm-pol-backup-grace"),
      },
      cleanup: {
        enabled: checked("dm-pol-cleanup-enabled"),
        cron: cronInputs.cleanup.getValue(),
        misfire_grace_minutes: num("dm-pol-cleanup-grace"),
      },
      ops_log_retain_days: num("dm-pol-ops-log-days"),
      retention: { keep_last: num("dm-pol-keep-last"), keep_days: num("dm-pol-keep-days") },
    };
  }

  async function savePolicy() {
    if (policySaving) {
      policyAgain = true; // one more save with the latest values once the running one is done
      return;
    }
    policySaving = true;
    try {
      do {
        policyAgain = false;
        const body = await readPolicyForm();
        if (body === false) return; // an invalid Cron stays in the field with its inline error
        if (!body) {
          await loadPolicy(); // a number out of range: show what is really stored
          return;
        }
        try {
          const data = await service.putPolicy(body);
          toast(t("Policy saved."), "success");
          showNextRuns(data);
          for (const w of data.warnings || []) {
            toast(warningLabel(w.code, w.message, w), "warning");
          }
        } catch (err) {
          fail(err);
          await loadPolicy();
          return;
        }
      } while (policyAgain);
    } finally {
      policySaving = false;
    }
  }

  /**
   * Paint the retention-preview box from a cached API payload.
   * Used after Preview cleanup and again on language change (text was baked
   * in via t() once, so the DOM observer cannot re-translate it).
   * @param {object} data
   */
  function renderCleanupPreview(data) {
    if (!data) return;
    const box = el("dm-pol-preview-box");
    const summary = el("dm-pol-preview-summary");
    const list = el("dm-pol-preview-list");
    if (box) box.classList.remove("hidden");
    if (summary) {
      const parts = [
        t("Would delete {{count}} backup(s), freeing {{size}}.", {
          count: data.would_delete_count ?? 0,
          size: formatBytes(data.would_free_bytes || 0),
        }),
      ];
      if ((data.would_delete_seed_count ?? 0) > 0) {
        parts.push(
          t("Would delete {{count}} standalone seed file(s).", {
            count: data.would_delete_seed_count,
          }),
        );
      }
      if (Number(data.ops_log_retain_days) > 0) {
        parts.push(
          t("Would remove {{count}} operations log line(s) older than {{days}} days.", {
            count: data.would_prune_log_lines ?? 0,
            days: data.ops_log_retain_days,
          }),
        );
        if ((data.would_prune_tasks ?? 0) > 0) {
          parts.push(
            t("Would remove {{count}} finished task record(s).", {
              count: data.would_prune_tasks,
            }),
          );
        }
      }
      summary.textContent = parts.join(" ");
    }
    if (list) {
      const rows = [
        ...(data.would_delete || []).map(
          (x) => `<li>${escapeHTML(x.backup_id)} · ${escapeHTML(formatBytes(x.size_bytes || 0))}</li>`,
        ),
        ...(data.would_delete_seeds || []).map(
          (x) =>
            `<li>${escapeHTML(
              t("{{id}} (seed) · {{size}}", {
                id: x.seed_id,
                size: formatBytes(x.size_bytes || 0),
              }),
            )}</li>`,
        ),
      ];
      list.innerHTML =
        rows.join("") || `<li>${escapeHTML(t("No backups would be deleted."))}</li>`;
    }
  }

  async function previewCleanup() {
    await runBusy(async () => {
      try {
        // Persist the form first so the preview matches what the user just typed.
        try {
          await savePolicy();
        } catch (_) {
          /* still attempt preview with whatever is already stored */
        }
        const data = await service.retentionPreview();
        lastCleanupPreview = data;
        renderCleanupPreview(data);
      } catch (err) {
        fail(err);
      }
    });
  }

  async function runCleanupNow() {
    if (!window.confirm(t("Run cleanup now? This permanently deletes the old backups listed in the preview and removes old operations log lines."))) return;
    await runBusy(async () => {
      try {
        await savePolicy();
        const task = await service.runCleanup(newIdempotencyKey());
        toast(t("Cleanup queued. Follow its progress in the operations log."), "success");
        trackTask(task);
        startPolling();
      } catch (err) {
        fail(err);
      }
    });
  }

  function bind() {
    if (bound) return;
    bound = true;
    el("dm-token-save")?.addEventListener("click", () => void unlock(el("dm-token")?.value));
    el("dm-token")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void unlock(e.target.value);
    });
    el("dm-lock")?.addEventListener("click", () => lock());
    el("dm-refresh")?.addEventListener("click", () => void refreshAll());
    root.querySelectorAll?.(".dm-subtab").forEach((b) =>
      b.addEventListener("click", () => {
        setView(b.dataset.dm);
        viewChangeListener?.(view);
      }),
    );
    el("dm-maint-toggle")?.addEventListener("click", () => void toggleMaintenance());

    for (const [id, key] of [["dm-filter-status", "status"], ["dm-filter-trigger", "trigger"]]) {
      el(id)?.addEventListener("change", (e) => {
        filters[key] = e.target.value;
        backups.offset = 0;
        void loadBackups();
      });
    }
    let searchTimer = null;
    el("dm-filter-q")?.addEventListener("input", (e) => {
      filters.q = e.target.value.trim();
      backups.offset = 0;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => void loadBackups(), 300);
    });

    el("dm-backup-new")?.addEventListener("click", openBackupModal);
    el("dm-backup-form")?.addEventListener("submit", (e) => void submitBackup(e));
    el("dm-backup-cancel")?.addEventListener("click", () => closeModal("dm-backup-modal"));
    el("dm-delete-confirm")?.addEventListener("input", onDeleteInput);
    el("dm-delete-form")?.addEventListener("submit", (e) => void submitDelete(e));
    el("dm-delete-copy-id")?.addEventListener("click", () => {
      fillConfirmFromId("dm-delete-id", "dm-delete-confirm", onDeleteInput);
    });
    el("dm-delete-cancel")?.addEventListener("click", () => closeModal("dm-delete-modal"));
    el("dm-detail-close")?.addEventListener("click", () => closeModal("dm-detail-modal"));
    el("dm-task-close")?.addEventListener("click", () => closeModal("dm-task-modal"));
    el("dm-backups-tbody")?.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-action]");
      if (!btn || btn.disabled) return;
      const id = btn.dataset.id;
      if (btn.dataset.action === "download") void downloadBackup(id);
      else if (btn.dataset.action === "download-seed") void downloadSeedFile(id);
      else if (btn.dataset.action === "verify") void verifyBackup(id);
      else if (btn.dataset.action === "delete") openDeleteModal(id);
      else if (btn.dataset.action === "restore") openRestoreModal(id);
      else if (btn.dataset.action === "detail") void showDetail(id);
    });

    el("dm-task-filter-status")?.addEventListener("change", (e) => {
      taskFilters.status = e.target.value || "";
      tasksPage.offset = 0;
      void loadTasks();
    });
    el("dm-task-filter-type")?.addEventListener("change", (e) => {
      taskFilters.type = e.target.value || "";
      tasksPage.offset = 0;
      void loadTasks();
    });
    el("dm-task-filter-q")?.addEventListener("input", (e) => {
      taskFilters.q = (e.target.value || "").trim();
      tasksPage.offset = 0;
      void loadTasks();
    });
    el("dm-audit-filter-action")?.addEventListener("change", (e) => {
      auditFilters.action = e.target.value || "";
      auditPage.offset = 0;
      void loadAudit();
    });
    el("dm-audit-filter-result")?.addEventListener("change", (e) => {
      auditFilters.result = e.target.value || "";
      auditPage.offset = 0;
      void loadAudit();
    });
    el("dm-audit-filter-q")?.addEventListener("input", (e) => {
      auditFilters.q = (e.target.value || "").trim();
      auditPage.offset = 0;
      void loadAudit();
    });

    el("dm-tasks-tbody")?.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-action]");
      if (!btn) return;
      if (btn.dataset.action === "task-detail") void showTask(btn.dataset.id);
      else if (btn.dataset.action === "task-cancel") void cancelTask(btn.dataset.id);
    });
    el("dm-restore-confirm")?.addEventListener("input", onRestoreInput);
    el("dm-restore-submit")?.addEventListener("click", () => void submitRestore());
    el("dm-view-policy")?.addEventListener("change", (e) => {
      if (e.target?.closest?.("input")) void savePolicy();
    });
    el("dm-pol-preview")?.addEventListener("click", () => void previewCleanup());
    el("dm-pol-run-cleanup")?.addEventListener("click", () => void runCleanupNow());
    el("dm-seed-export-server")?.addEventListener("click", () => void exportSeedToServer());
    el("dm-seed-filter-source")?.addEventListener("change", (e) => {
      seedFilters.source = e.target.value || "";
      seedsOffset = 0;
      renderSeeds();
    });
    el("dm-seed-filter-q")?.addEventListener("input", (e) => {
      seedFilters.q = (e.target.value || "").trim();
      seedsOffset = 0;
      renderSeeds();
    });
    el("dm-si-from")?.addEventListener("change", onSeedImportFromChange);
    el("dm-seed-import-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      void applySeedImport();
    });
    el("dm-si-cancel")?.addEventListener("click", () => closeModal("dm-seed-import-modal"));
    el("dm-seed-delete-confirm")?.addEventListener("input", onSeedDeleteInput);
    el("dm-seed-delete-form")?.addEventListener("submit", (e) => void submitSeedDelete(e));
    el("dm-seed-delete-copy-id")?.addEventListener("click", () => {
      fillConfirmFromId("dm-seed-delete-id", "dm-seed-delete-confirm", onSeedDeleteInput);
    });
    el("dm-seed-delete-cancel")?.addEventListener("click", () => closeModal("dm-seed-delete-modal"));
    el("dm-seeds-tbody")?.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-action]");
      if (!btn || btn.disabled) return;
      const id = btn.dataset.id;
      if (btn.dataset.action === "seed-download") void downloadSeedFile(id);
      else if (btn.dataset.action === "seed-import") openSeedImportModal(id);
      else if (btn.dataset.action === "seed-delete") openSeedDeleteModal(id);
    });

    // Rows, pager and status labels are built in JS: repaint them when the language changes.
    window.addEventListener("ug:languagechange", () => {
      if (!authorized || !isActive) return;
      if (view === "backups") renderBackups();
      else if (view === "seed") renderSeeds();
      else if (view === "operations") {
        void loadTasks();
        void loadAudit();
      } else if (view === "policy") {
        Object.values(cronInputs).forEach((c) => c.refresh());
        void loadPolicy();
        // Preview summary/list were written with t() at click time; re-paint
        // from the cached API payload so language switches update them.
        if (lastCleanupPreview) renderCleanupPreview(lastCleanupPreview);
      }
      else if (view === "overview") void loadOverview();
    });
  }

  // ---- lifecycle --------------------------------------------------------------------------------------------------
  async function start(config = {}) {
    if (config.api_base_url) setApiBase(config.api_base_url);
    bind();
  }

  /** Called whenever the Data tab is shown. Nothing is requested before that. */
  async function reload() {
    isActive = true;
    bind();
    if (!tokenStore.get()) {
      showGate();
      return;
    }
    if (!authorized) {
      await unlock(tokenStore.get());
      return;
    }
    await refreshAll();
    if (seenActive.size) startPolling();
  }

  function deactivate() {
    isActive = false;
    stopPolling();
  }

  return {
    start,
    reload,
    deactivate,
    setApiBase,
    // exposed for tests and for the admin shell
    unlock,
    lock,
    pollOnce,
    setView,
    getView: () => view,
    onViewChange: (listener) => {
      viewChangeListener = listener;
    },
    refreshAll,
  };
}
