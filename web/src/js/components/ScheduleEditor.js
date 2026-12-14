/**
 * ScheduleEditor
 * ----------------------------------------------------------------
 * Modal editor for Maintenance / DND schedule rules.
 *
 * Value holder is a hidden textarea with data-value-type="json" whose value is
 * a JSON array of rules:
 *   { id, type: "time_window", schedule: "09:00-17:00 MON" }
 *   { id, type: "cron_window", expression: "0 2 * * *", duration_minutes: 30 }
 *
 * Legacy newline-separated window lines are still accepted when loading so
 * older snapshots keep working until the first save.
 *
 * Shared modal behaviour comes from EditorGuard. Empty rule lists are allowed
 * (enabled+empty is rejected by the form/backend when saving settings).
 */

import { TYPE_CRON_WINDOW, TYPE_TIME_WINDOW, canonicalRuleType } from "../utils/scheduleRuleTypes.js";
import { t, N_ } from "../i18n.js";
import { mountEditField, renderChipSummary } from "./EditField.js";
import { createEditorGuard } from "./EditorGuard.js";
import { iconAdd, iconDelete } from "../utils/icons.js";
import { mountCronInput } from "./CronInput.js";
import { fetchWithApiAuth } from "../api/apiAuth.js";

const DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
let uid = 0;
const nextId = () => `se-row-${++uid}`;
const newRuleId = (type) => `${type === TYPE_CRON_WINDOW ? "c" : "w"}-${Math.random().toString(16).slice(2, 10)}`;

const DEFAULTS = {
  seconds: false,
  days: true,
  allowOvernight: true,
  title: N_("Edit time windows"),
  maxChips: 3,
  emptyText: N_("No schedules"),
  apiBase: "",
};

/** @type {Map<string, ReturnType<typeof mountCronInput>>} */
const cronMounts = new Map();

// ---------- time helpers ----------
function normalizeTime(raw) {
  const parts = String(raw || "").split(":").map((p) => p.trim());
  if (parts.some((p) => p === "" || isNaN(Number(p)))) return null;
  const [h = "0", m = "0", s = "0"] = parts;
  const hh = Number(h),
    mm = Number(m),
    ss = Number(s);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  return [hh, mm, ss].map((n) => String(n).padStart(2, "0")).join(":");
}
const fmtTime = (tval, opts) => {
  if (!tval) return "";
  return opts.seconds ? tval : String(tval).slice(0, 5);
};

function makeWindowRow(opts) {
  return {
    id: nextId(),
    ruleId: newRuleId(TYPE_TIME_WINDOW),
    type: TYPE_TIME_WINDOW,
    start: "09:00:00",
    end: "17:00:00",
    days: opts.days ? [] : null,
  };
}

function makeCronRow() {
  return {
    id: nextId(),
    ruleId: newRuleId(TYPE_CRON_WINDOW),
    type: TYPE_CRON_WINDOW,
    expression: "0 2 * * *",
    duration_minutes: 30,
    preview: null,
    error: null,
  };
}

function makeRow(opts) {
  return makeWindowRow(opts);
}

function windowSchedule(row, opts) {
  const base = `${fmtTime(row.start, opts)}-${fmtTime(row.end, opts)}`;
  if (!opts.days) return base;
  if (!row.days || row.days.length === 0 || row.days.length === 7) return base;
  return `${base} ${row.days.join(", ")}`;
}

function rowCanon(row, opts) {
  if (row.type === TYPE_CRON_WINDOW) {
    return `cron:${row.expression || ""}:${row.duration_minutes || 0}`;
  }
  return `window:${windowSchedule(row, opts)}`;
}

const isBlank = (row) => {
  if (row.type === TYPE_CRON_WINDOW) {
    return !(row.expression || "").trim();
  }
  return !row.start && !row.end;
};

function rowIssues(row, opts) {
  const issues = [];
  if (row.type === TYPE_CRON_WINDOW) {
    if (!(row.expression || "").trim()) issues.push(t("Expression required"));
    const d = Number(row.duration_minutes);
    if (!Number.isFinite(d) || d < 1) issues.push(t("Duration must be ≥ 1"));
    else if (d > 10080) issues.push(t("Duration must be ≤ 10080"));
    const mount = cronMounts.get(row.id);
    if (mount && !mount.isValid()) {
      issues.push(t("Invalid Cron expression."));
    }
    return issues;
  }
  if (!row.start || !row.end) issues.push(t("Time missing"));
  else if (!opts.allowOvernight && row.start >= row.end) issues.push(t("End must be after start"));
  return issues;
}

function parseWindowLine(line, opts) {
  const timeRe = opts.seconds ? "\\d{1,2}:\\d{2}(?::\\d{2})?" : "\\d{1,2}:\\d{2}";
  const lineRe = new RegExp(`^(${timeRe})-(${timeRe})\\s*(.*)$`);
  const m = line.match(lineRe);
  if (!m) return null;
  const start = normalizeTime(m[1]);
  const end = normalizeTime(m[2]);
  if (!start || !end) return null;
  const row = {
    id: nextId(),
    ruleId: newRuleId(TYPE_TIME_WINDOW),
    type: TYPE_TIME_WINDOW,
    start,
    end,
    days: opts.days ? [] : null,
  };
  if (opts.days && m[3] && m[3].trim()) {
    const raw = m[3].trim().toUpperCase();
    if (raw === "EVERY DAY" || raw === "EVERYDAY" || raw === "ALL") {
      row.days = [...DAYS];
    } else {
      row.days = raw
        .split(",")
        .map((d) => d.trim().toUpperCase().slice(0, 3))
        .filter((d) => DAYS.includes(d));
    }
  }
  return row;
}

function ruleToRow(rule, opts) {
  if (!rule || typeof rule !== "object") return null;
  if (canonicalRuleType(rule.type) === TYPE_CRON_WINDOW) {
    return {
      id: nextId(),
      ruleId: rule.id || newRuleId(TYPE_CRON_WINDOW),
      type: TYPE_CRON_WINDOW,
      expression: rule.expression || "",
      duration_minutes: Number(rule.duration_minutes) || 30,
      preview: null,
      error: null,
    };
  }
  // window
  const schedule = rule.schedule || "";
  const parsed = parseWindowLine(schedule, opts);
  if (!parsed) {
    return {
      id: nextId(),
      ruleId: rule.id || newRuleId(TYPE_TIME_WINDOW),
      type: TYPE_TIME_WINDOW,
      start: "09:00:00",
      end: "17:00:00",
      days: opts.days ? [] : null,
    };
  }
  parsed.ruleId = rule.id || parsed.ruleId;
  return parsed;
}

function parseValue(text, opts) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  // JSON rules array
  if (raw.startsWith("[")) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return arr.map((r) => ruleToRow(r, opts)).filter(Boolean);
      }
    } catch (_) {
      /* fall through to lines */
    }
  }
  // Legacy newline schedules
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => parseWindowLine(line, opts))
    .filter(Boolean);
}

function rowsToRules(rows, opts) {
  return rows
    .filter((r) => !isBlank(r))
    .map((r) => {
      if (r.type === TYPE_CRON_WINDOW) {
        return {
          id: r.ruleId || newRuleId(TYPE_CRON_WINDOW),
          type: TYPE_CRON_WINDOW,
          expression: String(r.expression || "").trim(),
          duration_minutes: Number(r.duration_minutes) || 1,
        };
      }
      return {
        id: r.ruleId || newRuleId(TYPE_TIME_WINDOW),
        type: TYPE_TIME_WINDOW,
        schedule: windowSchedule(r, opts),
      };
    });
}

function chipLabel(ruleOrLine) {
  if (typeof ruleOrLine === "string") return ruleOrLine;
  if (ruleOrLine && ruleOrLine.type === TYPE_CRON_WINDOW) {
    return `cron ${ruleOrLine.expression} (${ruleOrLine.duration_minutes} ${t("minutes")})`;
  }
  if (ruleOrLine && ruleOrLine.type === TYPE_TIME_WINDOW) return ruleOrLine.schedule || "";
  return String(ruleOrLine || "");
}

const escapeHtml = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

// ---------- shared DOM ----------
let dom = null;
let guard = null;

function ensureDom() {
  if (dom) return dom;

  const overlay = document.createElement("div");
  overlay.id = "se-overlay";
  overlay.className =
    "fixed inset-0 z-[200] hidden items-center justify-center bg-black/60 p-4";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
        <div class="se-dialog w-full max-w-2xl rounded-2xl border border-base-content/15 bg-base-100 p-4 shadow-2xl text-base-content pointer-events-auto">
          <div class="flex items-center gap-2">
            <h2 id="se-title" class="text-title font-semibold"></h2>
            <span id="se-row-count" class="ml-auto text-caption text-muted"></span>
            <button type="button" id="se-close" class="btn btn-ghost btn-sm btn-square" title="${escapeHtml(t("Close"))}">✕</button>
          </div>
          <div id="se-rows" class="mt-2 max-h-[60vh] divide-y divide-base-content/10 overflow-y-auto"></div>
          <button type="button" id="se-add-first" class="btn btn-outline btn-sm mt-2 hidden w-full">${t("+ Add rule")}</button>
          <div id="se-footer" class="mt-3 flex items-center justify-between gap-2 border-t border-base-content/10 pt-3">
            <div class="flex min-w-0 flex-col gap-0.5">
              <span id="se-changes" class="text-caption text-muted"></span>
              <span id="se-invalid-note" class="text-caption text-warning"></span>
            </div>
            <div class="ml-auto flex gap-2">
              <button type="button" id="se-cancel" class="btn btn-ghost btn-sm">${t("Cancel")}</button>
              <button type="button" id="se-confirm" class="btn btn-primary btn-sm">${t("Confirm")}</button>
            </div>
          </div>
        </div>`;

  const dayPanel = document.createElement("div");
  dayPanel.id = "se-day-panel";
  dayPanel.className =
    "fixed z-[210] hidden w-40 rounded-box border border-base-content/10 bg-base-100 p-2 shadow-lg text-base-content";
  dayPanel.innerHTML = `
        <ul id="se-day-list" class="flex flex-col gap-0.5"></ul>
        <div class="mt-1 flex flex-wrap gap-1 border-t border-base-content/10 pt-1.5">
          <button type="button" data-preset="weekdays" class="se-preset btn btn-ghost btn-sm px-1.5">${t("Wkday")}</button>
          <button type="button" data-preset="weekend" class="se-preset btn btn-ghost btn-sm px-1.5">${t("Wkend")}</button>
          <button type="button" data-preset="all" class="se-preset btn btn-ghost btn-sm px-1.5">${t("All")}</button>
          <button type="button" data-preset="none" class="se-preset btn btn-ghost btn-sm px-1.5">${t("Clear")}</button>
        </div>`;

  document.body.appendChild(overlay);
  document.body.appendChild(dayPanel);

  dom = {
    overlay,
    title: overlay.querySelector("#se-title"),
    rowCount: overlay.querySelector("#se-row-count"),
    rowsList: overlay.querySelector("#se-rows"),
    addFirst: overlay.querySelector("#se-add-first"),
    invalidNote: overlay.querySelector("#se-invalid-note"),
    footer: overlay.querySelector("#se-footer"),
    changes: overlay.querySelector("#se-changes"),
    confirmBtn: overlay.querySelector("#se-confirm"),
    cancelBtn: overlay.querySelector("#se-cancel"),
    closeBtn: overlay.querySelector("#se-close"),
    dayPanel,
    dayList: dayPanel.querySelector("#se-day-list"),
  };

  guard = createEditorGuard({
    footer: dom.footer,
    summaryEl: dom.changes,
    confirmBtn: dom.confirmBtn,
    rowsEl: dom.rowsList,
    fallbackEl: dom.addFirst,
    getRows: () => (session ? session.rows : []),
    id: (r) => r.id,
    canon: (r) => rowCanon(r, session.opts),
    isBlank,
    onClose: closeModal,
  });

  bindStaticEvents();
  return dom;
}

let session = null;

const warnSvg =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/></svg>';
const plusSvg = iconAdd();
const trashSvg = iconDelete(14);
const chevronSvg =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

function daySummary(days) {
  if (!days || days.length === 0) return t("Every day");
  if (days.length === 7) return t("Every day");
  return [...days]
    .sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b))
    .map((d) => t(d))
    .join(",");
}

function renderRows() {
  const { rows, opts } = session;
  const d = ensureDom();

  d.rowsList.innerHTML = rows
    .map((row) => {
      const issues = rowIssues(row, opts);
      const typeSelect = `
        <select data-field="type" class="se-type select select-bordered select-sm w-[7.5rem] shrink-0" aria-label="${escapeHtml(t("Rule type"))}">
          <option value="${TYPE_TIME_WINDOW}" ${row.type === TYPE_TIME_WINDOW ? "selected" : ""}>${t("Time window")}</option>
          <option value="${TYPE_CRON_WINDOW}" ${row.type === TYPE_CRON_WINDOW ? "selected" : ""}>${t("Cron window")}</option>
        </select>`;

      let body = "";
      if (row.type === TYPE_CRON_WINDOW) {
        body = `
          <select data-cron-preset class="select select-bordered select-sm max-w-[9.5rem] shrink-0"
            aria-label="${escapeHtml(t("Cron preset"))}"></select>
          <input type="text" data-field="expression" value="${escapeHtml(row.expression || "")}"
            placeholder="0 2 * * *" spellcheck="false"
            class="se-expr input input-bordered input-sm font-mono min-w-[10rem] flex-1" aria-label="${escapeHtml(t("Cron expression"))}" />
          <label class="flex items-center gap-1 text-caption shrink-0">
            <span class="text-muted">${t("Duration")}</span>
            <input type="number" data-field="duration_minutes" min="1" max="10080" value="${Number(row.duration_minutes) || 30}"
              class="se-duration input input-bordered input-sm w-20" aria-label="${escapeHtml(t("Duration (minutes)"))}" />
            <span class="text-muted">${t("minutes")}</span>
          </label>
          <div class="basis-full pl-[7.5rem] flex flex-col gap-0.5 min-w-0">
            <span data-cron-preview class="text-caption text-muted hidden"></span>
            <span data-cron-error class="text-caption text-error hidden"></span>
            <span data-cron-warn class="text-caption text-warning hidden"></span>
          </div>
        `;
      } else {
        const invalidRange =
          !opts.allowOvernight && row.start && row.end && row.start >= row.end;
        const timeCls = `input input-bordered input-sm w-[90px] ${invalidRange ? "input-error" : ""}`;
        const stepAttr = opts.seconds ? 'step="1"' : "";
        const dayBtn = opts.days
          ? `<button type="button" class="se-day-btn btn btn-outline border-base-content/20 btn-sm w-30 h-[33px] justify-between font-normal">
               <span class="truncate">${escapeHtml(daySummary(row.days))}</span>${chevronSvg}
             </button>`
          : "";
        body = `
          <input type="time" ${stepAttr} aria-label="${escapeHtml(t("Start time"))}" value="${fmtTime(row.start, opts)}" data-field="start" class="se-time ${timeCls}" />
          <span class="text-faint">&ndash;</span>
          <input type="time" ${stepAttr} aria-label="${escapeHtml(t("End time"))}" value="${fmtTime(row.end, opts)}" data-field="end" class="se-time ${timeCls}" />
          ${dayBtn}
        `;
      }

      return `
        <div class="flex flex-wrap items-center gap-1.5 py-1.5" data-row-id="${row.id}">
          ${typeSelect}
          ${body}
          <span data-issue class="flex w-4 shrink-0 items-center justify-center text-warning" title="${escapeHtml(issues.join(" · "))}">
            ${issues.length > 0 ? warnSvg : ""}
          </span>
          <div class="ml-auto flex shrink-0 items-center gap-0.5">
            <button type="button" class="se-add btn btn-ghost btn-sm btn-square hover:text-primary" title="${escapeHtml(t("Add row below"))}">${plusSvg}</button>
            <button type="button" class="se-remove btn btn-ghost btn-sm btn-square hover:text-error" title="${escapeHtml(t("Remove row"))}">${trashSvg}</button>
          </div>
        </div>`;
    })
    .join("");

  d.addFirst.classList.toggle("hidden", rows.length > 0);
  cronMounts.clear();
  for (const row of rows) {
    if (row.type !== TYPE_CRON_WINDOW) continue;
    const wrap = d.rowsList.querySelector(`[data-row-id="${row.id}"]`);
    if (wrap) mountCronForRow(row, wrap);
  }
  updateIndicators();
}

function updateIndicators() {
  const { rows, opts } = session;
  const d = ensureDom();
  let invalid = 0;

  for (const row of rows) {
    const issues = isBlank(row) ? [] : rowIssues(row, opts);
    if (issues.length) invalid++;

    const wrap = d.rowsList.querySelector(`[data-row-id="${row.id}"]`);
    if (!wrap) continue;
    if (row.type === TYPE_TIME_WINDOW) {
      const badRange = !opts.allowOvernight && row.start && row.end && row.start >= row.end;
      wrap.querySelectorAll(".se-time").forEach((i) => i.classList.toggle("input-error", !!badRange));
    }
    const mark = wrap.querySelector("[data-issue]");
    if (mark) {
      mark.innerHTML = issues.length ? warnSvg : "";
      mark.title = issues.join(" · ");
    }
  }

  const live = rows.filter((r) => !isBlank(r)).length;
  const valid = live - invalid;
  d.rowCount.textContent = invalid
    ? t("{{valid}} valid / {{live}}", { valid, live })
    : t("{{n}} valid", { n: valid });
  d.invalidNote.textContent = invalid
    ? t("{{n}} row(s) need attention before saving.", { n: invalid })
    : "";

  // Empty list is allowed (enabled+empty checked at form/backend level).
  guard.refresh({ errors: invalid, blockReason: "" });
}

/**
 * Preview adapter for CronInput: schedule-rules API (expression + duration).
 * Maps the response so CronInput can localize errors and show next window.
 * @param {object} row
 * @param {string} cron
 * @param {AbortSignal} [signal]
 */
function resolveScheduleApiBase() {
  const opts = session?.opts || {};
  const raw =
    (typeof opts.getApiBase === "function" ? opts.getApiBase() : null) ??
    opts.apiBase ??
    "";
  return String(raw || "").replace(/\/+$/, "");
}

async function previewCronWindow(row, cron, signal) {
  const base = resolveScheduleApiBase();
  const duration = Number(row.duration_minutes) || 30;
  const res = await fetchWithApiAuth(`${base}/api/v1/config/schedule-rules/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: TYPE_CRON_WINDOW,
      expression: cron,
      duration_minutes: duration,
    }),
    signal,
  });
  let data = {};
  try {
    data = await res.json();
  } catch (_) {
    data = {};
  }
  // Prefer structured body (HTTP 200 + valid:false is the design contract).
  if (data && typeof data === "object" && Object.prototype.hasOwnProperty.call(data, "valid")) {
    return data;
  }
  if (!res.ok) {
    let err = { code: "cron_syntax_invalid" };
    const detail = data?.detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail) && detail.code) {
      err = detail;
    } else if (Array.isArray(data?.errors) && data.errors[0]) {
      err = typeof data.errors[0] === "string" ? { code: data.errors[0] } : data.errors[0];
    }
    return { valid: false, errors: [err], next: [], warnings: [] };
  }
  // 200 without valid flag — treat as opaque success only if next is present
  return {
    valid: true,
    next: Array.isArray(data?.next) ? data.next : [],
    warnings: Array.isArray(data?.warnings) ? data.warnings : [],
    errors: [],
  };
}

export function formatCronWindowPreview(res) {
  const next = res?.next || [];
  if (!next.length) return t("No upcoming run.");
  const first = next[0];
  const start = String(first.start || "").replace("T", " ").slice(0, 16);
  const endRaw = String(first.end || "");
  const end = endRaw.includes("T")
    ? endRaw.replace("T", " ").slice(11, 16)
    : endRaw.slice(0, 5);
  if (start && end) return t("Next: {{start}} → {{end}}", { start, end });
  if (start) return t("Next runs: {{runs}}", { runs: start });
  return t("No upcoming run.");
}

/**
 * Bind CronInput to a cron row. Previous mounts are dropped when renderRows
 * replaces the list DOM (listeners go with the nodes).
 * @param {object} row
 * @param {HTMLElement} wrap
 */
function mountCronForRow(row, wrap) {
  const input = wrap.querySelector('[data-field="expression"]');
  if (!(input instanceof HTMLInputElement)) return;
  const api = mountCronInput({
    input,
    preset: wrap.querySelector("[data-cron-preset]"),
    previewEl: wrap.querySelector("[data-cron-preview]"),
    errorEl: wrap.querySelector("[data-cron-error]"),
    warningEl: wrap.querySelector("[data-cron-warn]"),
    preview: (cron, signal) => previewCronWindow(row, cron, signal),
    formatPreview: formatCronWindowPreview,
    formatTime: (iso) => String(iso || "").replace("T", " ").slice(0, 16),
  });
  cronMounts.set(row.id, api);
  void api.flush().then(() => {
    if (session) updateIndicators();
  });
}

function bindStaticEvents() {
  const d = dom;

  d.rowsList.addEventListener("input", (e) => {
    if (!session) return;
    const wrap = e.target.closest("[data-row-id]");
    if (!wrap) return;
    const id = wrap.dataset.rowId;
    const field = e.target.dataset.field;
    const row = session.rows.find((r) => r.id === id);
    if (!row || !field) return;

    if (field === "start" || field === "end") {
      row[field] = normalizeTime(e.target.value) || e.target.value;
      updateIndicators();
    } else if (field === "expression") {
      row.expression = e.target.value;
      // CronInput owns debounced preview + localized errors on this input.
      updateIndicators();
    } else if (field === "duration_minutes") {
      row.duration_minutes = Number(e.target.value) || 0;
      updateIndicators();
      // Duration is part of the preview request body — re-run for this row.
      void cronMounts.get(row.id)?.flush()?.then(() => {
        if (session) updateIndicators();
      });
    }
  });

  d.rowsList.addEventListener("change", (e) => {
    if (!session) return;
    const wrap = e.target.closest("[data-row-id]");
    if (!wrap) return;
    const id = wrap.dataset.rowId;
    const row = session.rows.find((r) => r.id === id);
    if (!row) return;
    // CronInput presets set expression + dispatch change (not input).
    if (e.target.dataset.field === "expression") {
      row.expression = e.target.value;
      updateIndicators();
      return;
    }
    if (e.target.dataset.field === "type") {
      const nextType = e.target.value === TYPE_CRON_WINDOW ? TYPE_CRON_WINDOW : TYPE_TIME_WINDOW;
      if (nextType === row.type) return;
      const idx = session.rows.findIndex((r) => r.id === id);
      const replacement =
        nextType === TYPE_CRON_WINDOW
          ? { ...makeCronRow(), id: row.id, ruleId: row.ruleId || newRuleId(TYPE_CRON_WINDOW) }
          : { ...makeWindowRow(session.opts), id: row.id, ruleId: row.ruleId || newRuleId(TYPE_TIME_WINDOW) };
      session.rows[idx] = replacement;
      closeDayPanel();
      renderRows();
    }
  });

  d.rowsList.addEventListener("click", (e) => {
    if (!session) return;
    const wrap = e.target.closest("[data-row-id]");
    if (!wrap) return;
    const id = wrap.dataset.rowId;

    if (e.target.closest(".se-add")) {
      const idx = session.rows.findIndex((r) => r.id === id);
      session.rows.splice(idx + 1, 0, makeRow(session.opts));
      closeDayPanel();
      renderRows();
    } else if (e.target.closest(".se-remove")) {
      session.rows = session.rows.filter((r) => r.id !== id);
      closeDayPanel();
      renderRows();
    } else if (e.target.closest(".se-day-btn")) {
      openDayPanel(id);
    }
  });

  d.addFirst.addEventListener("click", () => {
    if (!session) return;
    session.rows.push(makeRow(session.opts));
    renderRows();
  });

  d.dayList.addEventListener("click", (e) => {
    if (!session || !session.openDayRowId) return;
    const label = e.target.closest(".se-day-opt");
    if (!label) return;
    const day = label.dataset.day;
    const row = session.rows.find((r) => r.id === session.openDayRowId);
    if (!row || row.type !== TYPE_TIME_WINDOW) return;
    if (!row.days) row.days = [];
    const i = row.days.indexOf(day);
    if (i >= 0) row.days.splice(i, 1);
    else row.days.push(day);
    renderDayPanelOptions(row);
    const btn = dom.rowsList.querySelector(`[data-row-id="${row.id}"] .se-day-btn span`);
    if (btn) btn.textContent = daySummary(row.days);
    updateIndicators();
  });

  d.dayPanel.querySelectorAll(".se-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!session || !session.openDayRowId) return;
      const row = session.rows.find((r) => r.id === session.openDayRowId);
      if (!row || row.type !== TYPE_TIME_WINDOW) return;
      const preset = btn.dataset.preset;
      if (preset === "weekdays") row.days = ["MON", "TUE", "WED", "THU", "FRI"];
      else if (preset === "weekend") row.days = ["SAT", "SUN"];
      else if (preset === "all") row.days = [...DAYS];
      else row.days = [];
      renderDayPanelOptions(row);
      const span = dom.rowsList.querySelector(`[data-row-id="${row.id}"] .se-day-btn span`);
      if (span) span.textContent = daySummary(row.days);
      updateIndicators();
    });
  });

  d.cancelBtn.addEventListener("click", () => guard.requestClose("button"));
  d.closeBtn.addEventListener("click", () => guard.requestClose("button"));
  d.confirmBtn.addEventListener("click", confirmModal);
  d.overlay.addEventListener("mousedown", (e) => {
    if (e.target === d.overlay) guard.requestClose("overlay");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !session) return;
    if (session.openDayRowId) closeDayPanel();
    else guard.requestClose("escape");
  });
}

function renderDayPanelOptions(row) {
  const d = ensureDom();
  d.dayList.innerHTML = DAYS.map((day) => {
    const active = (row.days || []).includes(day);
    return `
      <li>
        <label class="se-day-opt flex items-center gap-2 rounded px-1.5 py-1 text-caption" data-day="${day}">
          <input type="checkbox" class="checkbox checkbox-sm pointer-events-none" ${active ? "checked" : ""} />
          <span class="tracking-wide">${t(day)}</span>
        </label>
      </li>`;
  }).join("");
}

function repositionDayPanel() {
  const d = ensureDom();
  if (!session || !session.openDayRowId) return;
  const anchor = d.rowsList.querySelector(`[data-row-id="${session.openDayRowId}"] .se-day-btn`);
  if (!anchor) return;
  const rect = anchor.getBoundingClientRect();
  d.dayPanel.style.visibility = "hidden";
  d.dayPanel.classList.remove("hidden");
  const panelHeight = d.dayPanel.offsetHeight;
  const spaceBelow = window.innerHeight - rect.bottom;
  const openUp = spaceBelow < panelHeight + 8 && rect.top > panelHeight + 8;
  d.dayPanel.style.left = `${rect.left}px`;
  d.dayPanel.style.top = `${openUp ? rect.top - panelHeight - 4 : rect.bottom + 4}px`;
  d.dayPanel.style.width = `${Math.max(rect.width, 160)}px`;
  d.dayPanel.style.visibility = "visible";
}

function openDayPanel(rowId) {
  session.openDayRowId = rowId;
  const row = session.rows.find((r) => r.id === rowId);
  if (!row) return;
  renderDayPanelOptions(row);
  repositionDayPanel();
}

function closeDayPanel() {
  if (session) session.openDayRowId = null;
  ensureDom().dayPanel.classList.add("hidden");
}

function openModal(textarea, opts) {
  const d = ensureDom();
  session = {
    textarea,
    opts,
    rows: parseValue(textarea.value, opts),
    openDayRowId: null,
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
  closeDayPanel();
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
  if (!session || ensureDom().confirmBtn.disabled) return;
  const { textarea, rows, opts } = session;
  const rules = rowsToRules(rows, opts);
  textarea.value = JSON.stringify(rules);
  textarea.dispatchEvent(new Event("change", { bubbles: true }));
  closeModal();
}

function renderSummary(box, text, opts) {
  let items = [];
  const raw = String(text || "").trim();
  if (raw.startsWith("[")) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) items = arr.map(chipLabel).filter(Boolean);
    } catch (_) {
      items = [];
    }
  } else {
    items = raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }
  renderChipSummary(box, {
    items,
    maxChips: opts.maxChips,
    emptyText: opts.emptyText,
    tooltipOf: (line) => line,
    chipHtml: (line) =>
      `<span class="badge badge-sm badge-outline max-w-[18rem] font-mono"><span class="truncate">${escapeHtml(line)}</span></span>`,
  });
}

export function attach(target, options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const els =
    typeof target === "string" ? Array.from(document.querySelectorAll(target)) : [target];
  els.forEach((el) => {
    if (!el || el.dataset.seAttached === "1") return;
    el.dataset.seAttached = "1";

    mountEditField(el, {
      ariaLabel: t(opts.title),
      renderSummary: (box, value) => renderSummary(box, value, opts),
      onEdit: () => openModal(el, opts),
    });
  });
}

if (typeof window !== "undefined") {
  window.ScheduleEditor = { attach };
}
