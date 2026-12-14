/**
 * ModuleLevelsEditor
 * ----------------------------------------------------------------
 * Field + modal editor for a JSON object mapping logger (module) name -> log
 * level, e.g.:
 *   {"app": "DEBUG", "app.services.ingest": "ERROR", "uvicorn.access": "WARNING"}
 *
 * The field
 *   Rendered by EditField (same front end as RecoveryNotifyEditor / ScheduleEditor):
 *   the input becomes a hidden value holder, replaced by a chip summary and the
 *   app's edit icon button, top aligned:
 *     [ app · DEBUG ] [ uvicorn · WARNING ] [ +13 more ]                 [ ✎ ]
 *   A long list is cut to the first `maxChips` chips plus "+N more"; the full list
 *   is the tooltip. Level colours: WARNING yellow, ERROR / CRITICAL red.
 *
 * The modal
 *   One row per module:  [ module name (text) ] [ level (dropdown) ] [+] [-]
 *   Rows are listed alphabetically when the modal opens. Modules that have no row
 *   use the built-in default level, so removing a row means "back to default".
 *   Same interaction model as ScheduleEditor: Confirm writes the value back to the
 *   input and dispatches a bubbling "change" event (the settings form saves on that
 *   event), Cancel / Esc / click outside discard. Shared modal behaviour (change
 *   summary, "discard unsaved changes?" prompt, Confirm only when there is
 *   something valid to save) comes from EditorGuard. Rows with a problem (malformed
 *   name, duplicate, unknown level) are flagged and block Confirm; a row with no
 *   module name counts as absent and is dropped.
 *
 * Usage:
 *   import { attach as moduleLevelsEditor } from "./ModuleLevelsEditor.js";
 *   moduleLevelsEditor('input[name="checkers.log.module_levels"]', {
 *     title: "Module log levels",
 *     levels: ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"],
 *   });
 *
 * Options:
 *   title       string           modal heading / button label
 *   levels      array|function   level names offered in the dropdown (or a function
 *                                returning them); default DEBUG..CRITICAL
 *   newLevel    string           level of a freshly added row (default "INFO")
 *   maxChips    number           summary chips shown before "+N more" (default 3)
 *   emptyText   string           summary text when nothing is configured
 *
 * Styling uses daisyUI/Tailwind utility classes so it inherits the host page's
 * active theme (light/dark) automatically.
 */
import { t, N_ } from "../i18n.js";
import { escapeHtml, mountEditField, renderChipSummary } from "./EditField.js";
import { createEditorGuard } from "./EditorGuard.js";
import { iconAdd, iconDelete } from "../utils/icons.js";

let uid = 0;
const nextId = () => `ml-row-${++uid}`;

const DEFAULT_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"];
function levelLabel(level) {
  const key = String(level || "").toUpperCase();
  // Catalogue keys are the English level names (Debug/Info/…) for natural phrasing.
  const pretty = { DEBUG: "Debug", INFO: "Info", WARNING: "Warning", ERROR: "Error", CRITICAL: "Critical" }[key] || key;
  return t(pretty, {}, key);
}

const DEFAULTS = {
  title: N_("Module log levels"),
  levels: DEFAULT_LEVELS,
  newLevel: "INFO",
  maxChips: 3,
  emptyText: N_("No module overrides: built-in default levels apply"),
};

// ---------- value <-> rows ----------
const normLevel = (l) => String(l ?? "").trim().toUpperCase();

function flatten(obj, prefix = "") {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : String(k);
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatten(v, key));
    else out[key] = v;
  }
  return out;
}

function parseValue(text) {
  let obj = null;
  try {
    obj = JSON.parse(String(text || "").trim() || "{}");
  } catch (_) {
    obj = null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];

  // A dotted logger name may come back nested ({"sqlalchemy": {"engine": ".."}}).
  return Object.entries(flatten(obj)).map(([name, level]) => ({
    id: nextId(),
    name: name.trim(),
    level: normLevel(level),
  }));
}

function serialize(rows) {
  const out = {};
  for (const r of rows) out[r.name.trim()] = r.level;
  return JSON.stringify(out);
}

function resolveLevels(opts) {
  const raw = typeof opts.levels === "function" ? opts.levels() : opts.levels;
  const list = (Array.isArray(raw) ? raw : []).map(normLevel).filter(Boolean);
  return list.length ? [...new Set(list)] : DEFAULT_LEVELS;
}

// ---------- session state (one editor open at a time) ----------
// { input, opts, rows, levels }
let session = null;

function validName(name) {
  return !!name && !/\s/.test(name) && name.split(".").every(Boolean);
}

// A row with no module name is treated as absent (ignored, dropped on Confirm).
const isBlank = (row) => !row.name.trim();

function rowIssues(row) {
  const name = row.name.trim();
  const issues = [];
  if (!name) return [t("Enter a module name")];
  if (!validName(name)) issues.push(t("Invalid module name (no spaces, no empty parts between dots)"));
  if (session.rows.some((r) => r.id !== row.id && r.name.trim() === name)) issues.push(t("Duplicate module"));
  if (!session.levels.includes(row.level)) issues.push(t("Unknown level"));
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
  overlay.id = "ml-overlay";
  overlay.className = "fixed inset-0 z-[200] hidden items-center justify-center bg-black/60 p-4";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
      <div class="ml-dialog w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-base-content/15 bg-base-100 p-3 sm:p-4 shadow-2xl text-base-content pointer-events-auto min-w-0">
        <div class="flex items-center gap-2">
          <h2 id="ml-title" class="text-title font-semibold min-w-0 truncate"></h2>
          <span id="ml-row-count" class="ml-auto text-caption text-muted shrink-0"></span>
          <button type="button" id="ml-close" class="btn btn-ghost btn-sm btn-square shrink-0" title="${escapeHtml(t("Close"))}">✕</button>
        </div>
        <p class="mt-1 text-caption text-muted">
          ${t("Modules not listed here use the built-in default level.")}
        </p>
        <div class="mt-2 hidden sm:flex items-center gap-2 px-0.5 text-caption uppercase tracking-wide text-muted">
          <span class="min-w-0 flex-1">${t("Module")}</span>
          <span class="w-28 shrink-0">${t("Level")}</span>
          <span class="w-4 shrink-0"></span>
          <span class="w-[3.75rem] shrink-0"></span>
        </div>
        <div id="ml-rows" class="mt-1 max-h-[60vh] divide-y divide-base-content/10 overflow-y-auto overflow-x-clip border-t border-base-content/10 sm:border-t"></div>
        <datalist id="ml-names"></datalist>
        <button type="button" id="ml-add-first" class="btn btn-outline btn-sm mt-2 hidden w-full">${t("+ Add module")}</button>
        <div id="ml-footer" class="mt-3 flex flex-col-reverse gap-2 border-t border-base-content/10 pt-3 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex min-w-0 flex-col gap-0.5">
            <span id="ml-changes" class="text-caption text-muted"></span>
            <span id="ml-note" class="text-caption text-warning"></span>
          </div>
          <div class="flex w-full gap-2 sm:ml-auto sm:w-auto">
            <button type="button" id="ml-cancel" class="btn btn-ghost btn-sm flex-1 sm:flex-none">${t("Cancel")}</button>
            <button type="button" id="ml-confirm" class="btn btn-primary btn-sm flex-1 sm:flex-none">${t("Confirm")}</button>
          </div>
        </div>
      </div>`;

  document.body.appendChild(overlay);

  dom = {
    overlay,
    title: overlay.querySelector("#ml-title"),
    rowCount: overlay.querySelector("#ml-row-count"),
    rowsList: overlay.querySelector("#ml-rows"),
    names: overlay.querySelector("#ml-names"),
    addFirst: overlay.querySelector("#ml-add-first"),
    note: overlay.querySelector("#ml-note"),
    footer: overlay.querySelector("#ml-footer"),
    changes: overlay.querySelector("#ml-changes"),
    confirmBtn: overlay.querySelector("#ml-confirm"),
    cancelBtn: overlay.querySelector("#ml-cancel"),
    closeBtn: overlay.querySelector("#ml-close"),
  };

  guard = createEditorGuard({
    footer: dom.footer,
    summaryEl: dom.changes,
    confirmBtn: dom.confirmBtn,
    rowsEl: dom.rowsList,
    fallbackEl: dom.addFirst,
    getRows: () => (session ? session.rows : []),
    id: (r) => r.id,
    canon: (r) => `${r.name.trim()}|${r.level}`,
    isBlank,
    onClose: closeModal,
  });

  bindStaticEvents();
  return dom;
}

// ---------- rendering ----------
function renderRows() {
  const d = ensureDom();
  const { rows, levels } = session;

  d.rowsList.innerHTML = rows
    .map((row) => {
      const options = levels.includes(row.level) || !row.level ? levels : [...levels, row.level];
      const optionsHtml = options
        .map((l) => `<option value="${escapeHtml(l)}"${l === row.level ? " selected" : ""}>${escapeHtml(levelLabel(l))}</option>`)
        .join("");

      return `
      <div class="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:gap-2 sm:py-1.5" data-row-id="${row.id}">
        <input type="text" data-field="name" list="ml-names" value="${escapeHtml(row.name)}"
          placeholder="e.g. app.services.watcher" autocomplete="off" spellcheck="false" aria-label="${t("Module name")}"
          class="ml-field input input-bordered input-sm min-w-0 w-full sm:flex-1" />
        <div class="flex items-center gap-2">
          <select data-field="level" aria-label="${t("Log level")}" class="ml-field select select-bordered select-sm min-w-0 flex-1 sm:w-28 sm:flex-none sm:shrink-0">${optionsHtml}</select>
          <span data-issue class="flex w-4 shrink-0 items-center justify-center text-warning"></span>
          <div class="ml-auto flex shrink-0 items-center justify-end gap-0.5 sm:ml-0 sm:w-[3.75rem]">
            <button type="button" class="ml-add btn btn-ghost btn-sm btn-square hover:text-primary" title="${escapeHtml(t("Add row below"))}">${plusSvg}</button>
            <button type="button" class="ml-remove btn btn-ghost btn-sm btn-square hover:text-error" title="${escapeHtml(t("Remove row (back to default)"))}">${trashSvg}</button>
          </div>
        </div>
      </div>`;
    })
    .join("");

  d.addFirst.classList.toggle("hidden", rows.length > 0);
  updateIndicators();
}

// Refresh the warning marks, error outlines, counters and datalist without
// rebuilding the inputs (rebuilding on every keystroke would drop the caret).
function updateIndicators() {
  const d = ensureDom();
  const { rows } = session;
  let invalid = 0;

  for (const row of rows) {
    const wrap = d.rowsList.querySelector(`[data-row-id="${row.id}"]`);
    if (!wrap) continue;
    const issues = isBlank(row) ? [] : rowIssues(row);
    if (issues.length) invalid++;

    const mark = wrap.querySelector("[data-issue]");
    mark.innerHTML = issues.length ? warnSvg : "";
    mark.title = issues.join(" · ");
    wrap.querySelector('[data-field="name"]').classList.toggle("input-error", issues.some((i) => i !== "Unknown level"));
    wrap.querySelector('[data-field="level"]').classList.toggle("select-error", issues.includes("Unknown level"));
  }

  d.names.innerHTML = [...new Set(rows.map((r) => r.name.trim()).filter(Boolean))]
    .map((n) => `<option value="${escapeHtml(n)}"></option>`)
    .join("");

  const live = rows.filter((r) => !isBlank(r)).length;
  const valid = live - invalid;
  d.rowCount.textContent = invalid ? t("{{valid}} valid / {{live}}", { valid, live }) : t("{{n}} configured", { n: valid });
  d.note.textContent = invalid ? t("{{n}} row(s) need attention before saving.", { n: invalid }) : "";

  guard.refresh({ errors: invalid });
}

function renderRowsKeepFocus(rowId, field) {
  renderRows();
  const fresh = ensureDom().rowsList.querySelector(`[data-row-id="${rowId}"] [data-field="${field}"]`);
  if (fresh) fresh.focus();
}

function newRow() {
  return { id: nextId(), name: "", level: normLevel(session.opts.newLevel) || "INFO" };
}

// ---------- events ----------
function bindStaticEvents() {
  const d = dom;

  d.rowsList.addEventListener("input", (e) => {
    if (!session || e.target.dataset.field !== "name") return;
    const row = session.rows.find((r) => r.id === e.target.closest("[data-row-id]")?.dataset.rowId);
    if (!row) return;
    row.name = e.target.value;
    updateIndicators();
  });

  d.rowsList.addEventListener("change", (e) => {
    if (!session || e.target.dataset.field !== "level") return;
    const row = session.rows.find((r) => r.id === e.target.closest("[data-row-id]")?.dataset.rowId);
    if (!row) return;
    row.level = normLevel(e.target.value);
    updateIndicators();
  });

  d.rowsList.addEventListener("click", (e) => {
    if (!session) return;
    const wrap = e.target.closest("[data-row-id]");
    if (!wrap) return;
    const id = wrap.dataset.rowId;

    if (e.target.closest(".ml-add")) {
      const idx = session.rows.findIndex((r) => r.id === id);
      const row = newRow();
      session.rows.splice(idx + 1, 0, row);
      renderRowsKeepFocus(row.id, "name");
    } else if (e.target.closest(".ml-remove")) {
      session.rows = session.rows.filter((r) => r.id !== id);
      renderRows();
    }
  });

  d.addFirst.addEventListener("click", () => {
    if (!session) return;
    const row = newRow();
    session.rows.push(row);
    renderRowsKeepFocus(row.id, "name");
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

// ---------- modal lifecycle ----------
function openModal(input, opts) {
  const d = ensureDom();

  session = {
    input,
    opts,
    rows: parseValue(input.value).sort((a, b) => a.name.localeCompare(b.name)),
    levels: resolveLevels(opts),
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
const levelBadge = (level) =>
  level === "WARNING" || level === "WARN"
    ? "badge-warning"
    : level === "ERROR" || level === "CRITICAL" || level === "FATAL"
      ? "badge-error"
      : "";

function renderSummary(box, text, opts) {
  renderChipSummary(box, {
    items: parseValue(text),
    maxChips: opts.maxChips,
    emptyText: opts.emptyText,
    tooltipOf: (r) => `${r.name}: ${levelLabel(r.level)}`,
    chipHtml: (r) =>
      `<span class="badge badge-sm badge-outline ${levelBadge(r.level)} max-w-[16rem] gap-1 font-mono">` +
      `<span class="truncate">${escapeHtml(r.name)}</span> <span class="text-muted">· ${escapeHtml(levelLabel(r.level))}</span></span>`,
  });
}

export function attach(target, options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const els = typeof target === "string" ? Array.from(document.querySelectorAll(target)) : [target];
  els.forEach((el) => {
    if (!el || el.dataset.mlAttached === "1") return;
    el.dataset.mlAttached = "1";

    mountEditField(el, {
      ariaLabel: t(opts.title),
      renderSummary: (box, value) => renderSummary(box, value, opts),
      onEdit: () => openModal(el, opts),
    });
  });
}

if (typeof window !== "undefined") {
  window.ModuleLevelsEditor = { attach };
}


