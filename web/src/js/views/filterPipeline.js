/**
 * filterPipeline.js
 *
 * Wraps the:
 *
 *   filter cached data
 *     -> paint #app
 *     -> render status bars
 *
 * pipeline.
 *
 * Latency data remains completely independent.
 *
 * Status timeline:
 *
 *   grouped[].blocks
 *     -> StatusBar
 *
 * Density preview:
 *
 *   real .status-container widths
 *     -> width policy
 *     -> store.setPreviewWidth() (persisted, cross-page handoff)
 *     -> StatusBarDensityControl.setPreviewWidth() (same-page, optional)
 *
 * IMPORTANT:
 *
 * index.html (this pipeline) and admin.html (StatusBarDensityControl)
 * are separate page loads with no shared in-memory state. This
 * pipeline never holds a live reference to the density control —
 * it persists the measured width via store.setPreviewWidth()
 * (backed by localStorage through state/persistence.js), which
 * admin.html reads back on its own. getStatusBarDensityControl is
 * an optional secondary path for a hypothetical future same-page
 * setup; today neither page passes it.
 *
 * The density preview does NOT measure itself here.
 * StatusBarDensityControl owns its own fallback measurement,
 * but once setPreviewWidth() is called (from either the local
 * getter or a value read back from store), that value becomes
 * the single source of truth for that page's preview.
 */

import {
  renderMainView,
  setSingleLayout,
} from "./render.js";

import {
  renderAggregateGroupItems,
} from "./AggregateView.js";

import {
  bindLazySparklines,
} from "../utils/lazySparkline.js";

import {
  bindVirtualAggregateLists,
  pruneVirtualAggregateSpecs,
} from "../utils/virtualAggregateList.js";
import { morphInto } from "../utils/domMorph.js";
import { resyncHoverState } from "../utils/hoverState.js";


import {
  createStatusBar,
} from "../components/StatusBar.js";

import {
  getAppConfig,
} from "../config/appConfig.js";


import {
  getMaxBlocksFromWidth,
  getStatusBarDensityConfig,
} from "../utils/blocks.js";


/*
 * Aliased on import: this module's own names for these two are
 * STATUS_BAR_PREVIEW_WIDTH_POLICY (the enum object) and
 * STATUS_BAR_PREVIEW_WIDTH_POLICY (the currently-configured value),
 * but constants.js names them STATUS_BAR_PREVIEW_WIDTH_POLICY (the
 * enum object) and DEFAULT_STATUS_BAR_PREVIEW_WIDTH_POLICY (the
 * default value) respectively. Aliasing here avoids touching every
 * usage below, which already expects the local names.
 */
import {
  STATUS_BAR_PREVIEW_WIDTH_POLICY as STATUS_BAR_PREVIEW_WIDTH_POLICIES,
  DEFAULT_STATUS_BAR_PREVIEW_WIDTH_POLICY as STATUS_BAR_PREVIEW_WIDTH_POLICY,
} from "../config/constants.js";


import {
  filterGrouped,
  isFilterActive,
  countAttentionEntities,
} from "../utils/dashboardFilter.js";


import {
  computeDashboardStats,
} from "../utils/dashboardStats.js";


import {
  updateDashboardStatsEl,
} from "../components/DashboardStats.js";


import { t } from "../i18n.js";
/*
 * ------------------------------------------------------------
 * Preview width policy
 * ------------------------------------------------------------
 */


/**
 * Resolve the configured preview-width policy.
 *
 * Only the three supported policies are accepted.
 * Invalid configuration falls back to median.
 */
function getPreviewWidthPolicy() {
  const configured =
    STATUS_BAR_PREVIEW_WIDTH_POLICY;


  if (
    configured ===
    STATUS_BAR_PREVIEW_WIDTH_POLICIES.MIN
  ) {
    return STATUS_BAR_PREVIEW_WIDTH_POLICIES.MIN;
  }


  if (
    configured ===
    STATUS_BAR_PREVIEW_WIDTH_POLICIES.AVERAGE
  ) {
    return STATUS_BAR_PREVIEW_WIDTH_POLICIES.AVERAGE;
  }


  return STATUS_BAR_PREVIEW_WIDTH_POLICIES.MEDIAN;
}


/**
 * Calculate the representative width from all measured widths.
 *
 * Only finite positive widths are accepted.
 */
function selectPreviewWidth(
  widths,
) {
  const validWidths =
    widths
      .map(
        (width) =>
          Number(width),
      )
      .filter(
        (width) =>
          Number.isFinite(
            width,
          ) &&
          width > 0,
      );


  if (
    validWidths.length === 0
  ) {
    return null;
  }


  const policy =
    getPreviewWidthPolicy();


  /*
   * ----------------------------------------------------------
   * MIN
   * ----------------------------------------------------------
   */
  if (
    policy ===
    STATUS_BAR_PREVIEW_WIDTH_POLICIES.MIN
  ) {
    return Math.min(
      ...validWidths,
    );
  }


  /*
   * ----------------------------------------------------------
   * AVERAGE
   * ----------------------------------------------------------
   */
  if (
    policy ===
    STATUS_BAR_PREVIEW_WIDTH_POLICIES.AVERAGE
  ) {
    const sum =
      validWidths.reduce(
        (total, width) =>
          total + width,
        0,
      );


    return (
      sum /
      validWidths.length
    );
  }


  /*
   * ----------------------------------------------------------
   * MEDIAN
   * ----------------------------------------------------------
   *
   * Sort a copy so the original width list remains untouched.
   */
  const sorted =
    [...validWidths].sort(
      (a, b) =>
        a - b,
    );


  const middle =
    Math.floor(
      sorted.length / 2,
    );


  if (
    sorted.length % 2 ===
    1
  ) {
    return sorted[middle];
  }


  return (
    sorted[middle - 1] +
    sorted[middle]
  ) / 2;
}


/*
 * ------------------------------------------------------------
 * Pipeline
 * ------------------------------------------------------------
 */


/**
 * @param {object} deps
 *
 * @param {object} deps.store
 *
 * @param {() => HTMLElement|null} deps.getAppEl
 *
 * @param {() => Array} deps.getGrouped
 *
 * @param {() => object|Map<string, Array>} [deps.getLatencyRows]
 *
 * @param {() => (object|undefined)} [deps.getUnbindEvents]
 *
 * @param {() => object|null} [deps.getStatusBarDensityControl]
 *
 * Optional. Returns a live StatusBarDensityControl instance IF this
 * page happens to hold one. Not used today (dashboard and settings
 * are separate pages), kept for a hypothetical future same-page
 * setup. The returned object, if provided, must expose
 * setPreviewWidth(px).
 */
function isSelfManaged(oldEl) {
  const cl = oldEl.classList;
  return !!cl && (cl.contains("ug-virtual-list") || cl.contains("status-container"));
}
const statusBarSignatures = new WeakMap();

export function createFilterPipeline({
  store,
  getAppEl,
  getGrouped,
  getLatencyRows,
  getUnbindEvents,
  getStatusBarDensityControl,
}) {


  /*
   * ----------------------------------------------------------
   * Status-bar density preview observer
   * ----------------------------------------------------------
   */

  let statusContainerResizeObserver =
    null;


  let previewWidthUpdateScheduled =
    false;


  /**
   * Measure all real status containers and:
   *
   *   1. always persist the selected width via store.setPreviewWidth()
   *      (backed by localStorage), so admin.html can read it back
   *      even though it's a different page load with no shared
   *      in-memory state with this one;
   *
   *   2. additionally push it directly to a live
   *      StatusBarDensityControl instance IF this page happens to
   *      hold one (see getStatusBarDensityControl's doc comment
   *      above).
   */
  function updateDensityPreviewWidth() {
    if (
      typeof document ===
      "undefined"
    ) {
      return;
    }


    const containers =
      document.querySelectorAll(
        ".status-container",
      );


    if (
      !containers.length
    ) {
      return;
    }


    const widths = [];


    containers.forEach(
      (container) => {
        /*
         * clientWidth is intentionally used here because
         * this is the same width source used by the actual
         * status-bar rendering path.
         */
        const width =
          Number(
            container.clientWidth,
          );


        if (
          Number.isFinite(width) &&
          width > 0
        ) {
          widths.push(
            width,
          );
        }
      },
    );


    const selectedWidth =
      selectPreviewWidth(
        widths,
      );


    if (
      selectedWidth == null
    ) {
      return;
    }


    if (
      store &&
      typeof store.setPreviewWidth ===
      "function"
    ) {
      store.setPreviewWidth(
        selectedWidth,
      );
    }


    const densityControl =
      typeof getStatusBarDensityControl ===
        "function"
        ? getStatusBarDensityControl()
        : null;


    if (
      densityControl &&
      typeof densityControl.setPreviewWidth ===
      "function"
    ) {
      densityControl.setPreviewWidth(
        selectedWidth,
      );
    }
  }


  /**
   * Schedule one preview-width update in the next animation frame.
   *
   * Multiple ResizeObserver callbacks can happen in the same
   * layout cycle. Coalescing them avoids repeatedly measuring
   * and updating the preview.
   */
  function scheduleDensityPreviewWidthUpdate() {
    if (
      previewWidthUpdateScheduled
    ) {
      return;
    }


    previewWidthUpdateScheduled =
      true;


    const run =
      () => {
        previewWidthUpdateScheduled =
          false;

        updateDensityPreviewWidth();
      };


    if (
      typeof requestAnimationFrame ===
      "function"
    ) {
      requestAnimationFrame(
        run,
      );
    } else {
      setTimeout(
        run,
        0,
      );
    }
  }


  /**
   * Observe all current real status containers.
   *
   * The observer itself is kept alive when the status containers
   * are replaced by applyFilterAndRender(), so newly-created
   * containers are attached after every render.
   */
  function observeStatusContainers() {
    if (
      typeof document ===
      "undefined"
    ) {
      return;
    }


    if (
      typeof ResizeObserver ===
      "undefined"
    ) {
      /*
       * ResizeObserver is not available.
       *
       * The normal render path still works; preview falls back
       * to StatusBarDensityControl's own measurement.
       */
      return;
    }


    if (
      !statusContainerResizeObserver
    ) {
      statusContainerResizeObserver =
        new ResizeObserver(
          () => {
            scheduleDensityPreviewWidthUpdate();
          },
        );
    }


    const containers =
      document.querySelectorAll(
        ".status-container",
      );


    containers.forEach(
      (container) => {
        /*
         * Avoid observing the same element repeatedly.
         */
        if (
          container.dataset
            .densityPreviewObserved ===
          "1"
        ) {
          return;
        }


        container.dataset
          .densityPreviewObserved =
          "1";


        statusContainerResizeObserver.observe(
          container,
        );
      },
    );


    /*
     * Measure immediately as well.
     *
     * This handles the case where the containers have already
     * been laid out before the ResizeObserver callback runs.
     */
    scheduleDensityPreviewWidthUpdate();
  }


  /**
   * Stop observing status containers.
   */
  function disconnectStatusContainerObserver() {
    if (
      statusContainerResizeObserver
    ) {
      statusContainerResizeObserver.disconnect();
      statusContainerResizeObserver =
        null;
    }


    previewWidthUpdateScheduled =
      false;


    if (
      typeof document !==
      "undefined"
    ) {
      document
        .querySelectorAll(
          ".status-container[data-density-preview-observed='1']",
        )
        .forEach(
          (container) => {
            delete container.dataset
              .densityPreviewObserved;
          },
        );
    }
  }


  /*
   * ----------------------------------------------------------
   * Real status-bar rendering
   * ----------------------------------------------------------
   */


  /**
   * Refresh all real status bars.
   *
   * IMPORTANT:
   *
   * Each status bar uses its OWN container width.
   *
   * The preview width policy is never used here.
   *
   * .status-container's clientWidth is correct as-is: it is the
   * sole width-determining child of .dash-status-slot (a
   * stretch-aligned flex-col parent with no other siblings
   * competing for width — name/icon/controls are separate CSS Grid
   * columns entirely outside .dash-status-slot, per AggregateRow.js),
   * so the two report the same width.
   */
  /**
   * @param {ParentNode} [scope] - limit to containers under this root (virtual window / group body).
   *   Full-document refresh when omitted. Scoped calls avoid O(n²) cost during Expand All.
   */
  function refreshStatusBars(scope) {
    if (
      typeof document ===
      "undefined"
    ) {
      return;
    }


    const root =
      scope && scope.querySelectorAll
        ? scope
        : document;


    const containers =
      root.querySelectorAll(
        ".status-container",
      );


    const density =
      getStatusBarDensityConfig();


    /*
     * --------------------------------------------------------
     * First read all widths.
     * --------------------------------------------------------
     *
     * This keeps layout reads together before the DOM writes.
     */
    const renderQueue =
      [];


    containers.forEach(
      (container) => {
        const id =
          container.dataset.statusId;


        const data =
          store.getStatusBar(id);


        if (!data) {
          return;
        }


        /*
         * The REAL status bar uses its own width.
         */
        const width =
          Number(
            container.clientWidth,
          );


        // Not displayed (the other of desktop row / phone card, or a collapsed group): nothing to draw.
        // It is painted when it becomes visible: the debounced resize refresh and group expansion both
        // call refreshStatusBars().
        if (width === 0) {
          return;
        }

        const maxBlocks =
          getMaxBlocksFromWidth(
            width,
            density.maxBlocks,
            density.footprintPx,
            density.minBlocks,
          );


        const mergeSame =
          getAppConfig()?.status_bar_merge_same_status === true;
        const signature = `${maxBlocks}|${data.compact ? 1 : 0}|${mergeSame ? 1 : 0}|${JSON.stringify(data.blocks)}`;
        if (container.firstChild && statusBarSignatures.get(container) === signature) {
          return;
        }
        renderQueue.push({
          container,
          data,
          maxBlocks,
          signature,
        });
      },
    );


    /*
     * --------------------------------------------------------
     * Then perform DOM writes.
     * --------------------------------------------------------
     */
    renderQueue.forEach(
      ({
        container,
        data,
        maxBlocks,
        signature,
      }) => {
        statusBarSignatures.set(container, signature);
        container.innerHTML =
          createStatusBar(
            data.blocks,
            {
              compact:
                data.compact,

              maxBlocks,

              // Look-and-feel only: discrete chips vs merged same-status runs
              mergeBlocks:
                getAppConfig()?.status_bar_merge_same_status === true,
            },
          );
      },
    );


    /*
     * The status-bar DOM has just been rendered.
     *
     * Newly-created containers are now available to the
     * ResizeObserver.
     */
    observeStatusContainers();
  }


  /*
   * ----------------------------------------------------------
   * Dashboard statistics
   * ----------------------------------------------------------
   */


  function updateStatsStrip(
    lastGrouped,
    filter,
  ) {
    const run = () => {
      try {
        const svr =
          store.getSvrConfig() ||
          {};


        const stats =
          computeDashboardStats(
            lastGrouped,
            svr,
            store.getNotifySummary(),
          );


        const statsEl =
          typeof document !==
            "undefined"
            ? document.getElementById(
              "dash-stats",
            )
            : null;


        updateDashboardStatsEl(
          statsEl,
          stats,
          {
            activeStatus:
              filter.status ||
              "all",
          },
        );
      } catch (err) {
        console.warn(
          "[dash-stats] update failed",
          err,
        );
      }
    };


    if (
      typeof requestIdleCallback ===
      "function"
    ) {
      requestIdleCallback(
        run,
        {
          timeout: 500,
        },
      );
    } else {
      setTimeout(
        run,
        0,
      );
    }
  }


  /*
   * ----------------------------------------------------------
   * Filter count
   * ----------------------------------------------------------
   */


  function updateFilterCount(matchedEntities, totalEntities) {
    const unbindEvents = getUnbindEvents?.();
    if (unbindEvents && typeof unbindEvents.updateCount === "function") {
      unbindEvents.updateCount(matchedEntities, totalEntities);
      return;
    }


    const countEl =
      typeof document !==
        "undefined"
        ? document.querySelector(
          "#dash-filter-count",
        )
        : null;


    if (countEl) {
      countEl.textContent =
        matchedEntities ===
          totalEntities
          ? t("{{n}} targets", { n: totalEntities })
          : t("{{matched}} / {{total}} targets", { matched: matchedEntities, total: totalEntities });
    }
  }


  /*
   * ----------------------------------------------------------
   * Latency
   * ----------------------------------------------------------
   */


  function resolveLatencyRows() {
    if (
      typeof getLatencyRows !==
      "function"
    ) {
      return {};
    }


    const value =
      getLatencyRows();


    return value || {};
  }


  /*
   * ----------------------------------------------------------
   * Main render pipeline
   * ----------------------------------------------------------
   */


  function applyFilterAndRender(
    opts = {},
  ) {
    const lastGrouped =
      getGrouped();


    const appEl =
      opts.appEl ||
      getAppEl();


    const filter =
      store.getDashboardFilter();


    const svr =
      store.getSvrConfig() ||
      {};


    const timespanHours =
      Number.isFinite(
        Number(
          svr.timespan_hours,
        ),
      ) &&
        Number(
          svr.timespan_hours,
        ) > 0
        ? Number(
          svr.timespan_hours,
        )
        : 6;


    const inDnd =
      !!(
        svr.in_dnd ||
        svr.inDnd ||
        svr.do_not_disturb
      );


    const {
      grouped,
      matchedEntities,
      totalEntities,
    } =
      filterGrouped(
        lastGrouped,
        {
          ...filter,
          inDnd,
          in_dnd: inDnd,
        },
      );
    const attentionCount =
      countAttentionEntities(
        lastGrouped,
      );

    updateStatsStrip(
      lastGrouped,
      filter,
    );


    if (
      isFilterActive(filter) &&
      grouped.length &&
      store.getGroupingMode() !== "flat"
    ) {
      for (
        const entry of grouped
      ) {
        const gid =
          entry.group?.id;


        if (
          gid != null
        ) {
          store.setGroupExpanded(
            gid,
            true,
          );
        }
      }
    }


    store.clearStatusBars();


    let html = "";
    let renderedNames = [];


    if (
      !grouped.length &&
      lastGrouped.length
    ) {
      html = `
        <div
          class="rounded-xl border border-base-content/10
                 bg-base-100/40 p-8 text-center
                 text-body text-muted"
        >
          ${t("No targets match the current filter/search.")}
        </div>
      `;
    } else {
      const latencyRows =
        resolveLatencyRows();


      const rendered =
        renderMainView(
          grouped,
          {
            mode:
              store.getMode(),

            groupingMode:
              store.getGroupingMode(),

            svrConfig:
              svr,

            timespanHours,

            isGroupExpanded:
              (id) =>
                store.isGroupExpanded(
                  id,
                ),

            registerStatusBar:
              (
                blocks,
                compact,
              ) =>
                store.registerStatusBar(
                  blocks,
                  compact,
                ),

            latencyRows,

            activeTag:
              filter.tag || "",

            cardOrder:
              store.getCardOrder(),
          },
        );


      html =
        rendered.html;


      renderedNames =
        rendered.renderedNames;
    }


    if (appEl) {
      const scrollTop =
        appEl.scrollTop;


      setSingleLayout(
        appEl,
      );


      if (opts.morph === true && appEl.firstElementChild) {
        morphInto(appEl, html, { isOpaque: isSelfManaged });
      } else {
        appEl.innerHTML =
          html;
      }


      // The rows were replaced under a stationary pointer / focus: restore the hover markers.
      try { resyncHoverState(); } catch (_) { /* non-fatal */ }

      // Only restore when there is something to restore: assigning scrollTop forces a synchronous
      // layout of the whole just-rendered tree, even when the value is 0.
      if (scrollTop) {
        appEl.scrollTop =
          scrollTop;
      }

      // P1: paint latency SVG only when a sparkline host enters the viewport
      try {
        bindLazySparklines(appEl, resolveLatencyRows());
      } catch (_) { /* non-fatal */ }

      // L2: aggregate row virtual windows (Flat + expanded Grouped bodies).
      // First paint is synchronous inside bind; each window refreshes bars scoped
      // to itself — do NOT double full-document refreshStatusBars here (flash + jank).
      try {
        pruneVirtualAggregateSpecs();
        bindVirtualAggregateLists(appEl, {
          resolveLatencyRows,
          refreshStatusBars,
        });
      } catch (_) { /* non-fatal */ }
    }


    // Flat: renderedNames IS the global visual order (after free drag) — persist it.
    // Grouped: only append missing keys. Replacing with group-traversal order
    // would destroy a prior flat free-order when the user switches back to Flat.
    if (store.getGroupingMode() === "flat") {
      store.setCardOrder(renderedNames);
    } else if (typeof store.ensureCardOrderKeys === "function") {
      store.ensureCardOrderKeys(renderedNames);
    } else {
      store.setCardOrder(renderedNames);
    }


    updateFilterCount(
      matchedEntities,
      totalEntities,
      attentionCount,
    );


    /*
     * Newly-created .status-container elements must first be
     * laid out before their widths can be measured.
     */
    if (
      typeof requestAnimationFrame ===
      "function"
    ) {
      requestAnimationFrame(
        () => {
          /*
           * Render real status bars using each container's own
           * width.
           */
          refreshStatusBars();

          /*
           * refreshStatusBars() observes the newly-created
           * containers and schedules the preview width update.
           */
          observeStatusContainers();
        },
      );
    } else {
      refreshStatusBars();
      observeStatusContainers();
    }


    const unbindEvents =
      getUnbindEvents?.();


    if (
      unbindEvents &&
      typeof unbindEvents.refreshToolbar ===
      "function"
    ) {
      unbindEvents.refreshToolbar();
    }


    return {
      matchedEntities,
      totalEntities,
      grouped,
    };
  }




  /*
   * ----------------------------------------------------------
   * Initialize observer
   * ----------------------------------------------------------
   *
   * The first render may not have happened yet. The observer
   * will attach to containers whenever applyFilterAndRender()
   * creates them.
   */
  observeStatusContainers();


  /*
   * ----------------------------------------------------------
   * Public API
   * ----------------------------------------------------------
   */

  /**
   * Fill a collapsed group's body on first expand (no full #app rebuild).
   * Used by groupExpand (single header click + Expand All batch).
   *
   * @param {string|number} groupId
   * @param {HTMLElement} wrapEl - [data-group-body-wrap]
   * @param {{ skipStatusRefresh?: boolean }} [opts]
   *   skipStatusRefresh: when true, do not call refreshStatusBars here.
   *   Expand All / single-expand paths pass true and run one refresh via
   *   onExpanded so we avoid O(groups × targets) full-document bar redraws.
   *   Default false preserves any external caller that expects a refresh.
   */
  function hydrateGroupBody(groupId, wrapEl, opts = {}) {
    if (!wrapEl || wrapEl.dataset.groupLazy !== "1") return;

    const grouped = typeof getGrouped === "function" ? getGrouped() : [];
    const entry = (grouped || []).find(
      (g) => String(g?.group?.id) === String(groupId),
    );
    if (!entry) return;

    const svr = store.getSvrConfig?.() || {};
    const timespanHours = Number(svr.timespan_hours);
    const configuredTimespan =
      Number.isFinite(timespanHours) && timespanHours > 0
        ? timespanHours
        : 6;

    const latencyMap =
      typeof resolveLatencyRows === "function"
        ? resolveLatencyRows()
        : {};

    function getEntityLatencyRows(entityId) {
      if (entityId == null) return [];
      const id = String(entityId);
      if (latencyMap instanceof Map) {
        const v = latencyMap.get(entityId) ?? latencyMap.get(id);
        return Array.isArray(v) ? v : [];
      }
      if (latencyMap && typeof latencyMap === "object") {
        const v = latencyMap[id];
        return Array.isArray(v) ? v : [];
      }
      return [];
    }

    const inDnd = !!(
      svr.in_dnd || svr.inDnd || svr.do_not_disturb
    );
    const globalCheckOff = !!svr.in_maintenance;
    const filter = store.getDashboardFilter?.() || {};

    const body = renderAggregateGroupItems(entry.items || [], {
      groupId: entry.group.id,
      registerStatusBar: (blocks, compact) =>
        store.registerStatusBar(blocks, compact),
      inDnd,
      globalCheckOff,
      timespanHours: configuredTimespan,
      getEntityLatencyRows,
      activeTag: filter.tag || "",
    });

    wrapEl.innerHTML = body.html;
    delete wrapEl.dataset.groupLazy;

    try {
      bindVirtualAggregateLists(wrapEl, {
        resolveLatencyRows: () => latencyMap,
        refreshStatusBars,
      });
    } catch (_) { /* non-fatal */ }

    try {
      bindLazySparklines(wrapEl, latencyMap);
    } catch (_) { /* non-fatal */ }

    if (!opts.skipStatusRefresh) {
      try {
        refreshStatusBars?.();
      } catch (_) { /* non-fatal */ }
    }
  }

  return {
    applyFilterAndRender,
    refreshStatusBars,
    hydrateGroupBody,

    // Refresh only the KPI strip after an optimistic control change.
    // Control toggles intentionally avoid rebuilding the whole dashboard.
    refreshDashboardStats: () =>
      updateStatsStrip(
        getGrouped(),
        store.getDashboardFilter(),
      ),

    /*
     * Force an immediate density-preview width push, bypassing the
     * normal resize-driven trigger. Not needed for the current
     * cross-page (localStorage) design — admin.html reads the value
     * on its own via store.getPreviewWidth() — but kept for the
     * optional same-page getStatusBarDensityControl path.
     */
    refreshDensityPreviewWidth:
      updateDensityPreviewWidth,

    /*
     * Exposed only so the owner can explicitly clean up the
     * pipeline if its lifecycle requires it.
     */
    destroy() {
      disconnectStatusContainerObserver();
    },
  };
}