/**
 * DockerHostEditor
 * ----------------------------------------------------------------
 * Structured editor for the checkers.docker_hosts settings array.
 *
 * Same contract and front end as ProxyEditor / ScheduleEditor /
 * RecoveryNotifyEditor / ModuleLevelsEditor:
 *   - the input becomes a hidden value holder; EditField renders the chip summary
 *     and the edit button next to it (see EditField.js),
 *   - the modal edits a local copy; Confirm writes JSON back to the input and
 *     dispatches a bubbling "change" event so the settings form stays responsible
 *     for persistence through PATCH /api/v1/config/settings/checkers,
 *   - EditorGuard provides shared modal behaviour: change summary, discard prompt,
 *     Confirm only when there is something valid to save.
 *
 * Host shape:
 *   {
 *     id: "local",
 *     name: "Local socket",
 *     connection_type: "socket" | "tcp" | "http" | "https",
 *     endpoint: "/var/run/docker.sock" | "http://host:2375",
 *     enabled: true
 *   }
 *
 * Options (attach):
 *   title      string
 *   maxChips   number
 *   emptyText  string
 *   testHost   (body) => Promise<{ok, error?, version?}>
 *   onError    (err) => void
 *   onToast    (msg, type?) => void
 *
 * Later tab extraction: re-call attach(selector, opts) with the same hidden
 * input name checkers.docker_hosts; no other settingsApp coupling required.
 */

import { t, N_ } from "../i18n.js";
import { escapeHtml, mountEditField, renderChipSummary } from "./EditField.js";
import { createEditorGuard } from "./EditorGuard.js";
import { iconAdd, iconDelete, iconTest } from "../utils/icons.js";

let uid = 0;
const nextId = () => `dh-row-${++uid}`;

const CONNECTION_TYPES = ["socket", "tcp", "http", "https"];

function newHostId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `dh_${uuid}`;
  return `dh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function normalizeHost(h = {}) {
  const ctype = String(h.connection_type || "socket").toLowerCase().trim();
  return {
    id: String(h.id ?? "").trim(),
    name: String(h.name ?? "").trim(),
    connection_type: CONNECTION_TYPES.includes(ctype) ? ctype : "socket",
    endpoint: String(h.endpoint ?? "").trim(),
    enabled: h.enabled !== false,
  };
}

function displayName(host) {
  const name = String(host?.name ?? "").trim();
  if (name) return name;
  const ep = String(host?.endpoint ?? "").trim();
  return ep || host?.id || t("Unnamed");
}

const DEFAULTS = {
  title: N_("Edit Docker hosts"),
  maxChips: 3,
  emptyText: N_("No Docker hosts configured"),
};

const plusSvg = iconAdd();
const testSvg = iconTest(14);
const trashSvg = iconDelete(14);
const warnSvg =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/></svg>';

function parseValue(text) {
  try {
    const value = JSON.parse(String(text || "").trim() || "[]");
    return Array.isArray(value)
      ? value
          .filter((p) => p && typeof p === "object" && !Array.isArray(p))
          .map(normalizeHost)
      : [];
  } catch (_) {
    return [];
  }
}

function toRows(value) {
  return value.map((h) => {
    const normalized = normalizeHost(h);
    if (!normalized.id) normalized.id = newHostId();
    return { ...normalized, rowId: nextId() };
  });
}

const trimmed = (row) => ({
  id: row.id.trim(),
  name: row.name.trim(),
  connection_type: String(row.connection_type || "socket").trim(),
  endpoint: row.endpoint.trim(),
});

const isBlank = (row) => {
  const x = trimmed(row);
  return !x.name && !x.endpoint;
};

function rowIssues(row, rows) {
  const x = trimmed(row);
  const issues = [];
  if (rows.some((r) => r.rowId !== row.rowId && r.id.trim() === x.id && x.id)) {
    issues.push(t("Duplicate internal ID"));
  }
  if (!x.endpoint) issues.push(t("Endpoint is required"));
  if (!CONNECTION_TYPES.includes(x.connection_type)) {
    issues.push(t("Invalid connection type"));
  }
  return issues;
}

function serialize(rows) {
  return JSON.stringify(
    rows
      .filter((r) => !isBlank(r))
      .map((r) => {
        const x = trimmed(r);
        return {
          id: x.id || newHostId(),
          name: x.name,
          connection_type: x.connection_type,
          endpoint: x.endpoint,
          enabled: !!r.enabled,
        };
      }),
  );
}

const canon = (row) => {
  const x = trimmed(row);
  return [x.id, x.name, x.connection_type, x.endpoint, row.enabled ? 1 : 0].join("\u0001");
};

let dom = null;
let guard = null;
let session = null;

function ensureDom() {
  if (dom) return dom;

  const overlay = document.createElement("div");
  overlay.id = "docker-host-editor-overlay";
  overlay.className =
    "fixed inset-0 z-[200] hidden items-center justify-center bg-black/60 p-4";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
    <div class="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl border border-base-content/15 bg-base-100 p-3 sm:p-4 shadow-2xl text-base-content pointer-events-auto min-w-0">
      <div class="flex items-center gap-2">
        <h2 id="dh-editor-title" class="text-title font-semibold min-w-0 truncate"></h2>
        <span id="dh-editor-count" class="ml-auto text-caption text-muted shrink-0"></span>
        <button type="button" id="dh-editor-close" class="btn btn-ghost btn-sm btn-square shrink-0" title="${escapeHtml(t("Close"))}">✕</button>
      </div>

      <div id="dh-editor-main" class="min-w-0">
        <div class="mt-2 min-w-0">
          <div class="hidden sm:grid grid-cols-[1fr_6.5rem_minmax(0,1.6fr)_4.5rem_7.5rem] items-center gap-2 border-b border-base-content/10 px-1 pb-1 text-caption text-muted">
            <span>${escapeHtml(t("Name (optional)"))}</span>
            <span>${escapeHtml(t("Connection type"))}</span>
            <span>${escapeHtml(t("Endpoint"))}</span>
            <span class="text-center">${escapeHtml(t("Enabled"))}</span>
            <span></span>
          </div>
          <div id="dh-editor-rows" class="max-h-[55vh] overflow-y-auto overflow-x-clip divide-y divide-base-content/10 sm:divide-y-0"></div>
        </div>
        <button type="button" id="dh-editor-add-first" class="btn btn-outline btn-sm mt-2 hidden w-full">${escapeHtml(t("+ Add Docker host"))}</button>
      </div>

      <div id="dh-editor-footer" class="mt-3 flex flex-col-reverse gap-2 border-t border-base-content/10 pt-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex min-w-0 flex-col gap-0.5">
          <span id="dh-editor-changes" class="text-caption text-muted"></span>
          <span id="dh-editor-note" class="text-caption text-warning"></span>
        </div>
        <div class="flex w-full gap-2 sm:ml-auto sm:w-auto">
          <button type="button" id="dh-editor-cancel" class="btn btn-ghost btn-sm flex-1 sm:flex-none">${escapeHtml(t("Cancel"))}</button>
          <button type="button" id="dh-editor-confirm" class="btn btn-primary btn-sm flex-1 sm:flex-none">${escapeHtml(t("Confirm"))}</button>
        </div>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  dom = {
    overlay,
    title: overlay.querySelector("#dh-editor-title"),
    count: overlay.querySelector("#dh-editor-count"),
    rows: overlay.querySelector("#dh-editor-rows"),
    main: overlay.querySelector("#dh-editor-main"),
    addFirst: overlay.querySelector("#dh-editor-add-first"),
    note: overlay.querySelector("#dh-editor-note"),
    footer: overlay.querySelector("#dh-editor-footer"),
    changes: overlay.querySelector("#dh-editor-changes"),
    close: overlay.querySelector("#dh-editor-close"),
    cancel: overlay.querySelector("#dh-editor-cancel"),
    confirm: overlay.querySelector("#dh-editor-confirm"),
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

function renderRows() {
  const d = ensureDom();
  if (!session) return;

  d.rows.innerHTML = session.rows
    .map((row) => {
      const typeOpts = CONNECTION_TYPES.map(
        (c) =>
          `<option value="${c}"${row.connection_type === c ? " selected" : ""}>${c}</option>`,
      ).join("");
      return `
      <div class="py-2 sm:py-1.5 sm:grid sm:grid-cols-[1fr_6.5rem_minmax(0,1.6fr)_4.5rem_7.5rem] sm:items-center sm:gap-2" data-row-id="${escapeHtml(row.rowId)}">
        <label class="form-control sm:contents">
          <span class="text-caption sm:hidden">${escapeHtml(t("Name (optional)"))}</span>
          <input data-field="name" class="input input-bordered input-sm w-full min-w-0" value="${escapeHtml(row.name)}" />
        </label>
        <label class="form-control sm:contents mt-1 sm:mt-0">
          <span class="text-caption sm:hidden">${escapeHtml(t("Connection type"))}</span>
          <select data-field="connection_type" class="select select-bordered select-sm w-full">${typeOpts}</select>
        </label>
        <label class="form-control sm:contents mt-1 sm:mt-0">
          <span class="text-caption sm:hidden">${escapeHtml(t("Endpoint"))}</span>
          <input data-field="endpoint" class="input input-bordered input-sm w-full min-w-0 font-mono" placeholder="/var/run/docker.sock or http://host:2375" value="${escapeHtml(row.endpoint)}" />
        </label>
        <div class="flex items-center justify-start sm:justify-center gap-2 mt-1 sm:mt-0">
          <label class="label cursor-pointer gap-2 py-0">
            <input data-field="enabled" type="checkbox" class="checkbox checkbox-sm"${row.enabled ? " checked" : ""} />
            <span class="text-caption sm:hidden">${escapeHtml(t("Enabled"))}</span>
          </label>
        </div>
        <div class="ml-auto flex items-center gap-0.5 mt-1 sm:mt-0 sm:ml-0 sm:justify-center">
          <span data-issue class="text-warning shrink-0" title=""></span>
          <button type="button" data-action="test" class="btn btn-ghost btn-sm btn-square hover:text-primary" title="${escapeHtml(t("Test connection"))}" aria-label="${escapeHtml(t("Test connection"))}">${testSvg}</button>
          <button type="button" data-action="add" class="btn btn-ghost btn-sm btn-square hover:text-primary" title="${escapeHtml(t("Add Docker host below"))}" aria-label="${escapeHtml(t("Add Docker host below"))}">${plusSvg}</button>
          <button type="button" data-action="remove" class="btn btn-ghost btn-sm btn-square hover:text-error" title="${escapeHtml(t("Remove"))}" aria-label="${escapeHtml(t("Remove"))}">${trashSvg}</button>
        </div>
      </div>`;
    })
    .join("");

  d.addFirst.classList.toggle("hidden", session.rows.length > 0);
  updateIndicators();
}

function updateIndicators() {
  const d = ensureDom();
  if (!session) return;
  const rows = session.rows;
  let errors = 0;

  for (const row of rows) {
    const issues = isBlank(row) ? [] : rowIssues(row, rows);
    if (issues.length) errors++;

    const wrap = d.rows.querySelector(`[data-row-id="${row.rowId}"]`);
    if (!wrap) continue;
    wrap.querySelector('[data-field="endpoint"]')?.classList.toggle(
      "input-error",
      !isBlank(row) && issues.some((i) => /endpoint|Endpoint/i.test(i)),
    );
    const mark = wrap.querySelector("[data-issue]");
    if (mark) {
      mark.innerHTML = issues.length ? warnSvg : "";
      mark.title = issues.join(" · ");
    }
  }

  const live = rows.filter((r) => !isBlank(r)).length;
  d.count.textContent =
    live === 1 ? t("{{n}} Docker host", { n: live }) : t("{{n}} Docker hosts", { n: live });
  d.note.textContent = errors
    ? t("{{n}} row(s) need attention before saving.", { n: errors })
    : "";

  guard.refresh({ errors, blockReason: "" });
}

function bindStaticEvents() {
  const d = dom;
  const rowOf = (el) =>
    session?.rows.find((r) => r.rowId === el.closest("[data-row-id]")?.dataset.rowId);

  d.rows.addEventListener("input", (e) => {
    const field = e.target.dataset.field;
    if (!session || !["name", "endpoint"].includes(field)) return;
    const row = rowOf(e.target);
    if (!row) return;
    row[field] = e.target.value;
    updateIndicators();
  });

  d.rows.addEventListener("change", (e) => {
    const field = e.target.dataset.field;
    if (!session) return;
    const row = rowOf(e.target);
    if (!row) return;
    if (field === "enabled") {
      row.enabled = e.target.checked;
      updateIndicators();
      return;
    }
    if (field === "connection_type") {
      row.connection_type = e.target.value;
      updateIndicators();
    }
  });

  d.rows.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-action]");
    if (!session || !btn) return;
    const row = rowOf(btn);
    if (!row) return;
    const action = btn.dataset.action;
    if (action === "add") {
      const index = session.rows.findIndex((r) => r.rowId === row.rowId);
      const newRow = {
        rowId: nextId(),
        id: newHostId(),
        name: "",
        connection_type: "socket",
        endpoint: "",
        enabled: true,
      };
      session.rows.splice(index + 1, 0, newRow);
      renderRows();
      d.rows.querySelector(`[data-row-id="${newRow.rowId}"] [data-field="endpoint"]`)?.focus();
      return;
    }
    if (action === "remove") {
      session.rows = session.rows.filter((r) => r.rowId !== row.rowId);
      renderRows();
      return;
    }
    if (action === "test") {
      const testHost = session.opts.testHost;
      const toast = session.opts.onToast;
      if (typeof testHost !== "function") {
        toast?.(t("Test not available"), "error");
        return;
      }
      const x = trimmed(row);
      if (!x.endpoint) {
        toast?.(t("Endpoint is required"), "error");
        return;
      }
      btn.disabled = true;
      try {
        const result = await testHost({
          connection_type: x.connection_type,
          endpoint: x.endpoint,
        });
        if (result?.ok) {
          const ver =
            result.version?.Version || result.version?.ApiVersion || "";
          toast?.(
            ver ? `${t("Docker host OK")} (${ver})` : t("Docker host OK"),
            "success",
          );
        } else {
          toast?.(
            `${t("Docker host test failed")}${result?.error ? `: ${result.error}` : ""}`,
            "error",
          );
        }
      } catch (err) {
        toast?.(
          `${t("Docker host test failed")}${err?.message ? `: ${err.message}` : ""}`,
          "error",
        );
        session.opts.onError?.(err);
      } finally {
        btn.disabled = false;
      }
    }
  });

  d.addFirst.addEventListener("click", () => {
    if (!session) return;
    session.rows.push({
      rowId: nextId(),
      id: newHostId(),
      name: "",
      connection_type: "socket",
      endpoint: "/var/run/docker.sock",
      enabled: true,
    });
    renderRows();
  });

  d.close.addEventListener("click", () => guard.requestClose("button"));
  d.cancel.addEventListener("click", () => guard.requestClose("button"));
  d.confirm.addEventListener("click", confirmModal);
  d.overlay.addEventListener("mousedown", (e) => {
    if (e.target === d.overlay) guard.requestClose("overlay");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && session) guard.requestClose("escape");
  });
}

function openModal(input, opts) {
  const d = ensureDom();
  const parsed = parseValue(input.value);
  session = {
    input,
    opts,
    rows: toRows(parsed),
  };

  d.title.textContent = t(opts.title);
  d.confirm.textContent = t("Confirm");
  d.confirm.disabled = false;

  guard.begin(session.rows, { opener: document.activeElement });
  renderRows();
  d.overlay.classList.remove("hidden");
  d.overlay.classList.add("flex");
  d.overlay.style.display = "flex";
  try {
    document.documentElement.classList.add("overflow-hidden");
  } catch (_) {}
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
  } catch (_) {}
  session = null;
  guard.end();
}

function confirmModal() {
  if (!session || ensureDom().confirm.disabled) return;
  session.input.value = serialize(session.rows);
  session.input.dispatchEvent(new Event("change", { bubbles: true }));
  closeModal();
}

/**
 * @param {string|Element} selector
 * @param {object} [options]
 * @returns {() => void}
 */
export function attach(selector, options = {}) {
  const input =
    typeof selector === "string" ? document.querySelector(selector) : selector;
  if (!input) return () => {};

  const opts = { ...DEFAULTS, ...options };

  const field = mountEditField(input, {
    ariaLabel: opts.title,
    renderSummary(box, value) {
      const hosts = parseValue(value);
      renderChipSummary(box, {
        items: hosts,
        maxChips: opts.maxChips,
        emptyText: opts.emptyText,
        tooltipOf: (h) =>
          `${displayName(h)} [${h.connection_type}] ${h.endpoint}${h.enabled === false ? " (disabled)" : ""}`,
        chipHtml: (h) =>
          `<span class="badge badge-sm ${h.enabled === false ? "badge-ghost" : "badge-outline"}">${escapeHtml(displayName(h))}</span>`,
      });
    },
    onEdit: () => openModal(input, opts),
  });

  return () => {
    if (session?.input === input) closeModal();
    field?.button?.remove();
    field?.box?.parentElement?.remove();
  };
}

export default { attach };
