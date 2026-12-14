/**
 * reportsPageShell.js
 *
 * Reports module — page shell (menu entry point / "Open full report"
 * escape hatch target). Bootstraps its own API client the same way
 * admin/entitiesApp.js does (independent of index.html's already-live
 * one, since this is a separate page load).
 *
 * Layout: a tree of all targets on the left (reportsTree.js, backed by
 * reportsTreeData.js — reusing entityService/groupService.list(), the
 * SAME listing calls admin/entitiesApp.js and admin/groupsApp.js already
 * use, not a new endpoint), and the report for whichever target is
 * selected on the right (reportsView.js — same component the dashboard
 * modal uses, see reportsModalShell.js).
 *
 * This file (and reportsModalShell.js) is the "disposable" half of the
 * split described in reportsView.js's doc comment — a future UI-template
 * swap rewrites these, not reportsView.js/reportsData.js/
 * reportsCharts.js/reportsTree.js/reportsTreeData.js.
 *
 * URL params (all optional, and kept in sync via history.replaceState as
 * the user browses the tree, so refresh/share/back-button all work):
 *   entity_ids=42          — focused target; also the escape-hatch
 *                            deep-link target (see reportsModalShell.js's
 *                            buildFullReportUrl) — the tree auto-expands
 *                            to and scrolls to this target on load.
 *   tree_mode=group|tag|flat
 *   metric=availability|latency|changes
 *                          — when absent: latency (changes for
 *                            CHANGE_DETECTION targets), falling back to
 *                            availability once if there is no latency data
 *   range=1h|6h|24h|7d|30d|90d|1y|custom
 *                          — how far back; default 24h, omitted when default
 *   start=<ISO>&end=<ISO>  — the window when range=custom
 *   granularity=minute|hour|day|month|year
 *                          — bucket size; omitted (= auto) unless chosen
 *   Changing the metric, range or granularity updates the URL too.
 */

import { createApiClient } from "../api/client.js";
import { t } from "../i18n.js";
import { escapeHTML } from "../utils/html.js";
import { mountIcons } from "../utils/toolbarIcons.js";
import { syncPinButton } from "../utils/pinButton.js";
import { createEndpoints } from "../api/endpoints.js";
import { createEntityService } from "../services/entityService.js";
import { createGroupService } from "../services/groupService.js";
import { createReportsData } from "./reportsData.js";
import { resolveInitialMetric } from "./reportsDefaults.js";
import { parseRangeState, serializeRangeState } from "./reportsRange.js";
import { createReportsView } from "./reportsView.js";
import { createReportsTreeData } from "./reportsTreeData.js";
import { createReportsTree } from "./reportsTree.js";
import { DEFAULT_API_BASE } from "../config/constants.js";
import { getAppConfig, setAppConfig, loadRuntimeConfigFromApi } from "../config/appConfig.js";
import { createPersistence } from "../state/persistence.js";
import { store } from "../state/store.js";   // <-- 新增
import { iconHideDrawer, iconShowDrawer } from "../utils/icons.js";
import { bindTheme } from "../events/theme.js";
import { applyFooterVersion } from "../utils/footer.js";

function el(id) {
  return document.getElementById(id);
}

function parseParams() {
  const params = new URLSearchParams(window.location.search);
  const idsRaw = params.get("entity_ids");
  const entityIds = idsRaw
    ? idsRaw
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n))
    : [];
  return {
    entityId: entityIds[0] ?? null,
    treeMode: params.get("tree_mode") || undefined,
    metric: params.get("metric") || undefined,
    // range (default 24 h or custom start/end) and granularity ("auto" or a
    // bucket size); malformed values count as absent
    range: parseRangeState(params),
  };
}

/**
 * Keep the URL in sync with the current selection, without pushing a new
 * history entry per click (that would make the back button step through
 * every target the user glanced at, rather than leaving the Reports page).
 */
function syncUrl({ entityId, treeMode, metric, rangeState }) {
  const params = new URLSearchParams();
  if (entityId != null) params.set("entity_ids", String(entityId));
  if (treeMode) params.set("tree_mode", treeMode);
  if (metric) params.set("metric", metric);
  // The default range and automatic granularity are omitted.
  for (const [k, v] of Object.entries(serializeRangeState(rangeState || {}))) params.set(k, v);
  const qs = params.toString();
  const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  window.history.replaceState(null, "", url);
}

export async function startReportsPage({ configPromise } = {}) {
  const config = (await configPromise?.catch(() => ({}))) || {};
  setAppConfig(config);
  const apiBase = config.api_base_url || DEFAULT_API_BASE;

  const client = createApiClient({ baseUrl: apiBase });

  // Use the same DB-backed public UI config as dashboard/admin so the
  // concrete light/dark theme pair is identical across the whole app.
  await loadRuntimeConfigFromApi((path) => client.get(path));
  const runtimeConfig = getAppConfig();

  const endpoints = createEndpoints(client);
  const entityService = createEntityService({ endpoints });
  const groupService = createGroupService({ endpoints });
  const reportsData = createReportsData({ endpoints });
  const treeData = createReportsTreeData({ entityService, groupService });
  const persistence = createPersistence();
  bindTheme({ store: persistence, config: runtimeConfig });

  const treeMount = el("reports-tree-mount");
  const panelMount = el("reports-panel-mount");
  const placeholderEl = el("reports-page-panel-placeholder");
  const drawerEl = el("reports-drawer");
  const targetbarEl = el("reports-targetbar");
  const drawerToggleEl = el("reports-drawer-toggle");
  const drawerToggleIconEl = el("reports-drawer-toggle-icon");
  const drawerPinEl = el("reports-drawer-pin");
  const resizeEl = el("reports-targetbar-resize");

  mountIcons(); // [data-ug-icon] placeholders (the pin) get their SVG from icons.js, like on the dashboard
  applyFooterVersion(config);

  // const DRAWER_PIN_KEY = "UG_Reports_Targets_Pinned";
  // const DRAWER_WIDTH_KEY = "UG_Reports_Targets_Width";
  // const DEFAULT_WIDTH = 288;
  const MIN_WIDTH = 224;
  const MAX_WIDTH = 520;

  // let drawerPinned = localStorage.getItem(DRAWER_PIN_KEY) !== "0";
  // let drawerOpen = true;
  // let drawerWidth = Number(localStorage.getItem(DRAWER_WIDTH_KEY));

  // if (!Number.isFinite(drawerWidth)) drawerWidth = DEFAULT_WIDTH;
  // drawerWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, drawerWidth));

  let drawerPinned = store.getDrawerPinned();
  let drawerOpen = true;
  let drawerWidth = store.getDrawerWidth();

  drawerWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, drawerWidth));


  function applyDrawerState() {
    if (!drawerEl) return;
    drawerEl.classList.toggle("is-pinned", drawerPinned);
    drawerEl.classList.toggle("targets-hidden", !drawerOpen);
    drawerEl.style.setProperty("--reports-targetbar-width", `${drawerWidth}px`);

    if (drawerToggleEl) {
      drawerToggleEl.title = drawerOpen ? t("Hide Targets") : t("Show Targets");
      drawerToggleEl.setAttribute("aria-label", drawerOpen ? t("Hide Targets") : t("Show Targets"));
    }
    if (drawerToggleIconEl) {
      drawerToggleIconEl.innerHTML = drawerOpen ? iconHideDrawer() : iconShowDrawer();
    }
    syncPinButton(drawerPinEl, drawerPinned, { pinLabel: t("Pin Targets"), unpinLabel: t("Unpin Targets") });
  }

  drawerToggleEl?.addEventListener("click", () => {
    drawerOpen = !drawerOpen;
    applyDrawerState();
  });

  drawerPinEl?.addEventListener("click", () => {
    drawerPinned = !drawerPinned;
    store.setDrawerPinned(drawerPinned);

    // Unpinning means auto-hide: hide the targetbar immediately. Pinning
    // changes only the persistence mode and does not force it open.
    if (!drawerPinned) drawerOpen = false;
    applyDrawerState();
  });

  let resizeStartX = 0;
  let resizeStartWidth = drawerWidth;
  let resizing = false;

  resizeEl?.addEventListener("pointerdown", (event) => {
    if (!drawerOpen) return;
    resizing = true;
    resizeStartX = event.clientX;
    resizeStartWidth = drawerWidth;
    resizeEl.setPointerCapture?.(event.pointerId);
    resizeEl.classList.add("is-dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });

  resizeEl?.addEventListener("pointermove", (event) => {
    if (!resizing) return;
    drawerWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, resizeStartWidth + event.clientX - resizeStartX));
    applyDrawerState();
  });

  function stopResize() {
    if (!resizing) return;
    resizing = false;
    resizeEl?.classList.remove("is-dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    store.setDrawerWidth(Math.round(drawerWidth));
  }

  resizeEl?.addEventListener("pointerup", stopResize);
  resizeEl?.addEventListener("pointercancel", stopResize);

  applyDrawerState();

  try {
    await treeData.load();
  } catch (err) {
    treeMount.innerHTML = `<div class="text-body text-error p-2">${escapeHTML(t("Failed to load targets: {{error}}", { error: err.message || String(err) }))}</div>`;
    return;
  }

  const initial = parseParams();
  const runtime = getAppConfig();
  const targetbarTabMode = runtime.report_targetbar_tab === "default" ? "default" : "last";
  const savedTargetbarTab = persistence.loadReportsTargetbarTab?.();
  const resolvedTreeMode = targetbarTabMode === "last" && savedTargetbarTab
    ? savedTargetbarTab
    : "group";

  let view = null;

  function selectInPanel(entityId, entity) {
    placeholderEl?.classList.add("hidden");
    panelMount?.classList.remove("hidden");

    const titleEl = el("reports-page-title");
    if (titleEl) titleEl.textContent = t("Analytics · {{name}}", { name: entity?.name || t("Target #{{id}}", { id: entityId }) });

    if (view) {
      view.setEntity(
        entityId,
        entity?.name || "",
        entity?.check_type || "",
        entity?.interval ?? runtime?.interval,
        {
          url: entity?.url || "",
          tags: entity?.tags || "",
          contextLabels: treeData.bucketLabelsForEntity(tree.getMode(), entityId),
        },
      );
    } else {
      view = createReportsView({
        mountEl: panelMount,
        reportsData,
        entityId,
        entityName: entity?.name || "",
        entityCheckType: entity?.check_type || "",
        entityInterval: entity?.interval ?? runtime?.interval,
        entityUrl: entity?.url || "",
        entityTags: entity?.tags || "",
        contextLabels: treeData.bucketLabelsForEntity(tree.getMode(), entityId),
        entityOrder: treeData.getEntityOrder(tree.getMode()),
        onEntityChange: (nextId) => {
          const nextEntity = treeData.getEntity(nextId);
          if (nextEntity) {
            const titleEl = el("reports-page-title");
            if (titleEl) titleEl.textContent = t("Analytics · {{name}}", { name: nextEntity.name || t("Target #{{id}}", { id: nextId }) });
            syncUrl({
              entityId: nextId,
              treeMode: tree.getMode(),
              metric: view?.getState().metric,
              rangeState: view?.getState(),
            });
            tree.selectEntity(nextId, { silent: true });
            return {
              name: nextEntity.name || nextEntity.url || "",
              checkType: nextEntity.check_type || "",
              interval: nextEntity.interval,
              url: nextEntity.url || "",
              tags: nextEntity.tags || "",
              contextLabels: treeData.bucketLabelsForEntity(tree.getMode(), nextId),
            };
          }
          return { name: "", checkType: "" };
        },
        // The URL parsed at page load seeds the FIRST view only. (It used to
        // be parsed but never handed over, so ?metric= and ?granularity=
        // were written to the URL and then ignored on load.) An explicit
        // valid metric wins; otherwise Latency (Changes for CHANGE_DETECTION
        // targets) with a one-time fall back to Availability when there is
        // no latency data.
        initial: (() => {
          const resolved = resolveInitialMetric({
            urlMetric: initial.metric,
            checkType: entity?.check_type,
          });
          return {
            metric: resolved.metric,
            autoMetric: resolved.auto,
            granularity: initial.range.granularityMode,
            rangeKey: initial.range.rangeKey,
            customStart: initial.range.customStart,
            customEnd: initial.range.customEnd,
          };
        })(),
        // Range, granularity and metric changes are mirrored into the URL.
        onStateChange: (state) => syncUrl({
          entityId: state.entityId,
          treeMode: tree.getMode(),
          metric: state.metric,
          rangeState: state,
        }),
      });
    }
  }

  const tree = createReportsTree({
    mountEl: treeMount,
    treeData,
    initialMode: resolvedTreeMode,
    onModeChange: (mode) => {
      if (targetbarTabMode === "last") {
        persistence.saveReportsTargetbarTab(mode);
      }
      // Header prev/next follows the tree's own displayed order, so a
      // mode switch reorders it too, without disturbing the focused entity.
      // The header's context line describes the same grouping, so it is
      // recomputed for the NEW mode in the same call.
      const focusedId = view?.getState().entityId;
      view?.setEntityOrder(treeData.getEntityOrder(mode), {
        contextLabels: focusedId != null
          ? treeData.bucketLabelsForEntity(mode, focusedId)
          : [],
      });
      syncUrl({
        entityId: view?.getState().entityId,
        treeMode: mode,
        metric: view?.getState().metric,
        rangeState: view?.getState(),
      });
    },
    onSelect: (entityId, entity) => {
      selectInPanel(entityId, entity);
      if (!drawerPinned) {
        drawerOpen = false;
        applyDrawerState();
      }
      syncUrl({
        entityId,
        treeMode: tree.getMode(),
        metric: view?.getState().metric,
        rangeState: view?.getState(),
      });
    },
  });

  if (initial.entityId != null && treeData.getEntity(initial.entityId)) {
    tree.selectEntity(initial.entityId, { scroll: true });
  } else {
    const firstEntity = tree.getFirstEntity();
    if (firstEntity) tree.selectEntity(firstEntity.id, { scroll: true });
  }

  window.addEventListener("ug:languagechange", () => {
    try { applyDrawerState(); } catch (_) {}
    try { view?.refreshI18n?.(); } catch (_) {}
    window.dispatchEvent(new CustomEvent("ug:reports-i18n-refresh"));
  });
}
