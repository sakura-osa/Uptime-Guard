/**
 * ProxyEditor
 * ----------------------------------------------------------------
 * Structured editor for the checkers.proxies settings array.
 *
 * Same contract and front end as ScheduleEditor / RecoveryNotifyEditor /
 * ModuleLevelsEditor:
 *   - the input becomes a hidden value holder; EditField renders the chip summary
 *     and the edit button next to it (see EditField.js),
 *   - the modal edits a local copy, Confirm writes JSON back to the input and
 *     dispatches a bubbling "change" event, so the settings form stays responsible
 *     for persistence through PATCH /api/v1/config/settings/checkers,
 *   - EditorGuard provides the shared modal behaviour: change summary, "discard
 *     unsaved changes?" prompt, Confirm only when there is something valid to save.
 *
 * IDs are generated automatically and kept hidden because entities reference them. Names
 * are optional; when omitted, the UI derives a readable label from the URL. Rows with
 * duplicate IDs or a missing/invalid URL block Confirm; blank rows are dropped.
 *
 * Proxy shape:
 *   {
 *     id: "default",
 *     name: "win11-proxy",
 *     url: "http://proxy.example.invalid:7890",
 *     enabled: true,
 *     is_default: true
 *   }
 *
 * Options:
 *   title      string   modal heading / button label
 *   maxChips   number   summary chips shown before "+N more" (default 3)
 *   emptyText  string   summary text when no proxy is configured
 */

import { t, N_ } from "../i18n.js";
import { escapeHtml, mountEditField, renderChipSummary } from "./EditField.js";
import { createEditorGuard } from "./EditorGuard.js";
import { iconAdd, iconDelete } from "../utils/icons.js";

let uid = 0;
const nextId = () => `proxy-row-${++uid}`;

function newProxyId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `px_${uuid}`;
  return `px_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function displayName(proxy) {
  const name = String(proxy?.name ?? "").trim();
  if (name) return name;
  const url = String(proxy?.url ?? "").trim();
  try {
    const parsed = new URL(url);
    return parsed.host || url || t("Unnamed proxy");
  } catch (_) {
    return url || t("Unnamed proxy");
  }
}

const DEFAULTS = {
  title: N_("Edit proxies"),
  maxChips: 3,
  emptyText: N_("No proxies configured"),
};

const plusSvg = iconAdd();
const trashSvg = iconDelete(14);
const warnSvg =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/></svg>';

// ---------- value <-> rows ----------
function normalizeProxy(proxy = {}) {
  return {
    id: String(proxy.id ?? "").trim(),
    name: String(proxy.name ?? "").trim(),
    url: String(proxy.url ?? "").trim(),
    enabled: proxy.enabled !== false,
    is_default: proxy.is_default === true,
  };
}

function parseValue(text) {
  try {
    const value = JSON.parse(String(text || "").trim() || "[]");
    return Array.isArray(value)
      ? value.filter((p) => p && typeof p === "object" && !Array.isArray(p)).map(normalizeProxy)
      : [];
  } catch (_) {
    return [];
  }
}

function makeProxy() {
  return {
    rowId: nextId(),
    id: newProxyId(),
    name: "",
    url: "",
    enabled: true,
    is_default: false,
  };
}

function toRows(value) {
  return value.map((p) => {
    const normalized = normalizeProxy(p);
    // Keep every existing ID unchanged: Entity.proxy_id stores this value.
    // Only legacy entries that never had an ID receive a generated one.
    if (!normalized.id) normalized.id = newProxyId();
    return { ...normalized, rowId: nextId() };
  });
}

// Text fields are kept exactly as typed while editing (trimming per keystroke
// would swallow a space typed at the end, e.g. "My proxy"); they are trimmed for
// validation, comparison and on save.
const trimmed = (row) => ({ id: row.id.trim(), name: row.name.trim(), url: row.url.trim() });

// A row with nothing entered counts as absent (ignored, dropped on Confirm).
const isBlank = (row) => {
  const t = trimmed(row);
  return !t.name && !t.url;
};

function rowIssues(row, rows) {
  const t = trimmed(row);
  const issues = [];
  if (rows.some((r) => r.rowId !== row.rowId && r.id.trim() === t.id)) issues.push("Duplicate internal ID");
  if (!t.url) issues.push("URL is required");
  else {
    try {
      const parsed = new URL(t.url);
      if (!parsed.protocol || !parsed.hostname) issues.push("Enter a valid proxy URL, including scheme and host");
    } catch (_) {
      issues.push("Enter a valid proxy URL, including scheme and host");
    }
  }
  return issues;
}

function serialize(rows) {
  return JSON.stringify(
    rows
      .filter((r) => !isBlank(r))
      .map((r) => ({ ...trimmed(r), enabled: !!r.enabled, is_default: !!r.is_default })),
  );
}

const canon = (row) => {
  const t = trimmed(row);
  return [t.id, t.name, t.url, row.enabled ? 1 : 0, row.is_default ? 1 : 0].join("\u0001");
};

// ---------- shared DOM (built once, reused by every attached input) ----------
let dom = null;
let guard = null;
let session = null; // { input, opts, rows }

function ensureDom() {
  if (dom) return dom;

  const overlay = document.createElement("div");
  overlay.id = "proxy-editor-overlay";
  overlay.className =
    "fixed inset-0 z-[200] hidden items-center justify-center bg-black/60 p-4";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
    <div class="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl border border-base-content/15 bg-base-100 p-3 sm:p-4 shadow-2xl text-base-content pointer-events-auto min-w-0">
      <div class="flex items-center gap-2">
        <h2 id="proxy-editor-title" class="text-title font-semibold min-w-0 truncate"></h2>
        <span id="proxy-editor-count" class="ml-auto text-caption text-muted shrink-0"></span>
        <button type="button" id="proxy-editor-close" class="btn btn-ghost btn-sm btn-square shrink-0" title="${escapeHtml(t("Close"))}">✕</button>
      </div>

      <div id="proxy-editor-main" class="min-w-0">
      <div class="mt-2 min-w-0">
        <!-- Desktop column headers only -->
        <div class="hidden sm:grid grid-cols-[1.2fr_minmax(0,2fr)_4.5rem_4.5rem_5.5rem] items-center gap-2 border-b border-base-content/10 px-1 pb-1 text-caption text-muted">
          <span>${t("Name (optional)")}</span>
          <span>${t("URL")}</span>
          <span class="text-center">${t("Enabled")}</span>
          <span class="text-center">${t("Default")}</span>
          <span></span>
        </div>
        <div id="proxy-editor-rows" class="max-h-[55vh] overflow-y-auto overflow-x-clip divide-y divide-base-content/10 sm:divide-y-0"></div>
      </div>

      <button type="button" id="proxy-editor-add-first" class="btn btn-outline btn-sm mt-2 hidden w-full">${t("+ Add proxy")}</button>
      </div>

      <div id="proxy-editor-delete-review" class="mt-3 hidden rounded-lg border border-warning/30 bg-warning/5 p-3">
        <h3 class="font-semibold text-body">${t("Replace references before deleting")}</h3>
        <p class="mt-1 text-caption text-muted">${t("Each selection applies to every entity referencing that proxy. Choose another proxy or disable proxy use.")}</p>
        <div id="proxy-editor-delete-choices" class="mt-3 space-y-3"></div>
        <button type="button" id="proxy-editor-delete-back" class="btn btn-ghost btn-sm mt-3">${t("Back to proxies")}</button>
      </div>

      <div id="proxy-editor-footer" class="mt-3 flex flex-col-reverse gap-2 border-t border-base-content/10 pt-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex min-w-0 flex-col gap-0.5">
          <span id="proxy-editor-changes" class="text-caption text-muted"></span>
          <span id="proxy-editor-note" class="text-caption text-warning"></span>
        </div>
        <div class="flex w-full gap-2 sm:ml-auto sm:w-auto">
          <button type="button" id="proxy-editor-cancel" class="btn btn-ghost btn-sm flex-1 sm:flex-none">${t("Cancel")}</button>
          <button type="button" id="proxy-editor-confirm" class="btn btn-primary btn-sm flex-1 sm:flex-none">${t("Confirm")}</button>
        </div>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  dom = {
    overlay,
    title: overlay.querySelector("#proxy-editor-title"),
    count: overlay.querySelector("#proxy-editor-count"),
    rows: overlay.querySelector("#proxy-editor-rows"),
    main: overlay.querySelector("#proxy-editor-main"),
    deleteReview: overlay.querySelector("#proxy-editor-delete-review"),
    deleteChoices: overlay.querySelector("#proxy-editor-delete-choices"),
    deleteBack: overlay.querySelector("#proxy-editor-delete-back"),
    addFirst: overlay.querySelector("#proxy-editor-add-first"),
    note: overlay.querySelector("#proxy-editor-note"),
    footer: overlay.querySelector("#proxy-editor-footer"),
    changes: overlay.querySelector("#proxy-editor-changes"),
    close: overlay.querySelector("#proxy-editor-close"),
    cancel: overlay.querySelector("#proxy-editor-cancel"),
    confirm: overlay.querySelector("#proxy-editor-confirm"),
  };

  guard = createEditorGuard({
    footer: dom.footer,
    summaryEl: dom.changes,
    confirmBtn: dom.confirm,
    rowsEl: dom.rows,
    fallbackEl: dom.addFirst,
    getRows: () => (session ? session.rows : []),
    id: (r) => r.rowId,
    canon,
    isBlank,
    onClose: closeModal,
  });

  bindStaticEvents();
  return dom;
}

// ---------- rendering ----------
// Builds the row inputs. Called when the set of rows changes (open / add / remove),
// never while typing; typing only goes through updateIndicators().
function renderRows() {
  const d = ensureDom();

  d.rows.innerHTML = session.rows
    .map(
      (row) => `
      <div
        class="proxy-editor-row min-w-0 text-caption
               flex flex-col gap-2 rounded-xl border border-base-content/10 bg-base-200/30 p-3 mb-2
               sm:mb-0 sm:rounded-none sm:border-0 sm:border-b sm:border-base-content/10 sm:bg-transparent
               sm:grid sm:grid-cols-[1.2fr_minmax(0,2fr)_4.5rem_4.5rem_5.5rem] sm:items-center sm:gap-2 sm:px-1 sm:py-1.5"
        data-row-id="${escapeHtml(row.rowId)}"
      >
        <div class="min-w-0">
          <label class="mb-0.5 block text-caption text-muted sm:hidden">${t("Name (optional)")}</label>
          <input data-field="name" value="${escapeHtml(row.name)}" class="input input-bordered input-sm w-full" placeholder="${escapeHtml(t("Auto from URL"))}" autocomplete="off" aria-label="${escapeHtml(t("Optional proxy display name"))}" />
        </div>
        <div class="min-w-0">
          <label class="mb-0.5 block text-caption text-muted sm:hidden">${t("URL")}</label>
          <input data-field="url" value="${escapeHtml(row.url)}" class="input input-bordered input-sm w-full" placeholder="http://host:port" autocomplete="off" spellcheck="false" aria-label="${escapeHtml(t("Proxy URL"))}" />
        </div>
        <div class="flex flex-wrap items-center justify-between gap-3 sm:contents">
          <label class="flex items-center gap-2 sm:justify-center">
            <span class="text-caption text-muted sm:hidden">${t("Enabled")}</span>
            <input data-field="enabled" type="checkbox" class="toggle toggle-sm" ${row.enabled ? "checked" : ""} aria-label="${escapeHtml(t("Enabled"))}" />
          </label>
          <label class="flex items-center gap-2 sm:justify-center">
            <span class="text-caption text-muted sm:hidden">${t("Default")}</span>
            <input data-field="is_default" type="radio" name="proxy-editor-default" class="radio radio-sm" ${row.is_default ? "checked" : ""} aria-label="${escapeHtml(t("Default proxy"))}" />
          </label>
          <div class="ml-auto flex items-center gap-0.5 sm:ml-0 sm:justify-center">
            <span data-issue class="text-warning"></span>
            <button type="button" data-action="add" class="btn btn-ghost btn-sm btn-square hover:text-primary" title="${escapeHtml(t("Add proxy below"))}" aria-label="${escapeHtml(t("Add proxy below"))}">${plusSvg}</button>
            <button type="button" data-action="remove" class="btn btn-ghost btn-sm btn-square hover:text-error" title="${escapeHtml(t("Remove proxy"))}" aria-label="${escapeHtml(t("Remove proxy"))}">${trashSvg}</button>
          </div>
        </div>
      </div>`,
    )
    .join("");

  d.addFirst.classList.toggle("hidden", session.rows.length > 0);
  updateIndicators();
}

// Warning marks, error outlines, default highlight, counters and the Confirm state,
// refreshed in place so inputs keep their focus and caret.
function updateIndicators() {
  const d = ensureDom();
  const rows = session.rows;
  let errors = 0;

  for (const row of rows) {
    const issues = isBlank(row) ? [] : rowIssues(row, rows);
    if (issues.length) errors++;

    const wrap = d.rows.querySelector(`[data-row-id="${row.rowId}"]`);
    if (!wrap) continue;
    const t = trimmed(row);
    const flag = !isBlank(row);
    wrap.querySelector('[data-field="name"]').classList.remove("input-error");
    wrap.querySelector('[data-field="url"]').classList.toggle("input-error", flag && issues.some((issue) => issue.includes("URL")));
    wrap.classList.toggle("bg-primary/10", !!row.is_default);

    const mark = wrap.querySelector("[data-issue]");
    mark.innerHTML = issues.length ? warnSvg : "";
    mark.title = issues.join(" · ");
  }

  const live = rows.filter((r) => !isBlank(r)).length;
  const defaults = rows.filter((r) => r.is_default).length;

  d.count.textContent = live === 1 ? t("{{n}} proxy", { n: live }) : t("{{n}} proxies", { n: live });
  d.note.textContent = errors
    ? t("{{n}} row(s) need attention before saving.", { n: errors })
    : defaults > 1
      ? t("Only one proxy can be the default.")
      : "";

  guard.refresh({ errors, blockReason: defaults > 1 ? t("Only one proxy can be the default") : "" });
}

// ---------- events ----------
function bindStaticEvents() {
  const d = dom;
  const rowOf = (el) => session.rows.find((r) => r.rowId === el.closest("[data-row-id]")?.dataset.rowId);

  d.rows.addEventListener("input", (e) => {
    const field = e.target.dataset.field;
    if (!session || !["name", "url"].includes(field)) return;
    const row = rowOf(e.target);
    if (!row) return;
    row[field] = e.target.value; // as typed; trimmed when validated / saved
    updateIndicators();
  });

  d.rows.addEventListener("change", (e) => {
    const field = e.target.dataset.field;
    if (!session || !["enabled", "is_default"].includes(field)) return;
    const row = rowOf(e.target);
    if (!row) return;

    if (field === "enabled") row.enabled = e.target.checked;
    if (field === "is_default") session.rows.forEach((r) => { r.is_default = r.rowId === row.rowId; });
    updateIndicators();
  });

  d.rows.addEventListener("click", (e) => {
    if (!session) return;
    const row = rowOf(e.target);
    if (!row) return;

    if (e.target.closest('[data-action="add"]')) {
      const index = session.rows.findIndex((r) => r.rowId === row.rowId);
      const newRow = makeProxy();
      session.rows.splice(index + 1, 0, newRow);
      renderRows();
      d.rows.querySelector(`[data-row-id="${newRow.rowId}"] [data-field="url"]`)?.focus();
    } else if (e.target.closest('[data-action="remove"]')) {
      session.rows = session.rows.filter((r) => r.rowId !== row.rowId);
      renderRows();
    }
  });

  d.addFirst.addEventListener("click", () => {
    if (!session) return;
    const row = makeProxy();
    session.rows.push(row);
    renderRows();
    d.rows.querySelector(`[data-row-id="${row.rowId}"] [data-field="url"]`)?.focus();
  });

  d.close.addEventListener("click", () => guard.requestClose("button"));
  d.cancel.addEventListener("click", () => guard.requestClose("button"));
  d.confirm.addEventListener("click", confirmModal);
  d.deleteBack.addEventListener("click", () => showDeleteReview(false));
  d.overlay.addEventListener("mousedown", (e) => {
    if (e.target === d.overlay) guard.requestClose("overlay");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && session) guard.requestClose("escape");
  });
}

// ---------- modal lifecycle ----------
function openModal(input, opts) {
  const d = ensureDom();
  const parsed = parseValue(input.value);
  session = {
    input,
    opts,
    rows: toRows(parsed),
    originalIds: new Set(parsed.map((p) => String(p.id || "").trim()).filter(Boolean)),
    pendingDelete: null,
    reviewingDelete: false,
  };

  d.title.textContent = t(opts.title);

  // The modal DOM is shared across openings. Reset the delete-review view before
  // rendering a new session so a completed/cancelled replacement flow cannot
  // leave the next opening on the stale "Replace references before deleting" screen.
  d.main.classList.remove("hidden");
  d.deleteReview.classList.add("hidden");
  d.confirm.textContent = t("Confirm");
  d.confirm.disabled = false;
  d.pendingDelete = null;
  session.pendingDelete = null;
  session.reviewingDelete = false;

  guard.begin(session.rows, { opener: document.activeElement });
  renderRows();
  d.overlay.classList.remove("hidden");
  d.overlay.classList.add("flex");
  d.overlay.style.display = "flex";
  try {
    document.documentElement.classList.add("overflow-hidden");
  } catch (_) { }
  guard.focusFirst();
}

function closeModal() {
  if (!session) return;
  const d = ensureDom();
  d.overlay.classList.add("hidden");
  d.overlay.classList.remove("flex");
  d.overlay.style.display = "none";
  try {
    document.documentElement.classList.remove("overflow-hidden");
  } catch (_) { }
  session = null;
  guard.end();
}

async function confirmModal() {
  if (!session || ensureDom().confirm.disabled) return;

  if (session.reviewingDelete) {
    await applyReviewedDelete();
    return;
  }

  const currentIds = new Set(session.rows.filter((r) => !isBlank(r)).map((r) => r.id.trim()));
  const removed = [...session.originalIds].filter((id) => !currentIds.has(id));
  if (!removed.length) {
    commitOrdinaryChanges();
    return;
  }

  try {
    const usage = typeof session.opts.getProxyUsage === "function"
      ? await session.opts.getProxyUsage(removed)
      : {};
    const referenced = removed.filter((id) => Number(usage?.[id] || 0) > 0);
    if (!referenced.length) {
      // Even unreferenced deletions go through the atomic endpoint, so the
      // backend can re-check references at commit time and close race windows.
      session.pendingDelete = { removed, usage, choices: Object.fromEntries(removed.map((id) => [id, "__auto__"])) };
      await applyReviewedDelete();
      return;
    }
    session.pendingDelete = { removed, usage, choices: Object.fromEntries(removed.map((id) => [id, usage?.[id] ? "" : "__auto__"])) };
    renderDeleteChoices(referenced);
    showDeleteReview(true);
  } catch (error) {
    session.opts.onError?.(error);
  }
}

function commitOrdinaryChanges() {
  if (!session) return;
  session.input.value = serialize(session.rows);
  session.input.dispatchEvent(new Event("change", { bubbles: true }));
  closeModal();
}

function renderDeleteChoices(referencedIds) {
  const d = ensureDom();
  const removed = session.pendingDelete.removed;
  const original = parseValue(session.input.value);
  const deleted = new Map(original.map((p) => [String(p.id), p]));
  const retained = session.rows.filter((r) => !isBlank(r));
  d.deleteChoices.innerHTML = referencedIds.map((id) => {
    const proxy = deleted.get(id) || { id, name: "", url: "" };
    const count = Number(session.pendingDelete.usage[id] || 0);
    const options = [
      `<option value="" selected disabled>${escapeHtml(t("Choose replacement…"))}</option>`,
      `<option value="off">${escapeHtml(t("Do not use a proxy"))}</option>`,
      ...retained.filter((p) => p.id !== id).map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(displayName(p))}${p.enabled ? "" : escapeHtml(t(" (disabled)"))}</option>`),
    ].join("");
    return `<label class="block text-body">
      <span class="block font-medium">${escapeHtml(displayName(proxy))} <span class="text-muted font-normal">${escapeHtml(t("· {{count}} referencing entity", { count }))}</span></span>
      <select data-replacement-for="${escapeHtml(id)}" class="select select-bordered select-sm mt-1 w-full">${options}</select>
    </label>`;
  }).join("");
  d.deleteChoices.querySelectorAll("select[data-replacement-for]").forEach((select) => {
    select.addEventListener("change", () => {
      session.pendingDelete.choices[select.dataset.replacementFor] = select.value === "off" ? "off" : select.value;
    });
  });
}

function showDeleteReview(show) {
  if (!session) return;
  const d = ensureDom();
  session.reviewingDelete = show;
  d.main.classList.toggle("hidden", show);
  d.deleteReview.classList.toggle("hidden", !show);
  d.confirm.textContent = show ? t("Apply and delete") : t("Confirm");
  if (!show) {
    session.pendingDelete = null;
    updateIndicators();
  }
}

async function applyReviewedDelete() {
  if (!session || !session.pendingDelete) return;
  const { removed, usage, choices } = session.pendingDelete;
  const replacements = {};
  for (const id of removed) {
    const choice = choices[id] ?? "__auto__";
    if (Number(usage?.[id] || 0) > 0 && !choice) {
      session.opts.onError?.(new Error(t("Choose a replacement for {{id}}, or select “Do not use a proxy”.", { id })));
      return;
    }
    replacements[id] = choice === "__auto__" ? "__auto__" : (choice === "off" || !choice ? null : choice);
  }

  if (typeof session.opts.applyProxyChanges !== "function") {
    session.opts.onError?.(new Error("Proxy deletion handler is not configured"));
    return;
  }

  const d = ensureDom();
  d.confirm.disabled = true;
  d.confirm.textContent = t("Applying…");
  try {
    const value = serialize(session.rows);
    await session.opts.applyProxyChanges({ proxies: JSON.parse(value), replacements });
    session.input.value = value;
    session.input.dispatchEvent(new CustomEvent("change", { bubbles: true, detail: { proxyChangesSaved: true } }));
    session.opts.onApplied?.({ removed, usage });

    // Keep the modal open after the atomic delete/replacement succeeds. Return to
    // the main editor with the saved proxy list as the new clean baseline, so the
    // user can continue managing proxies without reopening the modal.
    session.rows = toRows(JSON.parse(value));
    session.originalIds = new Set(session.rows.map((row) => String(row.id || "").trim()).filter(Boolean));
    session.pendingDelete = null;
    session.reviewingDelete = false;
    d.main.classList.remove("hidden");
    d.deleteReview.classList.add("hidden");
    d.deleteChoices.innerHTML = "";
    d.confirm.textContent = t("Confirm");
    d.confirm.disabled = false;
    guard.begin(session.rows, { opener: d.confirm });
    renderRows();
    updateIndicators();
    guard.focusFirst();
  } catch (error) {
    d.confirm.disabled = false;
    d.confirm.textContent = session.reviewingDelete ? t("Apply and delete") : t("Confirm");
    session.opts.onError?.(error);
  }
}

// ---------- field: summary + edit button (see EditField) ----------
function renderSummary(box, text, opts) {
  renderChipSummary(box, {
    items: parseValue(text),
    maxChips: opts.maxChips,
    emptyText: opts.emptyText,
    tooltipOf: (p) => `${displayName(p)} · ${p.url || t("No URL")}`,
    chipHtml: (p) =>
      `<span class="badge badge-sm max-w-[16rem] gap-1 ${p.is_default ? "badge-primary" : "badge-outline"} ${p.enabled ? "" : "opacity-50"}" title="${p.is_default ? escapeHtml(t("Default proxy")) : ""}">` +
      `<span class="truncate">${escapeHtml(displayName(p))}</span>` +
      `${p.enabled ? "" : `<span class="text-muted">${escapeHtml(t("· Off"))}</span>`}` +
      `</span>`,
  });
}

export function attach(target, options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const els = typeof target === "string"
    ? Array.from(document.querySelectorAll(target))
    : [target];

  els.forEach((el) => {
    if (!el || el.dataset.proxyEditorAttached === "1") return;
    el.dataset.proxyEditorAttached = "1";

    mountEditField(el, {
      ariaLabel: t(opts.title),
      renderSummary: (box, value) => renderSummary(box, value, opts),
      onEdit: () => openModal(el, opts),
    });
  });
}

if (typeof window !== "undefined") {
  window.ProxyEditor = { attach };
}