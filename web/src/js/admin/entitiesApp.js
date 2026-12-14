/**
 * Entity maintenance UI controller.
 * Mount: entities.html → <script type="module" src="./js/admin/entitiesMain.js">
 */

import { createApiClient } from "../api/client.js";
import { t, getLanguage, getSourceText } from "../i18n.js";
import { createEndpoints } from "../api/endpoints.js";
import { createEntityService } from "../services/entityService.js";
import { createGroupService } from "../services/groupService.js";
import { createQuickEditModal } from "../components/QuickEditModal.js";
import {
  CHECK_TYPES,
  getCheckTypeLabel,
  DEFAULT_API_BASE,
  ADMIN_PAGE_SIZES,
} from "../config/constants.js";
import { store } from "../state/store.js";
import { escapeHTML, safeURL } from "../utils/html.js";
import { formatShanghaiTime } from "../utils/time.js";
import {
  iconEdit,
  iconDelete,
  resolveTargetIcon,
  iconPrevious,
  iconNext,
} from "../utils/icons.js";
import { applyFooterVersion } from "../utils/footer.js";

/**
 * @param {object} [options]
 * @param {string} [options.apiBase]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => Promise<object>} [options.configPromise]
 */
export function createEntitiesApp(options = {}) {
  let apiBase = options.apiBase || DEFAULT_API_BASE;
  let client = createApiClient({
    baseUrl: apiBase,
    fetchImpl: options.fetchImpl,
  });
  let endpoints = createEndpoints(client);
  let service = createEntityService({ endpoints });
  // Only needed to satisfy QuickEditModal's shared entity+group dialog
  // pair — this page never opens the group dialog itself.
  let groupService = createGroupService({ endpoints });
  /** Created once in start(), after any api_base_url override from
   * config has been applied — see setApiBase()'s doc comment. */
  let quickEditModal = null;

  /** @type {Array} */
  let entities = [];
  /** @type {Array<{id: number, name: string}>} */
  let groups = [];

  const filters = {
    group_id: "",
    enabled: "",
    check_enabled: "",
    notify_enabled: "",
    dnd_exempt: "",
    check_type: "",
    q: "",
  };

  /** @type {{ key: string, dir: "asc"|"desc" }} */
  let sortState = { key: "id", dir: "asc" };
  const PAGE_SIZES = ADMIN_PAGE_SIZES;
  let page = 1;
  let pageSize = store.getAdminEntityPageSize();

  function setPageSize(value) {
    const next = Number(value);
    pageSize = PAGE_SIZES.includes(next) ? next : 25;
    page = 1;
    store.setAdminEntityPageSize(pageSize);
    renderTable();
  }

  function setApiBase(base) {
    if (!base || base === apiBase) return;
    apiBase = base;
    client = createApiClient({
      baseUrl: apiBase,
      fetchImpl: options.fetchImpl,
    });
    endpoints = createEndpoints(client);
    service = createEntityService({ endpoints });
    groupService = createGroupService({ endpoints });
    // NOTE: quickEditModal (built in start()) is NOT rebuilt here — it
    // captures `service`/`groupService` by value at creation time. This
    // is fine today since nothing calls setApiBase() after start() has
    // run; if that ever changes, rebuild quickEditModal here too.
  }

  function el(id) {
    return document.getElementById(id);
  }

  /** Treat only explicit false/0 as off; missing fields default on (server default). */
  function flagOn(v) {
    if (v === false || v === 0 || v === "false" || v === "0") return false;
    return true;
  }

  function showToast(msg, type = "info") {
    const box = el("toast-box");
    if (!box) {
      console.log(`[toast:${type}]`, msg);
      return;
    }
    const alertClass =
      type === "error"
        ? "alert-error"
        : type === "success"
          ? "alert-success"
          : "alert-info";
    const node = document.createElement("div");
    node.className = `alert ${alertClass} shadow-lg text-body`;
    node.innerHTML = `<span>${escapeHTML(msg)}</span>`;
    box.appendChild(node);
    setTimeout(() => node.remove(), 3200);
  }

  function groupName(id) {
    if (id == null) return "—";
    const g = groups.find((x) => String(x.id) === String(id));
    return g ? g.name : `#${id}`;
  }

  function renderFilters() {
    const groupSel = el("filter-group");
    if (groupSel) {
      const cur = groupSel.value;
      groupSel.innerHTML =
        `<option value="">${t("All groups")}</option>` +
        groups
          .map(
            (g) =>
              `<option value="${escapeHTML(String(g.id))}">${escapeHTML(g.name || `#${g.id}`)}</option>`
          )
          .join("");
      groupSel.value = cur || filters.group_id;
    }

    const typeSel = el("filter-check-type");
    if (typeSel) {
      const cur = typeSel.value;
      typeSel.innerHTML =
        `<option value="">${t("All types")}</option>` +
        CHECK_TYPES.map(
          (type) => `<option value="${type}">${escapeHTML(getCheckTypeLabel(type))}</option>`
        ).join("");
      typeSel.value = cur || filters.check_type;
      typeSel.dataset.ready = "1";
    }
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
    return `<input type="checkbox" class="toggle toggle-sm ${cls} row-flag"
      data-id="${id}" data-field="${field}"
      ${on ? "checked" : ""} title="${escapeHTML(t(field === "check_enabled" ? "Check enabled" : field === "notify_enabled" ? "Notify enabled" : field === "dnd_exempt" ? "DND exempt" : field === "enabled" ? "Active (visible on dashboard)" : field))}" />`;
  }

  function compareRows(a, b, key, dir) {
    const mul = dir === "desc" ? -1 : 1;
    let va = a?.[key];
    let vb = b?.[key];
    if (key === "name") {
      va = (a.name || a.url || "").toLowerCase();
      vb = (b.name || b.url || "").toLowerCase();
    } else if (key === "tags") {
      va = (a.tags || "").toLowerCase();
      vb = (b.tags || "").toLowerCase();
    } else if (key === "group_id") {
      va = groupName(a.group_id).toLowerCase();
      vb = groupName(b.group_id).toLowerCase();
    } else if (
      ["enabled", "check_enabled", "notify_enabled", "dnd_exempt"].includes(key)
    ) {
      va = flagOn(va) ? 1 : 0;
      vb = flagOn(vb) ? 1 : 0;
    } else if (key === "id") {
      va = Number(va) || 0;
      vb = Number(vb) || 0;
    } else if (key === "check_type") {
      va = getCheckTypeLabel(va || "HTTP");
      vb = getCheckTypeLabel(vb || "HTTP");
    } else {
      va = va == null ? "" : String(va).toLowerCase();
      vb = vb == null ? "" : String(vb).toLowerCase();
    }
    if (key === "check_type") return va.localeCompare(vb, getLanguage(), { sensitivity: "base" }) * mul;
    if (va < vb) return -1 * mul;
    if (va > vb) return 1 * mul;
    return 0;
  }

  function sortedEntities() {
    const rows = Array.isArray(entities) ? [...entities] : [];
    rows.sort((a, b) => compareRows(a, b, sortState.key, sortState.dir));
    return rows;
  }

  function updateSortHeaders() {
    const thead = el("entity-thead");
    if (!thead) return;
    thead.querySelectorAll("[data-sort]").forEach((th) => {
      const k = th.dataset.sort;
      if (!th.dataset.label) {
        // English source (not the already-translated text), so the header can be re-translated on language change
        th.dataset.label = getSourceText(th).replace(/[\s▲▼]+$/g, "").trim();
      }
      const label = t(th.dataset.label, th.dataset.i18nContext ? { context: th.dataset.i18nContext } : {});
      const mark = k === sortState.key ? (sortState.dir === "asc" ? " ▲" : " ▼") : "";
      th.innerHTML = `${label}<span class="text-muted">${mark}</span>`;
      th.classList.toggle("text-base-content", k === sortState.key);
      th.classList.add("cursor-pointer", "select-none");
    });
  }

  function renderTable() {
    const tbody = el("entity-tbody");
    const cards = el("entity-cards");
    if (!tbody) return;

    if (!entities.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="11" class="text-center py-10 text-muted">
            ${t("No targets found")}
          </td>
        </tr>`;
      if (cards) cards.innerHTML = `<div class="text-center py-10 text-muted">${t("No targets found")}</div>`;
      renderPager("entity-pager", 0, 1, pageSize, setEntityPage);
      return;
    }

    updateSortHeaders();
    const rows = sortedEntities();
    const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
    if (page > totalPages) page = totalPages;
    const start = (page - 1) * pageSize;
    const pageRows = rows.slice(start, start + pageSize);
    tbody.innerHTML = pageRows
      .map((e) => {
        const name = e.name || e.url || `#${e.id}`;
        const activeBadge = rowToggle(e.id, "enabled", flagOn(e.enabled), "success");
        const checkBadge = rowToggle(e.id, "check_enabled", flagOn(e.check_enabled), "info");
        const notifyBadge = rowToggle(e.id, "notify_enabled", flagOn(e.notify_enabled), "warning");
        const dndBadge = rowToggle(e.id, "dnd_exempt", flagOn(e.dnd_exempt), "accent");
        const typeBadge = `<span class="badge badge-outline badge-sm h-auto whitespace-normal text-center">${escapeHTML(getCheckTypeLabel(e.check_type || "HTTP"))}</span>`;
        return `
        <tr class="hover" data-id="${e.id}">
          <td class="whitespace-nowrap font-mono text-caption text-muted">${e.id}</td>
          <td>
            <div class="flex items-center gap-2 min-w-0">
              <img src="${escapeHTML(resolveTargetIcon(e))}" class="w-6 h-6 rounded object-contain bg-base-200" alt="" />
              <div class="min-w-0">
                <a href="${safeURL(e.url)}" target="_blank" class="link link-hover font-medium truncate max-w-[14rem]" title="${escapeHTML(name)}">${escapeHTML(name)}</a>
                <div class="text-caption truncate block max-w-[14rem] text-muted">${escapeHTML(e.description || "")}</div>
                </div>
            </div>
          </td>
          <td >${typeBadge}</td>
          <td class="text-caption">${escapeHTML(groupName(e.group_id))}</td>
          <td>${activeBadge}</td>
          <td>${checkBadge}</td>
          <td>${notifyBadge}</td>
          <td>${dndBadge}</td>
          <td>${escapeHTML(e.interval)}</td>
          <td class="text-caption truncate max-w-[8rem] text-muted">${escapeHTML(e.tags || "—")}</td>
          <td class="text-right whitespace-nowrap">
            <button type="button" class="btn btn-square w-7 h-7 btn-edit" data-id="${e.id}">${iconEdit()}</button>
            <button type="button" class="btn btn-square w-7 h-7 btn-delete text-error" data-id="${e.id}">${iconDelete()}</button>
          </td>
        </tr>`;
      })
      .join("");
    if (cards) {
      cards.innerHTML = pageRows.map((e) => {
        const name = e.name || e.url || `#${e.id}`;
        const activeBadge = rowToggle(e.id, "enabled", flagOn(e.enabled), "success");
        const checkBadge = rowToggle(e.id, "check_enabled", flagOn(e.check_enabled), "info");
        const notifyBadge = rowToggle(e.id, "notify_enabled", flagOn(e.notify_enabled), "warning");
        const dndBadge = rowToggle(e.id, "dnd_exempt", flagOn(e.dnd_exempt), "accent");
        return `<article class="card border border-base-content/10 bg-base-100 shadow-sm" data-id="${e.id}">
          <div class="card-body p-4 gap-3">
            <div class="flex items-start gap-3 min-w-0">
              <img src="${escapeHTML(resolveTargetIcon(e))}" class="w-9 h-9 rounded-lg object-contain bg-base-200 shrink-0" alt="" />
              <div class="min-w-0 flex-1">
                <a href="${safeURL(e.url)}" target="_blank" rel="noopener noreferrer" class="link link-hover ">
                  <span class="font-medium break-words">${escapeHTML(name)}</span>
                </a>
                <span class="badge badge-outline badge-sm">${escapeHTML(getCheckTypeLabel(e.check_type || "HTTP"))}</span>
                <div class="text-caption text-muted font-mono">#${e.id}</div>
                <div class="text-caption text-muted break-all">${escapeHTML(e.description || "")}</div>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-x-3 gap-y-1.5 text-body">
              <div><div class="text-caption text-muted">${t("Group")}</div><div class="break-words">${escapeHTML(groupName(e.group_id))}</div></div>
              <div><div class="text-caption text-muted">${t("Interval")}</div><div>${escapeHTML(e.interval)}</div></div>
            </div>
            <!-- UG-MOBILE-LAYOUT-20261030 -->
            <div class="grid grid-cols-2 gap-x-3 gap-y-1">
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${activeBadge}<span class="text-caption">${t("Active")}</span></label>
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${checkBadge}<span class="text-caption">${t("Check")}</span></label>
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${notifyBadge}<span class="text-caption">${t("Notify")}</span></label>
              <label class="label cursor-pointer justify-start gap-2 py-0.5 min-h-8">${dndBadge}<span class="text-caption">${t("DND Exempt", { context: "column" })}</span></label>
            </div>
            <div class="flex items-start justify-between gap-3 border-t border-base-content/10 pt-3">
              <div class="min-w-0"><div class="text-caption text-muted mb-1">${t("Tags")}</div><div class="text-body break-words">${escapeHTML(e.tags || "—")}</div></div>
              <div class="flex gap-1 shrink-0"><button type="button" class="btn btn-square btn-sm btn-edit" aria-label="${escapeHTML(t("Edit target"))} ${e.id}" data-id="${e.id}">${iconEdit()}</button><button type="button" class="btn btn-square btn-sm btn-delete text-error" aria-label="${escapeHTML(t("Delete target"))} ${e.id}" data-id="${e.id}">${iconDelete()}</button></div>
            </div>
          </div>
        </article>`;
      }).join("");
    }
    renderPager("entity-pager", rows.length, page, pageSize, setEntityPage);
  }

  function setEntityPage(nextPage) {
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
    const query = {};
    if (filters.group_id) query.group_id = filters.group_id;
    if (filters.enabled === "true") query.enabled = true;
    if (filters.enabled === "false") query.enabled = false;
    if (filters.check_enabled === "true") query.check_enabled = true;
    if (filters.check_enabled === "false") query.check_enabled = false;
    if (filters.notify_enabled === "true") query.notify_enabled = true;
    if (filters.notify_enabled === "false") query.notify_enabled = false;
    if (filters.check_type) query.check_type = filters.check_type;
    if (filters.q) query.q = filters.q;

    try {
      let rows = await service.list(query);
      if (filters.dnd_exempt === "true") {
        rows = rows.filter((r) => flagOn(r.dnd_exempt));
      } else if (filters.dnd_exempt === "false") {
        rows = rows.filter((r) => !flagOn(r.dnd_exempt));
      }
      entities = rows;
      renderTable();
      const countEl = el("entity-count");
      if (countEl) countEl.textContent = String(entities.length);
    } catch (e) {
      console.error(e);
      showToast(e.message || t("Failed to load targets"), "error");
    }
  }

  async function loadGroups() {
    try {
      groups = await service.listGroups();
    } catch (e) {
      console.warn("[entities] listGroups failed, trying tree fallback", e);
      try {
        const tree = await endpoints.getEntitiesTree();
        groups = (Array.isArray(tree) ? tree : []).map((g) => ({
          id: g.id,
          name: g.name,
        }));
      } catch (e2) {
        console.warn(e2);
        groups = [];
      }
    }
    renderFilters();
  }

  function bind() {
    // Rows, pager, toggle titles and sortable headers are built in JS: repaint them when the language changes.
    window.addEventListener("ug:languagechange", () => {
      renderFilters();
      renderTable();
    });
    el("btn-new")?.addEventListener("click", () => quickEditModal.openEntity(null));

    el("filter-group")?.addEventListener("change", (e) => {
      filters.group_id = e.target.value;
      page = 1;
      reload();
    });
    el("filter-enabled")?.addEventListener("change", (e) => {
      filters.enabled = e.target.value;
      page = 1;
      reload();
    });
    el("filter-check-enabled")?.addEventListener("change", (e) => {
      filters.check_enabled = e.target.value;
      page = 1;
      reload();
    });
    el("filter-notify-enabled")?.addEventListener("change", (e) => {
      filters.notify_enabled = e.target.value;
      page = 1;
      reload();
    });

    el("filter-dnd-exempt")?.addEventListener("change", (e) => {
      filters.dnd_exempt = e.target.value;
      page = 1;
      reload();
    });

    // Event delegation (thead may re-render labels; data-sort stays on <th>)
    const entityPanel = el("panel-entities") || document;
    entityPanel.addEventListener("click", (e) => {
      const th = e.target.closest("#entity-thead [data-sort]");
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

    (el("panel-entities") || document).addEventListener("change", async (e) => {
      const input = e.target.closest("input.row-flag");
      if (!input) return;
      const id = input.dataset.id;
      const field = input.dataset.field;
      if (!id || !field) return;
      const next = !!input.checked;
      input.disabled = true;
      try {

        await service.patch(id, { [field]: next });
        const row = entities.find((x) => String(x.id) === String(id));
        if (row) row[field] = next;
        showToast(t("Target #{{id}} · {{field}} → {{value}}", { id, field, value: String(next) }), "success");
      } catch (err) {
        input.checked = !next;
        showToast(err.message || t("Update failed"), "error");
      } finally {
        input.disabled = false;
      }
    });
    el("filter-check-type")?.addEventListener("change", (e) => {
      filters.check_type = e.target.value;
      page = 1;
      reload();
    });

    let searchTimer = null;
    el("filter-q")?.addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        filters.q = e.target.value.trim();
        page = 1;
        reload();
      }, 280);
    });

    (el("panel-entities") || document).addEventListener("click", async (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      const id = btn.dataset.id;
      if (!id) return;

      if (btn.classList.contains("btn-edit")) {
        quickEditModal.openEntity(id);
        return;
      }

      if (btn.classList.contains("btn-toggle")) {
        const entity = entities.find((x) => String(x.id) === String(id));
        if (!entity) return;
        try {
          await service.patch(id, { enabled: !entity.enabled });
          showToast(
            entity.enabled ? t("Target #{{id}} archived", { id }) : t("Target #{{id}} active", { id }),
            "success"
          );
          await reload();
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      if (btn.classList.contains("btn-delete")) {
        const entity = entities.find((x) => String(x.id) === String(id));
        const label = entity?.name || entity?.url || id;
        if (!confirm(t("Delete target «{{label}}» (#{{id}})?", { label, id }))) return;
        try {
          await service.remove(id);
          showToast(t("Deleted target #{{id}}", { id }), "success");
          await reload();
        } catch (err) {
          showToast(err.message, "error");
        }
      }
    });

  }

  async function start() {
    let config = {};
    try {
      if (options.configPromise) {
        config = await options.configPromise;
      } else if (typeof window !== "undefined" && window.configPromise) {
        config = await window.configPromise;
      }
    } catch (e) {
      console.error("[entities] config failed", e);
    }

    if (config.api_base_url) setApiBase(config.api_base_url);
    if (typeof window !== "undefined") window.APP_CONFIG = config;

    applyFooterVersion(config);

    quickEditModal = createQuickEditModal({
      entityService: service,
      groupService,
      toast: showToast,
      onSaved: () => reload(),
    });

    bind();
    await loadGroups();
    await reload();
  }

  return { start, reload, setApiBase };
}
