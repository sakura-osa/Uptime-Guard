/**
 * RecoveryNotifyEditor
 * ----------------------------------------------------------------
 * Field + modal editor for a JSON object mapping check type -> boolean, e.g.:
 *   {"HTTP_LATENCY": false, "HTTP_HEADER": false}
 * meaning "do not send Recovered messages for these check types".
 *
 * The field
 *   Rendered by EditField: the input becomes a hidden value holder (form code
 *   that loads / saves it by name keeps working) and is replaced by a summary and
 *   the app's edit icon button, top aligned:
 *     [ HTTP_LATENCY · Off ] [ HTTP_HEADER · On ] [ +2 more ]            [ ✎ ]
 *   A long summary is cut to the first MAX_CHIPS entries plus "+N more"; the
 *   full list is the tooltip. The summary follows the input's value, including
 *   values assigned from code.
 *
 * The modal
 *   Edits it as rows, one per check type:
 *   [ check type (dropdown) ] [ description ] [ send Recovered on/off ] [+] [-]
 *   Only the types listed are overridden; a type with no row keeps its default
 *   behaviour, so removing a row means "back to default".
 *
 *   Same interaction model as ScheduleEditor: Confirm writes the value back to
 *   the input and dispatches a bubbling "change" event (the settings form saves
 *   on that event), Cancel / Esc / click outside discard. Shared modal behaviour
 *   (change summary, "discard unsaved changes?" prompt, Confirm only when there is
 *   something valid to save) comes from EditorGuard; rows with a problem are
 *   flagged and block Confirm.
 *
 * Usage:
 *   import { attach as recoveryNotifyEditor } from "./RecoveryNotifyEditor.js";
 *   recoveryNotifyEditor('input[name="checkers.recovery_notify"]', {
 *     title: "Recovery notifications",
 *     getCheckTypes: () => service.getCheckTypes(),   // [{ value, description }]
 *   });
 *
 * Options:
 *   title          string    modal heading
 *   getCheckTypes  function  returns (or resolves to) the supported check types
 *                            as [{ value, description }] (strings also accepted).
 *                            Called each time the modal opens; the list is owned
 *                            by the backend, nothing is hard-coded here.
 *   checkTypes     array     static alternative to getCheckTypes
 *   maxChips       number    summary entries shown before "+N more" (default 3)
 *   emptyText      string    summary text when nothing is overridden
 *
 * Styling uses daisyUI/Tailwind utility classes so it inherits the host page's
 * active theme (light/dark) automatically.
 */
import { t, N_ } from "../i18n.js";
import { getCheckTypeLabel } from "../config/constants.js";
import { escapeHtml, mountEditField, renderChipSummary } from "./EditField.js";
import { createEditorGuard } from "./EditorGuard.js";
import { iconAdd, iconDelete } from "../utils/icons.js";

let uid = 0;
const nextId = () => `rn-row-${++uid}`;

const DEFAULTS = {
  title: N_("Recovery notifications"),
  getCheckTypes: null,
  checkTypes: [],
  maxChips: 3,
  emptyText: N_("No overrides: every check type sends Recovered messages"),
};

// ---------- value <-> rows ----------
const normType = (t) => String(t ?? "").trim().toUpperCase();

function makeRow(type = "") {
  return { id: nextId(), type, enabled: false };
}

function parseValue(text) {
  let obj = null;
  try {
    obj = JSON.parse(String(text || "").trim() || "{}");
  } catch (_) {
    obj = null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];

  return Object.entries(obj).map(([type, enabled]) => ({
    id: nextId(),
    type: normType(type),
    enabled: enabled !== false,
  }));
}

function serialize(rows) {
  const out = {};
  for (const r of rows) out[r.type] = !!r.enabled;
  return JSON.stringify(out);
}

function normalizeTypes(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const value = normType(typeof item === "string" ? item : item?.value);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push({ value, description: typeof item === "string" ? "" : String(item?.description ?? "") });
  }
  return out;
}

// ---------- session state (one editor open at a time) ----------
// { input, opts, rows, types, typesState: "loading" | "ready" | "error", token }
let session = null;
let openToken = 0;
let typesCache = null; // last list fetched; shown instantly on the next open, then refreshed

const typeInfo = (type) => (session.types || []).find((t) => t.value === type) || null;

// A row with no check type chosen is treated as absent (ignored, dropped on Confirm).
const isBlank = (row) => !row.type;

function rowIssues(row) {
  const issues = [];
  if (!row.type) {
    issues.push("Select a check type");
    return issues;
  }
  if (session.rows.some((r) => r.id !== row.id && r.type === row.type)) issues.push("Duplicate check type");
  if (session.typesState === "ready" && !typeInfo(row.type)) issues.push("Unknown check type");
  return issues;
}

// ---------- shared DOM (built once, reused by every attached input) ----------
let dom = null;
let guard = null;

const warnSvg =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/></svg>';
const plusSvg = iconAdd();
const trashSvg = iconDelete(14);

function ensureDom() {
  if (dom) return dom;

  const overlay = document.createElement("div");
  overlay.id = "rn-overlay";
  overlay.className = "fixed inset-0 z-[200] hidden items-center justify-center bg-black/60 p-4";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
      <div class="rn-dialog w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-base-content/15 bg-base-100 p-3 sm:p-4 shadow-2xl text-base-content pointer-events-auto min-w-0">
        <div class="flex items-center gap-2">
          <h2 id="rn-title" class="text-title font-semibold min-w-0 truncate"></h2>
          <span id="rn-row-count" class="ml-auto text-caption text-muted shrink-0"></span>
          <button type="button" id="rn-close" class="btn btn-ghost btn-sm btn-square shrink-0" title="${escapeHtml(t("Close"))}">✕</button>
        </div>
        <p id="rn-hint" class="mt-1 text-caption text-muted">
          ${t("Check types not listed here keep their default behaviour (Recovered messages are sent).")}
        </p>
        <div class="mt-2 hidden sm:flex items-center gap-2 px-0.5 text-caption uppercase tracking-wide text-muted">
          <span class="w-44 shrink-0">${t("Check type")}</span>
          <span class="min-w-0 flex-1">${t("Description")}</span>
          <span class="w-24 shrink-0 text-center">${t("Send Recovered")}</span>
          <span class="w-4 shrink-0"></span>
          <span class="w-[3.75rem] shrink-0"></span>
        </div>
        <div id="rn-rows" class="mt-1 max-h-[60vh] divide-y divide-base-content/10 overflow-y-auto overflow-x-clip border-t border-base-content/10"></div>
        <button type="button" id="rn-add-first" class="btn btn-outline btn-sm mt-2 hidden w-full">${t("+ Add check type")}</button>
        <div id="rn-footer" class="mt-3 flex flex-col-reverse gap-2 border-t border-base-content/10 pt-3 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex min-w-0 flex-col gap-0.5">
            <span id="rn-changes" class="text-caption text-muted"></span>
            <span id="rn-note" class="text-caption text-warning"></span>
          </div>
          <div class="flex w-full gap-2 sm:ml-auto sm:w-auto">
            <button type="button" id="rn-cancel" class="btn btn-ghost btn-sm flex-1 sm:flex-none">${t("Cancel")}</button>
            <button type="button" id="rn-confirm" class="btn btn-primary btn-sm flex-1 sm:flex-none">${t("Confirm")}</button>
          </div>
        </div>
      </div>`;

  document.body.appendChild(overlay);

  dom = {
    overlay,
    title: overlay.querySelector("#rn-title"),
    rowCount: overlay.querySelector("#rn-row-count"),
    rowsList: overlay.querySelector("#rn-rows"),
    addFirst: overlay.querySelector("#rn-add-first"),
    note: overlay.querySelector("#rn-note"),
    footer: overlay.querySelector("#rn-footer"),
    changes: overlay.querySelector("#rn-changes"),
    confirmBtn: overlay.querySelector("#rn-confirm"),
    cancelBtn: overlay.querySelector("#rn-cancel"),
    closeBtn: overlay.querySelector("#rn-close"),
  };

  guard = createEditorGuard({
    footer: dom.footer,
    summaryEl: dom.changes,
    confirmBtn: dom.confirmBtn,
    rowsEl: dom.rowsList,
    fallbackEl: dom.addFirst,
    getRows: () => (session ? session.rows : []),
    id: (r) => r.id,
    canon: (r) => `${r.type}|${r.enabled}`,
    isBlank,
    onClose: closeModal,
  });

  bindStaticEvents();
  return dom;
}

// ---------- rendering ----------
function unusedType(exceptRowId) {
  const used = new Set(session.rows.filter((r) => r.id !== exceptRowId).map((r) => r.type));
  return (session.types || []).find((t) => !used.has(t.value)) || null;
}

function renderRows() {
  const d = ensureDom();
  const { rows } = session;
  const typesReady = session.typesState === "ready";
  const canAdd = typesReady && !!unusedType(null);

  d.rowsList.innerHTML = rows
    .map((row) => {
      const issues = rowIssues(row);
      const info = typeInfo(row.type);
      const usedElsewhere = new Set(rows.filter((r) => r.id !== row.id).map((r) => r.type));

      // The row's own type is always an option, even if the backend no longer
      // lists it (it is then flagged "Unknown check type" and blocks Confirm until changed or removed).
      const options = [...session.types];
      if (row.type && !info) options.push({ value: row.type, description: "" });

      const optionsHtml =
        `<option value=""${row.type ? "" : " selected"} disabled>${escapeHtml(t("Select check type…"))}</option>` +
        options
          .map((t) => {
            const disabled = t.value !== row.type && usedElsewhere.has(t.value) ? " disabled" : "";
            const selected = t.value === row.type ? " selected" : "";
            return `<option value="${escapeHtml(t.value)}"${selected}${disabled}>${escapeHtml(getCheckTypeLabel(t.value))}</option>`;
          })
          .join("");

      // Descriptions come from the backend (CHECK_TYPE_DESCRIPTIONS); the English text is the catalogue key.
      const desc = info?.description ? t(info.description) : "";
      const selectCls = `select select-bordered select-sm w-full sm:w-44 sm:shrink-0 ${issues.length ? "select-error" : ""}`;

      return `
      <div class="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:gap-2 sm:py-1.5" data-row-id="${row.id}">
        <select data-field="type" aria-label="${escapeHtml(t("Check type"))}" class="rn-field ${selectCls}">${optionsHtml}</select>
        <span class="min-w-0 flex-1 truncate text-caption text-muted ${desc ? "" : "hidden sm:inline"}" title="${escapeHtml(desc)}">${escapeHtml(desc) || "&nbsp;"}</span>
        <div class="flex items-center gap-2">
          <span class="flex min-w-0 flex-1 items-center gap-1.5 sm:w-24 sm:flex-none sm:justify-center">
            <span class="text-caption text-muted sm:hidden">${t("Send Recovered")}</span>
            <input type="checkbox" data-field="enabled" aria-label="${t("Send Recovered messages")}" class="rn-field toggle toggle-sm" ${row.enabled ? "checked" : ""} />
            <span class="w-7 text-caption text-muted">${row.enabled ? t("On") : t("Off")}</span>
          </span>
          <span class="flex w-4 shrink-0 items-center justify-center text-warning" title="${escapeHtml(issues.join(" · "))}">
            ${issues.length > 0 ? warnSvg : ""}
          </span>
          <div class="ml-auto flex shrink-0 items-center justify-end gap-0.5 sm:ml-0 sm:w-[3.75rem]">
            <button type="button" class="rn-add btn btn-ghost btn-sm btn-square hover:text-primary" title="${escapeHtml(t("Add row below"))}" ${canAdd ? "" : "disabled"}>${plusSvg}</button>
            <button type="button" class="rn-remove btn btn-ghost btn-sm btn-square hover:text-error" title="${escapeHtml(t("Remove row (back to default)"))}">${trashSvg}</button>
          </div>
        </div>
      </div>`;
    })
    .join("");

  d.addFirst.classList.toggle("hidden", rows.length > 0);
  d.addFirst.disabled = !canAdd;

  const live = rows.filter((r) => !isBlank(r));
  const invalid = live.filter((r) => rowIssues(r).length > 0).length;
  const valid = live.length - invalid;
  d.rowCount.textContent = invalid ? t("{{valid}} valid / {{live}}", { valid, live: live.length }) : t("{{n}} configured", { n: valid });

  if (invalid > 0) d.note.textContent = t("{{n}} row(s) need attention before saving.", { n: invalid });
  else if (session.typesState === "loading") d.note.textContent = t("Loading check types…");
  else if (session.typesState === "error") d.note.textContent = t("Could not load check types from the server; adding rows is disabled.");
  else d.note.textContent = "";

  guard.refresh({ errors: invalid });
}

// The check types arrive after the modal is already open and focused: rebuilding
// the rows must not drop the focus the user (or the initial focus) already has.
function rerenderKeepingFocus() {
  const active = document.activeElement;
  const wrap = active && active.closest ? active.closest("[data-row-id]") : null;
  if (wrap && ensureDom().rowsList.contains(active) && active.dataset.field) {
    renderRowsKeepFocus(wrap.dataset.rowId, active.dataset.field);
  } else {
    renderRows();
  }
}

// Re-render but keep the keyboard focus on the same control of the same row.
function renderRowsKeepFocus(rowId, field) {
  renderRows();
  const fresh = ensureDom().rowsList.querySelector(`[data-row-id="${rowId}"] [data-field="${field}"]`);
  if (fresh) fresh.focus();
}

// ---------- events ----------
function bindStaticEvents() {
  const d = dom;

  d.rowsList.addEventListener("change", (e) => {
    if (!session || !e.target.classList.contains("rn-field")) return;
    const wrap = e.target.closest("[data-row-id]");
    const row = session.rows.find((r) => r.id === wrap?.dataset.rowId);
    if (!row) return;

    const field = e.target.dataset.field;
    if (field === "type") row.type = normType(e.target.value);
    if (field === "enabled") row.enabled = !!e.target.checked;
    renderRowsKeepFocus(row.id, field);
  });

  d.rowsList.addEventListener("click", (e) => {
    if (!session) return;
    const wrap = e.target.closest("[data-row-id]");
    if (!wrap) return;
    const id = wrap.dataset.rowId;

    if (e.target.closest(".rn-add")) {
      const idx = session.rows.findIndex((r) => r.id === id);
      const free = unusedType(null);
      if (!free) return;
      const row = makeRow(free.value);
      session.rows.splice(idx + 1, 0, row);
      renderRowsKeepFocus(row.id, "type");
    } else if (e.target.closest(".rn-remove")) {
      session.rows = session.rows.filter((r) => r.id !== id);
      renderRows();
    }
  });

  d.addFirst.addEventListener("click", () => {
    if (!session) return;
    const free = unusedType(null);
    if (!free) return;
    const row = makeRow(free.value);
    session.rows.push(row);
    renderRowsKeepFocus(row.id, "type");
  });

  d.closeBtn.addEventListener("click", () => guard.requestClose("button"));
  d.cancelBtn.addEventListener("click", () => guard.requestClose("button"));
  d.confirmBtn.addEventListener("click", confirmModal);
  d.overlay.addEventListener("mousedown", (e) => {
    if (e.target === d.overlay) guard.requestClose("overlay");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !session) return;
    guard.requestClose("escape");
  });
}

// ---------- check types (owned by the backend) ----------
async function loadTypes(opts) {
  const raw = typeof opts.getCheckTypes === "function" ? await opts.getCheckTypes() : opts.checkTypes;
  return normalizeTypes(raw);
}

// ---------- modal lifecycle ----------
function openModal(input, opts) {
  const d = ensureDom();
  const token = ++openToken;

  session = {
    input,
    opts,
    rows: parseValue(input.value),
    types: typesCache || [],
    typesState: typesCache ? "ready" : "loading",
    token,
  };

  d.title.textContent = t(opts.title);
  guard.begin(session.rows, { opener: document.activeElement });
  renderRows();
  d.overlay.classList.remove("hidden");
  d.overlay.classList.add("flex");
  d.overlay.style.display = "flex";
  try {
    document.documentElement.classList.add("overflow-hidden");
  } catch (_) { }
  guard.focusFirst();

  loadTypes(opts)
    .then((types) => {
      if (!session || session.token !== token) return; // closed or reopened meanwhile
      typesCache = types;
      session.types = types;
      session.typesState = "ready";

      // Present rows in the backend's order (known types first) once per open.
      const order = new Map(types.map((t, i) => [t.value, i]));
      session.rows.sort((a, b) => (order.get(a.type) ?? 1e9) - (order.get(b.type) ?? 1e9));
      rerenderKeepingFocus();
    })
    .catch((err) => {
      console.warn("[RecoveryNotifyEditor] check types unavailable:", err);
      if (!session || session.token !== token) return;
      // Keep whatever list we already had; without one, adding rows stays off.
      session.typesState = session.types.length ? "ready" : "error";
      rerenderKeepingFocus();
    });
}

function closeModal() {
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

function confirmModal() {
  // The button is disabled while there is nothing to save or a row has a problem.
  if (!session || ensureDom().confirmBtn.disabled) return;
  const { input, rows } = session;
  input.value = serialize(rows.filter((r) => !isBlank(r)));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  closeModal();
}

// ---------- field: summary + edit button (see EditField) ----------
function renderSummary(box, text, opts) {
  renderChipSummary(box, {
    items: parseValue(text),
    maxChips: opts.maxChips,
    emptyText: opts.emptyText,
    tooltipOf: (r) => `${getCheckTypeLabel(r.type)}: ${r.enabled ? t("On") : t("Off")}`,
    chipHtml: (r) =>
      `<span class="badge badge-sm badge-outline ${r.enabled ? "badge-success" : "badge-warning"} max-w-[14rem] gap-1">` +
      `<span class="truncate">${escapeHtml(getCheckTypeLabel(r.type))}</span> <span class="text-muted">· ${r.enabled ? t("On") : t("Off")}</span></span>`,
  });
}

export function attach(target, options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const els = typeof target === "string" ? Array.from(document.querySelectorAll(target)) : [target];
  els.forEach((el) => {
    if (!el || el.dataset.rnAttached === "1") return;
    el.dataset.rnAttached = "1";

    mountEditField(el, {
      ariaLabel: t(opts.title),
      renderSummary: (box, value) => renderSummary(box, value, opts),
      onEdit: () => openModal(el, opts),
    });
  });
}

if (typeof window !== "undefined") {
  window.RecoveryNotifyEditor = { attach };
}
