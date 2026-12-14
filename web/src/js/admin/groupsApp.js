/**
 * Group maintenance UI controller.
 */

import { createApiClient } from "../api/client.js";
import { t, getSourceText } from "../i18n.js";
import { createEndpoints } from "../api/endpoints.js";
import { createGroupService } from "../services/groupService.js";
import { createEntityService } from "../services/entityService.js";
import { createQuickEditModal } from "../components/QuickEditModal.js";
import {
  DEFAULT_API_BASE,
  DEFAULT_NON_GROUP_ID,
  ADMIN_PAGE_SIZES,
} from "../config/constants.js";
import { store } from "../state/store.js";

import {
  iconEdit,
  iconDelete,
  resolveGroupIcon,
  iconPrevious,
  iconNext,
} from "../utils/icons.js";
import { escapeHTML } from "../utils/html.js";

export function createGroupsApp(options = {}) {
  let apiBase = options.apiBase || DEFAULT_API_BASE;
  let client = createApiClient({ baseUrl: apiBase, fetchImpl: options.fetchImpl });
  let endpoints = createEndpoints(client);
  let service = createGroupService({ endpoints });
  // Only needed to satisfy QuickEditModal's shared entity+group dialog
  // pair — this page never opens the entity dialog itself.
  let entityService = createEntityService({ endpoints });
  /** Created once in start(), after any api_base_url override — see
   * setApiBase()'s doc comment. */
  let quickEditModal = null;

  let groups = [];
  const filters = { is_enabled: "", check_enabled: "", notify_enabled: "", dnd_exempt: "", q: "" };
  let sortState = { key: "id", dir: "asc" };
  const PAGE_SIZES = ADMIN_PAGE_SIZES;
  let page = 1;
  let pageSize = store.getAdminGroupPageSize();

  function setPageSize(value) {
    const next = Number(value);
    pageSize = PAGE_SIZES.includes(next) ? next : 25;
    page = 1;
    store.setAdminGroupPageSize(pageSize);
    renderTable();
  }

  const root = options.root || document;

  function el(id) {
    return root.getElementById ? root.getElementById(id) : document.getElementById(id);
  }

  function flagOn(v) {
    if (v === false || v === 0 || v === "false" || v === "0") return false;
    return true;
  }

  function setApiBase(base) {
    if (!base || base === apiBase) return;
    apiBase = base;
    client = createApiClient({ baseUrl: apiBase, fetchImpl: options.fetchImpl });
    endpoints = createEndpoints(client);
    service = createGroupService({ endpoints });
    entityService = createEntityService({ endpoints });
    // NOTE: same caveat as entitiesApp.js's setApiBase() — quickEditModal
    // (built in start()) is not rebuilt here; fine as long as nothing
    // calls setApiBase() after start() has run.
  }

  function showToast(msg, type = "info") {
    const box = el("toast-box");
    if (!box) {
      console.log(`[toast:${type}]`, msg);
      return;
    }
    const cls =
      type === "error" ? "alert-error" : type === "success" ? "alert-success" : "alert-info";
    const node = document.createElement("div");
    node.className = `alert ${cls} shadow-lg text-body`;
    node.innerHTML = `<span>${escapeHTML(msg)}</span>`;
    box.appendChild(node);
    setTimeout(() => node.remove(), 3200);
  }


  function rowToggle(id, field, on, kind = "success") {
    const cls =
      kind === "info"
        ? "toggle-info"
        : kind === "warning"
          ? "toggle-warning"
          : kind === "accent"
            ? "toggle-accent"
            : "toggle-success";
    // Built-in Non-Grouped (id=1000) must always stay Active on the dashboard.
    const lockActive =
      Number(id) === DEFAULT_NON_GROUP_ID && (field === "is_enabled" || field === "enabled");
    const checked = lockActive ? true : on;
    const disabledAttr = lockActive ? " disabled" : "";
    const title = lockActive
      ? t("Non-Grouped is always active")
      : t(
          field === "check_enabled"
            ? "Check enabled"
            : field === "notify_enabled"
              ? "Notify enabled"
              : field === "dnd_exempt"
                ? "DND exempt"
                : field === "enabled" || field === "is_enabled"
                  ? "Active (visible on dashboard)"
                  : field,
        );
    return `<input type="checkbox" class="toggle toggle-sm ${cls} row-flag"
      data-id="${id}" data-field="${field}"
      ${checked ? "checked" : ""}${disabledAttr} title="${escapeHTML(title)}" />`;
  }

  function compareRows(a, b, key, dir) {
    const mul = dir === "desc" ? -1 : 1;
    let va = a?.[key];
    let vb = b?.[key];
    if (key === "name" || key === "description" || key === "tags") {
      va = (va || "").toString().toLowerCase();
      vb = (vb || "").toString().toLowerCase();
    } else if (
      ["is_enabled", "check_enabled", "notify_enabled", "dnd_exempt"].includes(key)
    ) {
      va = flagOn(va) ? 1 : 0;
      vb = flagOn(vb) ? 1 : 0;
    } else if (key === "id") {
      va = Number(va) || 0;
      vb = Number(vb) || 0;
    } else {
      va = va == null ? "" : String(va).toLowerCase();
      vb = vb == null ? "" : String(vb).toLowerCase();
    }
    if (va < vb) return -1 * mul;
    if (va > vb) return 1 * mul;
    return 0;
  }

  function sortedGroups() {
    const rows = Array.isArray(groups) ? [...groups] : [];
    rows.sort((a, b) => compareRows(a, b, sortState.key, sortState.dir));
    return rows;
  }

  function updateSortHeaders() {
    const thead = el("group-thead");
    if (!thead) return;
    thead.querySelectorAll("[data-sort]").forEach((th) => {
      const k = th.dataset.sort;
      // English source (not the already-translated text), so the header can be re-translated on language change
      if (!th.dataset.label) th.dataset.label = getSourceText(th).replace(/[\s▲▼]+$/g, "").trim();
      const label = t(th.dataset.label, th.dataset.i18nContext ? { context: th.dataset.i18nContext } : {});
      if (k === sortState.key) {
        th.textContent = label + (sortState.dir === "asc" ? " ▲" : " ▼");
        th.classList.add("text-base-content");
      } else {
        th.textContent = label;
        th.classList.remove("text-base-content");
      }
    });
  }

  function setControlUsability(id) {
    const isDisabled = id === DEFAULT_NON_GROUP_ID;
    return {
      disabledClass: isDisabled ? "disabled:text-faint!" : "",
      disabledAttr: isDisabled ? 'disabled="disabled"' : "",
    };
  }
  function renderTable() {
    const tbody = el("group-tbody");
    const cards = el("group-cards");
    if (!tbody) return;
    if (!groups.length) {
      tbody.innerHTML = `<tr><td colspan="9" class="text-center py-10 text-muted">${t("No groups found")}</td></tr>`;
      if (cards) cards.innerHTML = `<div class="text-center py-10 text-muted">${t("No groups found")}</div>`;
      renderPager("group-pager", 0, 1, pageSize, setGroupPage);
      return;
    }
    updateSortHeaders();
    const rows = sortedGroups();
    const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
    if (page > totalPages) page = totalPages;
    const start = (page - 1) * pageSize;
    const pageRows = rows.slice(start, start + pageSize);
    tbody.innerHTML = pageRows
      .map((g) => {
        const activeBadge = rowToggle(g.id, "is_enabled", flagOn(g.is_enabled), "success");
        const checkBadge = rowToggle(g.id, "check_enabled", flagOn(g.check_enabled), "info");
        const notifyBadge = rowToggle(g.id, "notify_enabled", flagOn(g.notify_enabled), "warning");
        const dndBadge = rowToggle(g.id, "dnd_exempt", flagOn(g.dnd_exempt), "accent");
        const { disabledClass, disabledAttr } = setControlUsability(g.id);
        return `
        <tr class="hover" data-id="${g.id}">
          <td class="font-mono text-caption text-muted">${g.id}</td>
          <td>
            <div class="flex items-center gap-2">
              <img src="${escapeHTML(resolveGroupIcon(g))}" class="w-6 h-6 rounded object-contain bg-base-200" alt="" />
              <span class="font-medium">${escapeHTML(g.name || "")}</span>
            </div>
          </td>
          <td class="text-caption max-w-[16rem] truncate text-muted" title="${escapeHTML(g.description || "")}">${escapeHTML(g.description || "—")}</td>
          <td>${activeBadge}</td>
          <td>${checkBadge}</td>
          <td>${notifyBadge}</td>
          <td>${dndBadge}</td>
          <td class="text-caption truncate max-w-[8rem] text-muted">${escapeHTML(g.tags || "—")}</td>
          <td class="text-right whitespace-nowrap">
            <button type="button" class="btn btn-square w-7 h-7 btn-g-edit ${disabledClass}" ${disabledAttr} data-id="${g.id}">${iconEdit()}</button>
            <button type="button" class="btn btn-square w-7 h-7 text-error btn-g-delete ${disabledClass}" ${disabledAttr} data-id="${g.id}">${iconDelete()}</button>
          </td>
        </tr>`;
      })
      .join("");
    if (cards) {
      cards.innerHTML = pageRows.map((g) => {
        const activeBadge = rowToggle(g.id, "is_enabled", flagOn(g.is_enabled), "success");
        const checkBadge = rowToggle(g.id, "check_enabled", flagOn(g.check_enabled), "info");
        const notifyBadge = rowToggle(g.id, "notify_enabled", flagOn(g.notify_enabled), "warning");
        const dndBadge = rowToggle(g.id, "dnd_exempt", flagOn(g.dnd_exempt), "accent");
        const { disabledClass, disabledAttr } = setControlUsability(g.id);
        return `<article class="card border border-base-content/10 bg-base-100 shadow-sm" data-id="${g.id}">
          <div class="card-body p-4 gap-3">
            <div class="flex items-start gap-3 min-w-0">
              <img src="${escapeHTML(resolveGroupIcon(g))}" class="w-9 h-9 rounded-lg object-contain bg-base-200 shrink-0" alt="" />
              <div class="min-w-0 flex-1"><div class="font-medium break-words">${escapeHTML(g.name || "")}</div><div class="text-caption text-muted font-mono">#${g.id}</div></div>
            </div>
            <div class="text-body"><div class="text-caption text-muted mb-1">${t("Description")}</div><div class="break-words">${escapeHTML(g.description || "—")}</div></div>
            <!-- UG-MOBILE-LAYOUT-20261030 -->
            <div class="grid grid-cols-2 gap-x-3 gap-y-1">
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${activeBadge}<span class="text-caption">${t("Active")}</span></label>
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${checkBadge}<span class="text-caption">${t("Check")}</span></label>
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${notifyBadge}<span class="text-caption">${t("Notify")}</span></label>
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${dndBadge}<span class="text-caption">${t("DND Exempt", { context: "column" })}</span></label>
            </div>
            <div class="flex items-start justify-between gap-3 border-t border-base-content/10 pt-3">
              <div class="min-w-0"><div class="text-caption text-muted mb-1">${t("Tags")}</div><div class="text-body break-words">${escapeHTML(g.tags || "—")}</div></div>
              <div class="flex gap-1 shrink-0"><button type="button" class="btn btn-square btn-sm btn-g-edit ${disabledClass}" ${disabledAttr} aria-label="${escapeHTML(t("Edit group"))} ${g.id}" data-id="${g.id}">${iconEdit()}</button><button type="button" class="btn btn-square btn-sm text-error btn-g-delete ${disabledClass}" ${disabledAttr} aria-label="${escapeHTML(t("Delete group"))} ${g.id}" data-id="${g.id}">${iconDelete()}</button></div>
            </div>
          </div>
        </article>`;
      }).join("");
    }
    renderPager("group-pager", rows.length, page, pageSize, setGroupPage);
  }

  function setGroupPage(nextPage) {
    page = Math.max(1, Number(nextPage) || 1);
    renderTable();
  }

  function renderPager(id, total, currentPage, size, onPage) {
    const host = el(id);
    if (!host) return;
    const totalPages = Math.max(1, Math.ceil(total / size));
    const from = total ? (currentPage - 1) * size + 1 : 0;
    const to = total ? Math.min(currentPage * size, total) : 0;
    const buttons = [
      { label: iconPrevious(), page: currentPage - 1, disabled: currentPage <= 1, title: t("Previous page") },
      { label: iconNext(), page: currentPage + 1, disabled: currentPage >= totalPages, title: t("Next page") },
    ];
    host.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2 text-caption">
        <div class="text-muted">${t("{{from}}–{{to}} of {{total}}", { from, to, total })}</div>
        <div class="flex items-center gap-2">
          <label class="flex items-center gap-1 text-muted whitespace-nowrap shrink-0">
            <span>${t("Rows")}</span>
            <select class="select select-bordered select-sm pager-size" aria-label="${t("Rows per page")}">
              ${PAGE_SIZES.map((n) => `<option value="${n}" ${n === size ? "selected" : ""}>${n}</option>`).join("")}
            </select>
          </label>
          <span class="min-w-[4rem] text-center">${t("Page {{current}} / {{total}}", { current: currentPage, total: totalPages })}</span>
          ${buttons.map((b) => `<button type="button" class="btn btn-ghost btn-sm pager-page" data-page="${b.page}" title="${b.title}" ${b.disabled ? "disabled" : ""}>${b.label}</button>`).join("")}
        </div>
      </div>`;
    host.querySelector(".pager-size")?.addEventListener("change", (e) => setPageSize(e.target.value));
    host.querySelectorAll(".pager-page").forEach((btn) => {
      btn.addEventListener("click", () => onPage(btn.dataset.page));
    });
  }


  async function reload() {
    const query = { admin: true };
    if (filters.is_enabled === "true") query.is_enabled = true;
    if (filters.is_enabled === "false") query.is_enabled = false;
    if (filters.check_enabled === "true") query.check_enabled = true;
    if (filters.check_enabled === "false") query.check_enabled = false;
    if (filters.notify_enabled === "true") query.notify_enabled = true;
    if (filters.notify_enabled === "false") query.notify_enabled = false;
    if (filters.q) query.q = filters.q;
    try {
      let rows = await service.list(query);
      if (filters.dnd_exempt === "true") {
        rows = rows.filter((r) => flagOn(r.dnd_exempt));
      } else if (filters.dnd_exempt === "false") {
        rows = rows.filter((r) => !flagOn(r.dnd_exempt));
      }
      groups = rows;
      renderTable();
      const c = el("group-count");
      if (c) c.textContent = String(groups.length);
    } catch (e) {
      console.error(e);
      showToast(e.message || t("Failed to load groups"), "error");
    }
  }

  function bind() {
    // Rows, pager, toggle titles and sortable headers are built in JS: repaint them when the language changes.
    window.addEventListener("ug:languagechange", () => renderTable());
    el("btn-group-new")?.addEventListener("click", () => quickEditModal.openGroup(null));

    el("filter-group-enabled")?.addEventListener("change", (e) => {
      filters.is_enabled = e.target.value;
      page = 1;
      reload();
    });
    el("filter-group-check-enabled")?.addEventListener("change", (e) => {
      filters.check_enabled = e.target.value;
      page = 1;
      reload();
    });
    el("filter-group-notify-enabled")?.addEventListener("change", (e) => {
      filters.notify_enabled = e.target.value;
      page = 1;
      reload();
    });

    el("filter-group-dnd-exempt")?.addEventListener("change", (e) => {
      filters.dnd_exempt = e.target.value;
      page = 1;
      reload();
    });

    const groupPanel = el("panel-groups") || document;
    groupPanel.addEventListener("click", (e) => {
      const th = e.target.closest("#group-thead [data-sort]");
      if (!th) return;
      e.preventDefault();
      const key = th.getAttribute("data-sort");
      if (!key) return;
      if (sortState.key === key) {
        sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
      } else {
        sortState.key = key;
        sortState.dir = "asc";
      }
      page = 1;
      renderTable();
    });

    (el("panel-groups") || document).addEventListener("change", async (e) => {
      const input = e.target.closest("input.row-flag");
      if (!input) return;
      const id = input.dataset.id;
      const field = input.dataset.field;
      if (!id || !field) return;
      // Non-Grouped Active is not user-editable (backend also rejects this).
      if (
        Number(id) === DEFAULT_NON_GROUP_ID &&
        (field === "is_enabled" || field === "enabled")
      ) {
        input.checked = true;
        return;
      }
      const next = !!input.checked;
      input.disabled = true;
      try {
        // Prefer patch/controls if available; fall back to update
        if (typeof service.patch === "function") {
          await service.patch(id, { [field]: next });
        } else if (typeof service.update === "function") {
          await service.update(id, { [field]: next });
        } else {
          throw new Error(t("No patch/update on group service"));
        }
        const row = groups.find((x) => String(x.id) === String(id));
        if (row) row[field] = next;
        const cascadeNote =
          field === "is_enabled"
            ? t(" (targets Active cascaded)")
            : field === "check_enabled" || field === "notify_enabled" || field === "dnd_exempt"
              ? t(" (cascaded to targets)")
              : "";
        showToast(t("Group #{{id}} · {{field}} → {{value}}", { id, field, value: String(next) }) + cascadeNote, "success");
      } catch (err) {
        input.checked = !next;
        showToast(err.message || t("Update failed"), "error");
      } finally {
        input.disabled = false;
      }
    });
    let searchTimer = null; // NOT named "t": that would shadow the imported t()
    el("filter-group-q")?.addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        filters.q = e.target.value.trim();
        page = 1;
        reload();
      }, 280);
    });

    (el("panel-groups") || document).addEventListener("click", async (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      const id = btn.dataset.id;
      if (!id) return;

      if (btn.classList.contains("btn-g-edit")) {
        quickEditModal.openGroup(id);
        return;
      }
      if (btn.classList.contains("btn-g-toggle")) {
        const g = groups.find((x) => String(x.id) === String(id));
        if (!g) return;
        try {
          await service.patch(id, { is_enabled: !g.is_enabled });
          showToast(g.is_enabled ? t("Group #{{id}} disabled", { id }) : t("Group #{{id}} enabled", { id }), "success");
          await reload();
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }
      if (btn.classList.contains("btn-g-delete")) {
        const g = groups.find((x) => String(x.id) === String(id));
        if (!confirm(t("Delete group «{{label}}» (#{{id}})?\nTargets will be ungrouped (group_id cleared).", { label: g?.name || id, id })))
          return;
        try {
          await service.remove(id);
          showToast(t("Deleted group #{{id}}", { id }), "success");
          await reload();
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

  }

  async function start(config = {}) {
    if (config.api_base_url) setApiBase(config.api_base_url);
    quickEditModal = createQuickEditModal({
      entityService,
      groupService: service,
      toast: showToast,
      onSaved: () => reload(),
    });
    bind();
    await reload();
  }

  return { start, reload, setApiBase };
}
