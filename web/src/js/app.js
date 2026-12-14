
/**
 * app.js
 * Application orchestrator.
 *
 * Connects: store ↔ dataService ↔ views ↔ events
 *
 * This file only wires modules together; the logic behind each piece
 * lives in:
 *  - state/controlFlags.js
 *  - actions/bulkControls.js
 *  - components/headerControlsBinding.js
 *  - render/filterPipeline.js
 *  - lifecycle/refreshLifecycle.js
 */

import { createApiClient } from "./api/client.js";
import { createEndpoints } from "./api/endpoints.js";
import { createEntityService } from "./services/entityService.js";
import { createGroupService } from "./services/groupService.js";
import { createDataService } from "./services/dataService.js";
import { createCheckerService } from "./services/checkerService.js";
import { createReportsData } from "./reports/reportsData.js";
import { createStore } from "./state/store.js";
import { createPersistence } from "./state/persistence.js";
import { setProxyDirectory } from "./state/proxyDirectory.js";
import { createErrorMessage } from "./views/render.js";

import {
  showLoading,
  hideLoading,
  showLightLoading,
  hideLightLoading,
} from "./components/Loading.js";

import { bindAllEvents } from "./events/index.js";
import { DEFAULT_API_BASE } from "./config/constants.js";

import {
  setAppConfig,
  getAppConfig,
  loadRuntimeConfigFromApi,
} from "./config/appConfig.js";

import {
  bindLatencyExpandPersistence,
} from "./state/latencyExpandState.js";

import {
  reconcileLatencyRows,
} from "./state/latencyRowsGuard.js";

import {
  bindLatencyChartModal,
  setLatencyFetchedAt,
} from "./components/latencyChartCache.js";

import {
  applyLocalControlFlag,
} from "./state/controlFlags.js";

import {
  readControls,
  renderControlToggles,
  detectGroupMixedControls,
} from "./components/ControlToggles.js";

import {
  createBulkControlAction,
} from "./events/bulkControls.js";

import {
  renderHeaderControls,
  createToaster,
} from "./components/headerControlsBinding.js";

import {
  createFilterPipeline,
} from "./views/filterPipeline.js";

import {
  createRefreshLifecycle,
} from "./lifecycle/refreshLifecycle.js";

import {
  readCachedSnapshot,
  writeCachedSnapshot,
} from "./state/cache.js";
import { applyFooterVersion } from "./utils/footer.js";

/**
 * @typedef {Object} AppOptions
 * @property {string} [apiBase]
 * @property {typeof fetch} [fetchImpl]
 * @property {ReturnType<typeof createStore>} [store]
 * @property {ReturnType<typeof createPersistence>} [persistence]
 * @property {string} [appSelector]
 * @property {() => Promise<object>} [configPromise]
 */

/**
 * Create the application instance.
 *
 * @param {AppOptions} [options]
 */
export async function createApp(options = {}) {
  const config =
    await options.configPromise;

  const persistence =
    options.persistence ??
    createPersistence();

  const store =
    options.store ??
    createStore({ persistence });

  let apiBase =
    options.apiBase ??
    config?.apiBase ??
    config?.api_base_url ??
    store.getApiBase() ??
    DEFAULT_API_BASE;

  let client =
    createApiClient({
      baseUrl: apiBase,
      fetchImpl: options.fetchImpl,
    });

  let endpoints =
    createEndpoints(client);

  let entityService =
    createEntityService({
      endpoints,
    });

  /**
   * Refresh the in-memory proxy directory (checkers.proxies) used by the
   * target-name info tooltip (AggregateRow.js -> utils/proxyInfo.js) to
   * resolve an entity's proxy_id to a name/url without an async call on
   * every render. Non-fatal: on failure the tooltip just falls back to
   * showing "(configured proxy not found: ...)" until this succeeds.
   */
  async function refreshProxyDirectory() {
    try {
      setProxyDirectory(await entityService.listProxies());
    } catch (e) {
      console.warn("[app] refreshProxyDirectory failed", e);
    }
  }

  let groupService =
    createGroupService({
      endpoints,
    });

  let dataService =
    createDataService({
      endpoints,
    });

  let reportsData =
    createReportsData({
      endpoints,
    });

  let checkService =
    createCheckerService({
      endpoints,
    });

  const appSelector =
    options.appSelector || "#app";

  /** @type {(() => void)|null} */
  let unbindEvents = null;

  /**
   * Last full grouped payload (pre-filter)
   * for client-side filter/search.
   */
  let lastGrouped = [];

  /**
   * Find one entity in the last rendered payload by id.
   *
   * `lastGrouped` entries are sometimes the item itself and sometimes a
   * wrapper with the item under `.item` (see the render paths that build
   * it), so the unwrap has to happen on every lookup — which is exactly
   * why this is one helper rather than repeated inline scans in each of
   * the getEntity* accessors below.
   *
   * @param {number} id
   * @returns {object|null}
   */
  function findRenderedEntity(id) {
    for (const { items } of lastGrouped) {
      for (const entry of items || []) {
        const item = entry?.item ?? entry;
        if (item?.id === id) return item;
      }
    }
    return null;
  }

  /**
   * Dedicated latency rows.
   *
   * Shape:
   *
   * {
   *   "11": [
   *     {
   *       bucket_start: "...",
   *       status: 1,
   *       latency_avg_ms: 647.6,
   *       latency_max_ms: 2744,
   *       latency_last_ms: 487,
   *       count: 10
   *     }
   *   ]
   * }
   *
   * This is completely independent from
   * lastGrouped[].d.blocks.
   */
  let latencyRows = {};
  let latencyStaleTicks = 0;

  /**
   * Fingerprint of both independent datasets.
   *
   * A repaint is required when either:
   *
   *   1. status data changes
   *   2. latency data changes
   *
   * Built once per load tick and reused (Phase 3): the same string is the
   * change detector; snapshot persistence stringifies a different shape in
   * requestIdleCallback (see state/cache.js) so it stays off the render path.
   */
  let lastDataFingerprint = null;

  /** @param {Array} grouped @param {object|Map|null|undefined} latency */
  function dataFingerprint(grouped, latency) {
    return JSON.stringify({
      grouped,
      latencyRows: latency || {},
    });
  }

  const toast =
    createToaster();

  function getAppEl() {
    if (
      typeof document ===
      "undefined"
    ) {
      return null;
    }

    return document.querySelector(
      appSelector,
    );
  }

  function el(id) {
    return document.getElementById(id);
  }

  /**
   * Update only control-toggle DOM nodes after an optimistic control change.
   *
   * Do not call applyFilterAndRender() here: rebuilding #app causes the
   * entire dashboard to be recreated for a two-button state change.
   *
   * Group controls are recalculated from the same grouped data used by the
   * normal render path, so mixed group state remains consistent with entity
   * state after an optimistic update or rollback.
   */
  function updateControlDom(scope, id) {
    const root = getAppEl();
    if (!root) return;

    const target = `${scope}:${String(id)}`;
    const svr = store.getSvrConfig() || {};
    const inDnd = !!(
      svr.in_dnd ||
      svr.inDnd ||
      svr.do_not_disturb
    );
    const globalCheckOff = !!svr.in_maintenance;

    const replaceControls = (scopeName, targetId, html) => {
      if (!html) return;

      root
        .querySelectorAll('[data-controls]')
        .forEach((node) => {
          if (node.getAttribute('data-controls') !== `${scopeName}:${String(targetId)}`) {
            return;
          }

          const wrapper = document.createElement('span');
          wrapper.innerHTML = html;
          const next = wrapper.firstElementChild;
          if (next) node.replaceWith(next);
        });
    };

    if (scope === 'entity') {
      for (const entry of lastGrouped) {
        const group = entry?.group || {};
        const items = entry?.items || [];

        for (const row of items) {
          const item = row?.item ?? row;
          if (!item || String(item.id) !== String(id)) continue;

          const d = row?.d || {};
          const controls = readControls({
            id: item.id,
            check_enabled:
              item.check_enabled !== undefined
                ? item.check_enabled
                : d.check_enabled !== undefined
                  ? d.check_enabled
                  : true,
            notify_enabled:
              item.notify_enabled !== undefined
                ? item.notify_enabled
                : d.notify_enabled !== undefined
                  ? d.notify_enabled
                  : true,
            // Own setting only — NOT `item.dnd_exempt || d.dnd_exempt`. `d` is
            // status/block data, not the entity's own config; reading
            // dnd_exempt off it reintroduces the same group-cascade bug
            // already fixed in AggregateRow.js/EntityCard.js (if the backend
            // denormalizes the group's exemption onto each block's
            // d.dnd_exempt, this silently overrides a non-exempt member's
            // own setting).
            dnd_exempt: !!item.dnd_exempt,
          }, 'entity');

          replaceControls(
            'entity',
            id,
            renderControlToggles({
              id: item.id,
              scope: 'entity',
              check_enabled: controls.check_enabled,
              notify_enabled: controls.notify_enabled,
              dnd_exempt: controls.dnd_exempt,
              size: 'sm',
              inDnd,
              globalNotifyOff: inDnd && !controls.dnd_exempt,
              globalCheckOff,
              globalNotifyReason:
                'Global DND — suppressed (set DND exempt in Admin to allow alerts)',
              globalCheckReason:
                'Global maintenance — UI shows paused; target check setting unchanged',
            }),
          );

          const mixed = detectGroupMixedControls(
            group,
            items,
            { inDnd },
          );

          if (group.id != null) {
            replaceControls(
              'group',
              group.id,
              renderControlToggles({
                id: group.id,
                scope: 'group',
                check_enabled: mixed.check_enabled,
                notify_enabled: mixed.notify_enabled,
                dnd_exempt: mixed.dnd_exempt,
                mixedCheck: mixed.mixedCheck,
                mixedNotify: mixed.mixedNotify,
                mixedDnd: mixed.mixedDnd,
                size: 'sm',
                inDnd,
                globalNotifyOff: inDnd && !mixed.dnd_exempt,
                globalCheckOff,
                globalNotifyReason:
                  'Global DND — suppressed (Admin → DND exempt to allow alerts)',
                globalCheckReason:
                  'Global maintenance — UI shows paused; settings unchanged',
              }),
            );
          }

          return;
        }
      }

      return;
    }

    if (scope === 'group') {
      for (const entry of lastGrouped) {
        const group = entry?.group || {};
        if (String(group.id) !== String(id)) continue;

        const items = entry?.items || [];
        const mixed = detectGroupMixedControls(
          group,
          items,
          { inDnd },
        );

        replaceControls(
          'group',
          id,
          renderControlToggles({
            id: group.id,
            scope: 'group',
            check_enabled: mixed.check_enabled,
            notify_enabled: mixed.notify_enabled,
            dnd_exempt: mixed.dnd_exempt,
            mixedCheck: mixed.mixedCheck,
            mixedNotify: mixed.mixedNotify,
            mixedDnd: mixed.mixedDnd,
            size: 'sm',
            inDnd,
            globalNotifyOff: inDnd && !mixed.dnd_exempt,
            globalCheckOff,
            globalNotifyReason:
              'Global DND — suppressed (Admin → DND exempt to allow alerts)',
            globalCheckReason:
              'Global maintenance — UI shows paused; settings unchanged',
          }),
        );

        // A group control changes all visible member entities. Refresh their
        // control buttons as well, without rebuilding the cards/rows.
        for (const row of items) {
          const item = row?.item ?? row;
          if (!item || item.id == null) continue;

          const d = row?.d || {};
          const controls = readControls({
            id: item.id,
            check_enabled:
              item.check_enabled !== undefined
                ? item.check_enabled
                : d.check_enabled !== undefined
                  ? d.check_enabled
                  : true,
            notify_enabled:
              item.notify_enabled !== undefined
                ? item.notify_enabled
                : d.notify_enabled !== undefined
                  ? d.notify_enabled
                  : true,
            // Own setting only — NOT `item.dnd_exempt || d.dnd_exempt`. `d` is
            // status/block data, not the entity's own config; reading
            // dnd_exempt off it reintroduces the same group-cascade bug
            // already fixed in AggregateRow.js/EntityCard.js (if the backend
            // denormalizes the group's exemption onto each block's
            // d.dnd_exempt, this silently overrides a non-exempt member's
            // own setting).
            dnd_exempt: !!item.dnd_exempt,
          }, 'entity');

          replaceControls(
            'entity',
            item.id,
            renderControlToggles({
              id: item.id,
              scope: 'entity',
              check_enabled: controls.check_enabled,
              notify_enabled: controls.notify_enabled,
              dnd_exempt: controls.dnd_exempt,
              size: 'sm',
              inDnd,
              globalNotifyOff: inDnd && !controls.dnd_exempt,
              globalCheckOff,
              globalNotifyReason:
                'Global DND — suppressed (set DND exempt in Admin to allow alerts)',
              globalCheckReason:
                'Global maintenance — UI shows paused; target check setting unchanged',
            }),
          );
        }

        return;
      }
    }
  }

  /**
   * Filter/render pipeline.
   *
   * IMPORTANT:
   * Always expose the same name:
   *
   *   latencyRows
   *
   * No latencyData / latencyByEntity aliases.
   */
  const {
    applyFilterAndRender,
    refreshStatusBars,
    refreshDashboardStats,
    hydrateGroupBody,
  } = createFilterPipeline({
    store,

    getAppEl,

    getGrouped: () =>
      lastGrouped,

    getLatencyRows: () =>
      latencyRows,

    getUnbindEvents: () =>
      unbindEvents,
  });

  /** (Re)renders the header control buttons. Hoisted: used by load() and the language-change handler. */
  function renderHeader() {
    renderHeaderControls({
      getPanel: () => el("header-controls"),
      getCheckService: () => checkService,
      store,
      applyBulkChange,
      toast,
      reload: load,
    });
  }

  window.addEventListener("ug:languagechange", () => {
    try { refreshDashboardStats(); } catch (_) {}
    try { applyFilterAndRender(); } catch (_) {}
    // The header buttons' titles / aria-labels are written by JS with t() when they are rendered, so the DOM
    // translation layer cannot translate them later (their text is already in the old language): render again.
    try { renderHeader(); } catch (_) {}
  });


  const applyBulkChange =
    createBulkControlAction({
      getGrouped: () =>
        lastGrouped,

      getGroupService: () =>
        groupService,

      getEntityService: () =>
        entityService,

      store,

      repaint: () =>
        applyFilterAndRender(),

      toast,
    });

  const {
    startAutoRefresh,
    stopAutoRefresh,
    bindVisibility,
    bindResize,
  } =
    createRefreshLifecycle({
      store,
      load,
      refreshStatusBars,
    });

  /**
   * Rebuild API stack when base URL changes
   * after config load.
   *
   * @param {string} base
   */
  function setApiBase(base) {
    if (
      !base ||
      base === apiBase
    ) {
      return;
    }

    apiBase = base;

    client =
      createApiClient({
        baseUrl: apiBase,
        fetchImpl:
          options.fetchImpl,
      });

    endpoints =
      createEndpoints(client);

    entityService =
      createEntityService({
        endpoints,
      });

    refreshProxyDirectory();

    groupService =
      createGroupService({
        endpoints,
      });

    dataService =
      createDataService({
        endpoints,
      });

    reportsData =
      createReportsData({
        endpoints,
      });

    checkService =
      createCheckerService({
        endpoints,
      });
  }

  /**
   * Main data -> render pipeline.
   *
   * @param {{
   *   showLoading?: boolean,
   *   light?: boolean,
   *   forceRender?: boolean,
   *   reuseStructure?: boolean,
   *   overlay?: boolean
   * }} [opts]
   */
  async function load(opts = {}) {
    const showLoadingFlag =
      opts.showLoading !== false &&
      opts.light !== true;

    const light =
      !!opts.light;

    const forceRender =
      !!opts.forceRender;

    const signal =
      store.beginLoad();

    const appEl =
      getAppEl();

    // `overlay: false` = a load that is shown by the page's own skeleton instead of the full-screen
    // overlay (everything else about it, e.g. the forced render and the error message, is unchanged).
    if (showLoadingFlag && opts.overlay !== false) {
      showLoading();
    } else if (light) {
      showLightLoading();
    }

    try {
      // loadGroupedData() fetches the server intervals itself and returns
      // them as `data.intervals`; fetching them here as well doubled the
      // request on every refresh tick.
      const data =
        await dataService.loadGroupedData({
          signal,
          groupOrder:
            store.getGroupOrder(),
          cardOrder:
            store.getCardOrder(),
          reuseStructure:
            opts.reuseStructure === true,
        });

      const intervals =
        data.intervals;

      /**
       * loadGroupedData() returns:
       *
       * {
       *   groups,
       *   entities,
       *   historyResults,
       *   grouped,
       *   latencyRows,
       *   intervals,
       *   timespan_hours,
       *   max_blocks
       * }
       */

      const grouped =
        data.grouped || [];

      /**
       * IMPORTANT:
       *
       * Dedicated latency data is captured here.
       *
       * This was previously missing, which caused
       * filterPipeline -> AggregateView to receive
       * an empty latency dataset.
       */
      // A failed or empty latency refresh must not wipe the samples already on screen.
      const latency =
        reconcileLatencyRows({
          previous: latencyRows,
          incoming: data.latencyRows,
          failed: data.latencyFailed === true,
          staleTicks: latencyStaleTicks,
        });

      latencyRows = latency.rows;
      latencyStaleTicks = latency.staleTicks;

      if (latency.kept) {
        console.warn(
          `[app] latency refresh ${
            latency.kept === "failed"
              ? "failed"
              : "returned no samples"
          }; keeping the previous samples (${latencyStaleTicks} refresh(es) in a row)`,
        );
      } else {
        // Only advance the clock when new rows were accepted, so the chart window still matches them.
        setLatencyFetchedAt(
          data.latencyFetchedAt,
        );
      }

      // console.debug(
      //   "[app] latencyRows:",
      //   latencyRows,
      // );

      // Keep the last good summary when this tick's request failed (null).
      if (data.notifySummary) {
        store.setNotifySummary(data.notifySummary);
      }

      if (intervals) {
        // console.log(
        //   "[app] intervals =",
        //   intervals,
        // );

        const prevGlobalInterval = store.getGlobalInterval();
        store.setSvrConfig(
          intervals,
        );

        // scheduler.interval drives the dashboard poll period. Restart the
        // timer when it changes; startAutoRefresh no-ops if the derived
        // period is unchanged (see refreshLifecycle.js).
        const nextGlobalInterval = store.getGlobalInterval();
        if (nextGlobalInterval !== prevGlobalInterval) {
          startAutoRefresh();
        }

        // console.log(
        //   "[app] svrConfig after set =",
        //   store.getSvrConfig(),
        // );
      }

      store.ensureGroupOrder(
        grouped,
      );

      lastGrouped =
        grouped;

      // One stringify per tick for change detection (Phase 3).
      const fingerprint = dataFingerprint(grouped, latencyRows);
      const dataChanged = fingerprint !== lastDataFingerprint;
      lastDataFingerprint = fingerprint;

      if (
        dataChanged ||
        showLoadingFlag ||
        forceRender
      ) {
        applyFilterAndRender({
          appEl,
          morph: !showLoadingFlag && !forceRender,
        });

        renderHeaderControls({
          getPanel: () =>
            el(
              "header-controls",
            ),

          getCheckService: () =>
            checkService,

          store,

          applyBulkChange,

          toast,

          reload: load,
        });

        // Snapshot write is deferred to requestIdleCallback inside cache.js —
        // it stringifies a different shape (includes svrConfig / savedAt) and
        // must not compete with the paint above.
        writeCachedSnapshot(
          lastGrouped,
          store.getSvrConfig(),
          latencyRows,
        );
      }
    } catch (e) {
      if (
        e.name ===
        "AbortError"
      ) {
        return;
      }

      console.error(
        "[app] load failed:",
        e,
      );

      if (
        showLoadingFlag &&
        appEl
      ) {
        const msg =
          e.code ===
            "NO_GROUPS"
            ? "Error! No groups found."
            : e.code ===
              "NO_ENTITIES"
              ? "Error! No enabled checking targets found."
              : "Error! Failed to load data.";

        appEl.innerHTML =
          createErrorMessage(
            msg,
          );
      }
    } finally {
      store.endLoad();

      hideLoading();
      hideLightLoading();
    }
  }

  /**
   * Bootstrap:
   * hydrate store, apply config, bind events, first load.
   *
   * @param {object} [config]
   */
  async function start(
    config = {},
  ) {
    store.initFromPersistence();

    if (
      config &&
      Object.keys(config)
        .length
    ) {
      setAppConfig(
        config,
      );

      try {
        await loadRuntimeConfigFromApi(
          (path) =>
            client.get(path),
        );
      } catch {
        // non-fatal
      }

      // Prefer merged runtime
      // (public API ui.light_theme / dark_theme)
      const runtime =
        getAppConfig();

      store.setAppConfig(
        runtime,
      );

      store.applyUiConfigFromAppConfig?.();
      store.applyGroupingConfigFromAppConfig?.();

      // Filter restore depends on the just-merged runtime config's
      // ui.filter_mode, so it can only run after the block above.
      store.restorePersistedFilterIfNeeded();


      if (
        runtime.api_base_url
      ) {
        setApiBase(
          runtime.api_base_url,
        );
      }
    }

    // version label
    // legacy #version element
    applyFooterVersion(config);

    // Non-blocking: the info tooltip just won't show proxy name/url
    // until this resolves (see refreshProxyDirectory's docstring).
    refreshProxyDirectory();

    /**
     * Stale-while-revalidate:
     * paint the last known-good snapshot immediately.
     */
    let hydratedFromCache =
      false;

    const cached =
      readCachedSnapshot();

    if (cached) {
      lastGrouped =
        cached.grouped;

      /**
       * Restore cached latency rows when available.
       *
       * Backward compatibility:
       * old cache entries do not contain latencyRows.
       */
      latencyRows =
        cached.latencyRows ||
        {};

      lastDataFingerprint = dataFingerprint(
        cached.grouped,
        latencyRows,
      );

      if (
        cached.svrConfig
      ) {
        store.setSvrConfig(
          cached.svrConfig,
        );
      }

      store.ensureGroupOrder(
        lastGrouped,
      );

      applyFilterAndRender({
        appEl:
          getAppEl(),
      });

      renderHeaderControls({
        getPanel: () =>
          el(
            "header-controls",
          ),

        getCheckService: () =>
          checkService,

        store,

        applyBulkChange,

        toast,

        reload: load,
      });

      hydratedFromCache =
        true;
    }

    const root =
      getAppEl();

    unbindEvents =
      bindAllEvents({
        root:
          root ||
          (
            typeof document !==
              "undefined"
              ? document.body
              : null
          ),

        store,

        reload: load,

        refreshStatusBars,

        onHydrateGroup: hydrateGroupBody,
        getLatencyRows: () => latencyRows,

        entityService,

        groupService,

        toast,

        getCheckService: () => checkService,

        reportsData,

        buildFullReportUrl:
          (id) => `/reports.html?entity_ids=${encodeURIComponent(id)}`,

        getEntityName:
          (id) => {
            const item = findRenderedEntity(id);
            return item ? item.name || item.url || "" : "";
          },

        getEntityCheckType:
          (id) => findRenderedEntity(id)?.check_type || "",

        getEntityInterval:
          (id) => {
            const item = findRenderedEntity(id);
            if (!item) return null;
            return item.interval ?? store.getGlobalInterval?.() ?? null;
          },

        getEntityUrl:
          (id) => findRenderedEntity(id)?.url || "",

        getEntityTags:
          (id) => findRenderedEntity(id)?.tags || "",

        onFilterChange:
          () =>
            applyFilterAndRender(),

        onControlsUpdated:
          ({
            scope,
            id,
            field,
            enabled,
            memberIds,
            serverData = null,
            source = "local",
          }) => {
            // Optimistic updates and backend-success reconciliation both use
            // the same local grouped cache. Never rebuild the dashboard here.
            applyLocalControlFlag(
              lastGrouped,
              scope,
              id,
              field,
              enabled,
              memberIds,
            );

            // If the controls endpoint returns the updated target/group,
            // prefer its control value over the optimistic value. This keeps
            // DashboardStats aligned with the backend without a full reload.
            if (source === "backend" && serverData) {
              const payload =
                serverData?.data ??
                serverData?.item ??
                serverData?.entity ??
                serverData?.group ??
                serverData;

              const applyServerValue = (target, value) => {
                if (!target || !value || typeof value !== "object") return;
                if (Object.prototype.hasOwnProperty.call(value, field)) {
                  target[field] = value[field];
                }
              };

              for (const entry of lastGrouped) {
                const group = entry?.group || {};
                if (scope === "group" && String(group.id) === String(id)) {
                  applyServerValue(group, payload);
                }

                for (const row of entry?.items || []) {
                  const item = row?.item ?? row;
                  if (!item) continue;

                  if (scope === "entity" && String(item.id) === String(id)) {
                    applyServerValue(item, payload);
                  }

                  if (scope === "group" &&
                      String(group.id) === String(id) &&
                      Array.isArray(payload?.items)) {
                    const serverItem = payload.items.find(
                      (candidate) => String(candidate?.id) === String(item.id),
                    );
                    applyServerValue(item, serverItem);
                  }
                }
              }
            }

            updateControlDom(
              scope,
              id,
            );

            // Recompute only the KPI strip. The target list and its DOM are
            // intentionally left untouched to avoid a full dashboard render.
            refreshDashboardStats();
          },
      });

    /**
     * Document-level bindings survive
     * #app innerHTML replacement.
     */
    bindLatencyChartModal(document, {
      getReportsData: () => reportsData,
      toast,
    });

    bindLatencyExpandPersistence(
      typeof document !==
        "undefined"
        ? document
        : null,
    );

    const unbindVisibility =
      bindVisibility();

    const unbindResize =
      bindResize();

    /**
     * If a cached snapshot already painted
     * the screen, don't cover it with the
     * full-screen loading overlay.
     */
    await load({
      showLoading:
        !hydratedFromCache,
      light:
        hydratedFromCache,
      // Fresh tab: the skeleton in index.html is the loading state, not a blurred full-screen overlay.
      overlay:
        false,
    });

    startAutoRefresh();

    return function stop() {
      stopAutoRefresh();

      unbindEvents?.();

      unbindVisibility();

      unbindResize();
    };
  }

  /**
   * Convenience when config lives on window.configPromise.
   */
  async function startFromWindowConfig() {
    let config = {};

    try {
      if (
        options.configPromise
      ) {
        config =
          await options.configPromise;
      } else if (
        typeof window !==
        "undefined" &&
        window.configPromise
      ) {
        config =
          await window.configPromise;
      }
    } catch (e) {
      console.error(
        "[app] configPromise failed:",
        e,
      );
    }

    if (
      typeof window !==
      "undefined"
    ) {
      window.APP_CONFIG =
        config;
    }

    return start(config);
  }

  return {
    store,

    load,

    refreshStatusBars,

    startAutoRefresh,

    stopAutoRefresh,

    start,

    startFromWindowConfig,

    setApiBase,

    // for tests
    _getDataService: () =>
      dataService,

    /**
     * Useful for debugging:
     * inspect the currently cached latency dataset.
     */
    _getLatencyRows: () =>
      latencyRows,
  };
}


