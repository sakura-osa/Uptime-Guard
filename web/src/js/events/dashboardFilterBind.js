/**
 * dashboardFilterBind.js
 * Toolbar: search + result count; status filters live on stats cards.
 */

/**
 * @param {object} opts
 * @param {ReturnType<import('../state/store.js').createStore>} opts.store
 * @param {() => void} opts.onFilterChange
 * @param {ParentNode} [opts.root=document]
 */
import { t, N_ } from "../i18n.js";

/** Human label for the active status filter (result count). */
const STATUS_COUNT_LABEL = Object.freeze({
  all: null,
  running: N_("Running"),
  paused: N_("Paused"),
  muted: N_("Muted"),
  notify_on: N_("Notify on"),
  issues: N_("Attention"),
  abnormal: N_("Abnormal"),
  change_detected: N_("Change"),
  change_detection_target: N_("Change detection"),
  dnd_exempt: N_("DND exempt"),
});

export function bindDashboardFilter({ store, onFilterChange, root = document }) {
  const bar =
    (root.querySelector && root.querySelector("#dash-filter-bar")) ||
    (typeof document !== "undefined"
      ? document.getElementById("dash-filter-bar")
      : null);

  const searchInput =
    (bar && bar.querySelector("#dash-filter-q")) ||
    (typeof document !== "undefined"
      ? document.getElementById("dash-filter-q")
      : null);

  const countEl =
    (bar && bar.querySelector("#dash-filter-count")) ||
    (typeof document !== "undefined"
      ? document.getElementById("dash-filter-count")
      : null);

  const statusBtns = () => {
    const scope = bar || (typeof document !== "undefined" ? document : null);
    if (!scope) return [];
    return Array.from(scope.querySelectorAll("[data-dash-filter-status]"));
  };

  function syncButtons() {
    const { status } = store.getDashboardFilter();
    for (const btn of statusBtns()) {
      const v = btn.getAttribute("data-dash-filter-status");
      const active = v === status;
      btn.classList.toggle("btn-active", active);
      btn.classList.toggle("btn-primary", active);
      btn.classList.toggle("btn-ghost", !active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function applyStatus(status) {
    const next = status || "all";
    console.debug("[dash-filter] status →", next);
    store.setDashboardFilter({ status: next });
    syncButtons();
    try {
      onFilterChange?.();
    } catch (err) {
      console.error("[dash-filter] onFilterChange failed", err);
    }
  }

  /** @type {Array<[Element, string, EventListener]>} */
  const bound = [];

  for (const btn of statusBtns()) {
    const handler = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const status = btn.getAttribute("data-dash-filter-status") || "all";
      applyStatus(status);
    };
    btn.addEventListener("click", handler);
    bound.push([btn, "click", handler]);
  }

  let searchTimer = null;
  function onSearchInput(e) {
    const q = e.target.value ?? "";
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      console.debug("[dash-filter] q →", q);
      store.setDashboardFilter({ q });
      try {
        onFilterChange?.();
      } catch (err) {
        console.error("[dash-filter] onFilterChange failed", err);
      }
    }, 180);
  }

  if (searchInput) {
    searchInput.value = store.getDashboardFilter().q || "";
    searchInput.addEventListener("input", onSearchInput);
    bound.push([searchInput, "input", onSearchInput]);
    syncSearchPlaceholder();
  } else {
    console.warn("[dash-filter] #dash-filter-q not found");
  }

  const searchInSel =
    (bar && bar.querySelector("#dash-filter-search-in")) ||
    (typeof document !== "undefined"
      ? document.getElementById("dash-filter-search-in")
      : null);

  function syncSearchPlaceholder() {
    if (!searchInput) return;
    const mode = store.getDashboardFilter().searchIn || "all";
    searchInput.placeholder =
      mode === "tag"
        ? t("Tag on group or entity (comma-separated)…")
        : t("Search name / url / tags…");
  }

  if (searchInSel) {
    searchInSel.value = store.getDashboardFilter().searchIn || "all";
    const onSearchIn = () => {
      const searchIn = searchInSel.value === "tag" ? "tag" : "all";
      console.debug("[dash-filter] searchIn →", searchIn);
      store.setDashboardFilter({ searchIn });
      syncSearchPlaceholder();
      try {
        onFilterChange?.();
      } catch (err) {
        console.error("[dash-filter] onFilterChange failed", err);
      }
    };
    searchInSel.addEventListener("change", onSearchIn);
    bound.push([searchInSel, "change", onSearchIn]);
  }

  let lastCount = { matched: null, total: null };
  function updateCount(matched, total) {
    if (!countEl) return;
    lastCount = { matched, total };
    const status = store.getDashboardFilter().status || "all";
    const statusLabel = STATUS_COUNT_LABEL[status];
    if (matched === total && !statusLabel) {
      countEl.textContent = t("{{n}} targets", { n: total });
    } else if (statusLabel) {
      countEl.textContent = t("{{matched}} / {{total}} {{label}}", {
        matched,
        total,
        label: t(statusLabel),
      });
    } else {
      countEl.textContent = t("{{matched}} / {{total}} targets", {
        matched,
        total,
      });
    }
  }
  if (typeof window !== "undefined") {
    window.addEventListener("ug:languagechange", () => {
      syncSearchPlaceholder?.();
      if (lastCount.total != null) updateCount(lastCount.matched, lastCount.total);
    });
  }

  // Stats cards (re-rendered often) — delegate on stable container
  const statsHost =
    (typeof document !== "undefined" && document.getElementById("dash-stats")) ||
    null;
  if (statsHost) {
    const onStatsClick = (e) => {
      // Info-only controls (scheduler tooltips) sit inside filterable cards.
      if (e.target.closest("[data-dash-ignore]")) return;
      const btn = e.target.closest("[data-dash-filter-status]");
      if (!btn || !statsHost.contains(btn)) return;
      e.preventDefault();
      e.stopPropagation();
      let status = btn.getAttribute("data-dash-filter-status") || "all";
      // Toggle: same status again → all
      const cur = store.getDashboardFilter().status || "all";
      if (status !== "all" && status === cur) status = "all";
      applyStatus(status);
    };
    statsHost.addEventListener("click", onStatsClick);
    bound.push([statsHost, "click", onStatsClick]);
  }

  syncButtons();
  console.debug("[dash-filter] bound", statusBtns().length, "status buttons");

  const tagChipEl =
    (bar && bar.querySelector("#dash-filter-tag-active")) ||
    (typeof document !== "undefined"
      ? document.getElementById("dash-filter-tag-active")
      : null);

  const tagChipLabelEl =
    (tagChipEl && tagChipEl.querySelector("#dash-filter-tag-active-label")) ||
    null;

  function syncTagChip() {
    if (!tagChipEl) return;
    const tag = store.getDashboardFilter().tag || "";
    tagChipEl.classList.toggle("hidden", !tag);
    if (tagChipLabelEl) tagChipLabelEl.textContent = tag;
  }

  if (tagChipEl) {
    const onClearTag = (e) => {
      e.preventDefault();
      e.stopPropagation();
      store.setDashboardFilter({ tag: "" });
      syncTagChip();
      try {
        onFilterChange?.();
      } catch (err) {
        console.error("[dash-filter] onFilterChange failed", err);
      }
    };
    tagChipEl.addEventListener("click", onClearTag);
    bound.push([tagChipEl, "click", onClearTag]);
  }
  syncTagChip();

  // Tag chips (GroupHeader / AggregateRow) — delegated on `root`
  function onTagChipClick(e) {
    const btn = e.target.closest('[data-action="filter-by-tag"]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const tag = btn.getAttribute("data-tag") || "";
    const current = store.getDashboardFilter().tag || "";
    const next = tag && tag.toLowerCase() === current.toLowerCase() ? "" : tag;
    console.debug("[dash-filter] tag →", next);
    store.setDashboardFilter({ tag: next });
    syncTagChip();
    try {
      onFilterChange?.();
    } catch (err) {
      console.error("[dash-filter] onFilterChange failed", err);
    }
  }
  root.addEventListener("click", onTagChipClick);
  bound.push([root, "click", onTagChipClick]);

  // Keyboard: `/` or Cmd/Ctrl+K focuses the search input
  function onKeyFocusSearch(e) {
    if (!searchInput) return;
    const tag = (e.target && e.target.tagName) || "";
    const editable =
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      (e.target && e.target.isContentEditable);
    if (editable) return;
    const isSlash = e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey;
    const isCmdK =
      (e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey) && !e.altKey;
    if (!isSlash && !isCmdK) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select?.();
  }
  if (typeof document !== "undefined") {
    document.addEventListener("keydown", onKeyFocusSearch);
    bound.push([document, "keydown", onKeyFocusSearch]);
  }

  return {
    updateCount,
    syncButtons,
    syncTagChip,
    unbind() {
      for (const [el, type, handler] of bound) {
        el.removeEventListener(type, handler);
      }
      clearTimeout(searchTimer);
    },
  };
}
