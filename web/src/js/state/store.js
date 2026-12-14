/**
 * store.js
 * Central application state for the stats monitor.
 *
 * Responsibilities:
 * - Hold runtime UI state (mode, orders, expand, drag, loading)
 * - Hold server config snapshot (interval, etc.)
 * - Hold status-bar render cache (statusBarStore)
 * - Coordinate with persistence for durable preferences
 *
 * Non-responsibilities:
 * - No fetch / no DOM
 * - No HTML generation
 *
 * Integration with dataService:
 *   dataService.loadGroupedData({
 *     signal,
 *     groupOrder: store.getGroupOrder(),
 *     cardOrder: store.getCardOrder(),
 *   })
 *
 * Design for testability:
 * - persistence is injectable
 * - optional `onChange` listener for future reactive UI
 * - plain object API, no framework
 */

import {
  GROUP_DEFAULT_EXPANDED,
  VIEW_MODES,
  DEFAULT_API_BASE,
  FILTER_LOAD_MODE,
  DEFAULT_FILTER_LOAD_MODE,
  GROUPING_MODES,
} from "../config/constants.js";
import {
  getEnabledViewModes,
  resolveDefaultViewMode,
  resolveDefaultGroupingMode,
  getAppConfig,
} from "../config/appConfig.js";
import { createPersistence } from "./persistence.js";

/**
 * @typedef {Object} StoreOptions
 * @property {ReturnType<import('./persistence.js').createPersistence>} [persistence]
 * @property {(snapshot: object) => void} [onChange]
 */

/**
 * @param {StoreOptions} [options]
 */
export function createStore({ persistence: persist, onChange } = {}) {
  const persistence = persist ?? createPersistence();

  // ----- mutable state -----
  let mode = "relaxed";
  let groupingMode = "grouped";
  /** @type {string[]} */
  let cardOrder = [];
  /** @type {string[]} */
  let groupOrder = [];
  /** @type {Map<string, boolean>} */
  let groupExpand = new Map();

  let apiBase = DEFAULT_API_BASE;
  // let defaultTheme = "garden";
  let lightTheme = "garden";
  let darkTheme = "dim";
  let versionInfo = { version: "", production_mode: "", build_time: "" };

  /** @type {object} server intervals config */
  let svrConfig = {};
  let globalInterval = 0;

  /** @type {object|null} last notification-event summary (dashboard Alerts card); null = not loaded */
  let notifySummary = null;

  let isLoading = false;
  /** @type {AbortController|null} */
  let loadAbort = null;

  let isDragging = false;
  let dragStartedAt = 0;

  /** Dashboard list filter (client-side) */
  let dashboardFilter = { status: "all", q: "", searchIn: "all", tag: "" };
  /** @type {Set<string>} keys "entity:123" | "group:5" — unmuted during DND */
  let dndNotifyExempt = new Set();
  /** Sticky UI flag: true while server reports in_dnd (survives partial config merges) */
  let dndUiActive = false;

  /** status bar render cache: id → { blocks, compact } */
  const statusBarStore = new Map();
  let statusBarId = 0;

  /** @type {ReturnType<typeof setInterval>|null} */
  let refreshTimer = null;

  function notify() {
    if (typeof onChange === "function") {
      onChange(getSnapshot());
    }
  }

  function getDashboardFilter() {
    return { ...dashboardFilter };
  }

  function setDashboardFilter(partial = {}) {
    dashboardFilter = {
      status: partial.status != null ? partial.status : dashboardFilter.status,
      q: partial.q != null ? String(partial.q) : dashboardFilter.q,
      searchIn:
        partial.searchIn != null ? partial.searchIn : dashboardFilter.searchIn,
      // Independent AND condition set by clicking a tag chip (GroupHeader
      // or AggregateRow) — separate from q/searchIn so a tag click narrows
      // an existing text search instead of discarding it. See
      // utils/dashboardFilter.js's entityMatchesFilter.
      tag: partial.tag != null ? String(partial.tag) : dashboardFilter.tag,
    };
    if (
      ![
        "all",
        "running",
        "paused",
        "muted",
        "notify_on",
        "issues",
        "abnormal",
        "change_detected",
        "change_detection_target",
        "dnd_exempt",
      ].includes(dashboardFilter.status)
    ) {
      dashboardFilter.status = "all";
    }
    if (!["all", "tag"].includes(dashboardFilter.searchIn)) {
      dashboardFilter.searchIn = "all";
    }
    notify();
    persistence.saveFilters(dashboardFilter);
    return getDashboardFilter();
  }

  function getSnapshot() {
    return {
      mode,
      groupingMode,
      cardOrder: [...cardOrder],
      groupOrder: [...groupOrder],
      groupExpand: new Map(groupExpand),
      dashboardFilter: { ...dashboardFilter },
      apiBase,
      // defaultTheme,
      lightTheme,
      darkTheme,
      versionInfo: { ...versionInfo },
      svrConfig: { ...svrConfig },
      globalInterval,
      isLoading,
      isDragging,
      dragStartedAt,
      statusBarCount: statusBarStore.size,
    };
  }

  // ---------- hydrate from persistence ----------

  function initFromPersistence() {
    const all = persistence.loadAll();
    cardOrder = all.cardOrder;
    groupOrder = all.groupOrder;
    groupExpand = all.groupExpand;
    mode = all.mode;
    groupingMode = all.groupingMode;
    notify();
    return all;
  }

  /**
   * Apply the persisted dashboard filter, if the resolved filter-load
   * mode says to. MUST be called after runtime app config has been
   * merged from the backend (see app.js start()), since
   * resolveFilterLoadMode() may depend on the server's ui.filter_mode.
   */
  function restorePersistedFilterIfNeeded() {
    const all = persistence.loadAll();
    if (resolveFilterLoadMode() === FILTER_LOAD_MODE.LAST && all.filters) {
      setDashboardFilter(all.filters);
    }
  }
  // ---------- mode ----------

  function getMode() {
    return mode;
  }

  function setMode(next) {
    const enabled = getEnabledViewModes();
    if (!enabled.includes(next)) return mode;
    if (mode === next) return mode;
    mode = next;
    persistence.saveViewMode(mode);
    notify();
    return mode;
  }

  /**
   * Call after config.json is merged into appConfig.
   * Ensures mode is an enabled one; if nothing saved (or invalid), use default_view_mode.
   */
  function applyUiConfigFromAppConfig() {
    const cfg = getAppConfig();
    const enabled = getEnabledViewModes(cfg);
    const preferred = resolveDefaultViewMode(cfg);

    // When the multi-mode menu is disabled, there's no UI left for the
    // user to interactively pick a different mode — default_view_mode
    // becomes the ONLY mode, and takes priority over whatever was
    // previously persisted (otherwise a mode picked back when the menu
    // was still enabled would keep "sticking" forever, ignoring this
    // setting — see js/events/modeSwitch.js's menu-hiding logic, which
    // reads the same enable_multi_mode flag).
    if (cfg.enable_multi_mode === false) {
      if (mode !== preferred) {
        mode = preferred;
        persistence.saveViewMode(mode);
        notify();
      }
      return mode;
    }

    if (!enabled.includes(mode)) {
      mode = preferred;
      persistence.saveViewMode(mode);
      notify();
    }
    return mode;
  }

  // ---------- grouping mode (grouped vs flat layout) ----------

  function getGroupingMode() {
    return groupingMode;
  }

  /** @param {"grouped"|"flat"} next */
  function setGroupingMode(next) {
    if (!GROUPING_MODES.includes(next)) return groupingMode;
    if (groupingMode === next) return groupingMode;
    groupingMode = next;
    persistence.saveGroupingMode(groupingMode);
    notify();
    return groupingMode;
  }

  /**
   * Call after config.json/runtime config is merged into appConfig —
   * same timing requirement as applyUiConfigFromAppConfig() above, and
   * for the same reason (initFromPersistence() runs before the runtime
   * config finishes loading, so any resolution done there only sees the
   * bootstrap default).
   */
  function applyGroupingConfigFromAppConfig() {
    const preferred = resolveDefaultGroupingMode();
    if (!GROUPING_MODES.includes(groupingMode)) {
      groupingMode = preferred;
      persistence.saveGroupingMode(groupingMode);
      notify();
    }
    return groupingMode;
  }

  // ---------- card order ----------

  function getCardOrder() {
    return [...cardOrder];
  }

  function setCardOrder(names) {
    cardOrder = (names || []).map(String);
    persistence.saveCardOrder(cardOrder);
    notify();
  }

  /**
   * Append any keys not already in cardOrder (stable). Used after grouped
   * renders so switching Layout→Flat does not rewrite the user's global
   * order with "groupOrder × within-group" traversal order.
   * @param {string[]} names
   * @returns {boolean} whether anything was added
   */
  function ensureCardOrderKeys(names) {
    let changed = false;
    for (const raw of names || []) {
      const k = String(raw);
      if (!k) continue;
      if (cardOrder.indexOf(k) === -1) {
        cardOrder.push(k);
        changed = true;
      }
    }
    if (changed) {
      persistence.saveCardOrder(cardOrder);
      notify();
    }
    return changed;
  }

  /**
   * Reorder one card relative to another (drag-and-drop).
   * @param {string} draggedKey
   * @param {string} targetKey
   * @returns {boolean} whether order changed
   */
  function reorderCard(draggedKey, targetKey) {
    const d = String(draggedKey);
    const t = String(targetKey);
    if (d === t) return false;
    let indexDragged = cardOrder.indexOf(d);
    let indexTarget = cardOrder.indexOf(t);
    // First drag before renderedNames seeded the list: append missing keys.
    if (indexDragged === -1) {
      cardOrder.push(d);
      indexDragged = cardOrder.length - 1;
    }
    if (indexTarget === -1) {
      cardOrder.push(t);
      indexTarget = cardOrder.length - 1;
    }
    if (indexDragged === indexTarget) return false;
    cardOrder.splice(indexDragged, 1);
    // After removing dragged, target index may shift
    indexTarget = cardOrder.indexOf(t);
    if (indexTarget === -1) return false;
    cardOrder.splice(indexTarget, 0, d);
    persistence.saveCardOrder(cardOrder);
    notify();
    return true;
  }

  // ---------- group order ----------

  function getGroupOrder() {
    return [...groupOrder];
  }

  function setGroupOrder(ids) {
    groupOrder = (ids || []).map(String);
    persistence.saveGroupOrder(groupOrder);
    notify();
  }

  /**
   * If groupOrder is empty, seed from current grouped data ids.
   * @param {Array<{ group: { id: string|number } }>} grouped
   */
  function ensureGroupOrder(grouped) {
    if (groupOrder.length) return;
    groupOrder = (grouped || []).map((g) => String(g.group.id));
    persistence.saveGroupOrder(groupOrder);
    notify();
  }

  function reorderGroup(draggedId, targetId) {
    const d = String(draggedId);
    const t = String(targetId);
    const indexDragged = groupOrder.indexOf(d);
    const indexTarget = groupOrder.indexOf(t);
    if (indexDragged === -1 || indexTarget === -1) return false;
    if (indexDragged === indexTarget) return false;
    groupOrder.splice(indexDragged, 1);
    groupOrder.splice(indexTarget, 0, d);
    persistence.saveGroupOrder(groupOrder);
    notify();
    return true;
  }

  // ---------- group expand ----------

  function isGroupExpanded(groupId) {
    const key = String(groupId);
    if (groupExpand.has(key)) return groupExpand.get(key);
    const cfg = getAppConfig();
    if (typeof cfg.group_default_expanded === "boolean") {
      return cfg.group_default_expanded;
    }
    return GROUP_DEFAULT_EXPANDED;
  }

  function setGroupExpanded(groupId, expanded) {
    const key = String(groupId);
    groupExpand.set(key, !!expanded);
    persistence.saveGroupExpand(groupExpand);
    notify();
  }

  function toggleGroupExpand(groupId) {
    const next = !isGroupExpanded(groupId);
    setGroupExpanded(groupId, next);
    return next;
  }

  // ---------- app / server config ----------

  function setAppConfig(config = {}) {
    if (config.api_base_url) apiBase = config.api_base_url;
    // if (config.default_theme) defaultTheme = config.default_theme;
    // if (config.light_theme) defaultTheme = config.light_theme;
    if (config.light_theme) lightTheme = config.light_theme;
    if (config.dark_theme) darkTheme = config.dark_theme;
    versionInfo = {
      version: config.version ?? versionInfo.version,
      production_mode: config.production_mode ?? versionInfo.production_mode,
      build_time: config.build_time ?? versionInfo.build_time,
    };
    notify();
  }

  function getApiBase() {
    return apiBase;
  }

  function getThemeLight() {
    return { lightTheme, darkTheme };
  }

  function getVersionInfo() {
    return { ...versionInfo };
  }

  function dndExemptKey(scope, id) {
    return `${scope}:${String(id)}`;
  }

  function isDndNotifyExempt(scope, id) {
    if (id == null || id === "") return false;
    return dndNotifyExempt.has(dndExemptKey(scope, id));
  }

  function addDndNotifyExempt(scope, id) {
    if (id == null || id === "") return;
    dndNotifyExempt.add(dndExemptKey(scope, id));
    notify();
  }

  function removeDndNotifyExempt(scope, id) {
    if (id == null || id === "") return;
    dndNotifyExempt.delete(dndExemptKey(scope, id));
    notify();
  }

  /** Entity ids currently exempt from DND mute display */
  function getDndNotifyExemptEntityIds() {
    const ids = [];
    for (const k of dndNotifyExempt) {
      if (k.startsWith("entity:")) {
        const n = Number(k.slice(7));
        if (Number.isFinite(n)) ids.push(n);
      }
    }
    return ids;
  }

  function getDndNotifyExemptGroupIds() {
    const ids = [];
    for (const k of dndNotifyExempt) {
      if (k.startsWith("group:")) {
        ids.push(k.slice(6));
      }
    }
    return ids;
  }

  function clearDndNotifyExempt() {
    if (!dndNotifyExempt.size) return;
    dndNotifyExempt = new Set();
    notify();
  }

  function setNotifySummary(summary) {
    notifySummary = summary && typeof summary === "object" ? { ...summary } : null;
  }

  function getNotifySummary() {
    return notifySummary ? { ...notifySummary } : null;
  }

  function setSvrConfig(cfg = {}) {
    const wasDnd = dndUiActive || !!svrConfig?.in_dnd || !!svrConfig?.inDnd;
    // Merge interval/timespan fields; DND active flag is resolved from the
    // *incoming* payload so a partial poll cannot invent in_dnd:true, and an
    // explicit false always clears the sticky UI bit.
    svrConfig = { ...svrConfig, ...cfg };
    if (typeof cfg.interval === "number") {
      globalInterval = cfg.interval;
    }
    const hasIncomingDndFlag =
      Object.prototype.hasOwnProperty.call(cfg, "in_dnd") ||
      Object.prototype.hasOwnProperty.call(cfg, "inDnd") ||
      Object.prototype.hasOwnProperty.call(cfg, "do_not_disturb");
    const incomingFlag = cfg.in_dnd ?? cfg.inDnd ?? cfg.do_not_disturb;
    if (hasIncomingDndFlag && (incomingFlag === true || incomingFlag === false)) {
      dndUiActive = !!incomingFlag;
      svrConfig.in_dnd = dndUiActive;
    } else if (hasIncomingDndFlag) {
      // Present but non-boolean — treat as inactive rather than sticky-true
      dndUiActive = false;
      svrConfig.in_dnd = false;
    } else if (wasDnd) {
      // Partial payload omitted the field: keep prior UI state only
      svrConfig.in_dnd = true;
      dndUiActive = true;
    }
    const nowDnd = dndUiActive;
    // Only clear unmute overrides when DND actually ends
    if (wasDnd && !nowDnd) {
      dndNotifyExempt = new Set();
    }
    notify();
  }

  function isDndUiActive() {
    return !!(dndUiActive || svrConfig?.in_dnd || svrConfig?.inDnd);
  }

  function getSvrConfig() {
    return { ...svrConfig };
  }

  function getGlobalInterval() {
    return globalInterval;
  }

  function getServerFilterLoadMode() {
    // Real backend-configured value, sourced from /api/v1/config/public's
    // ui.filter_mode via appConfig.js's mergeAppConfig() — NOT svrConfig,
    // which only ever holds scheduler/DND intervals from the data poll
    // endpoint and never contains filter_mode.
    return getAppConfig().filter_mode;
  }

  /**
   * Resolve which filter-load behavior is in effect, in priority order:
   *   1. user's explicit choice in Settings (persisted locally)
   *   2. server-configured default (admin.html's ui.filter_mode)
   *   3. hardcoded fallback (DEFAULT_FILTER_LOAD_MODE)
   */
  function resolveFilterLoadMode() {
    const userChoice = persistence.loadFilterLoadMode();
    if (userChoice) return userChoice;

    const serverDefault = getServerFilterLoadMode();
    if (
      serverDefault === FILTER_LOAD_MODE.LAST ||
      serverDefault === FILTER_LOAD_MODE.ALL
    ) {
      return serverDefault;
    }

    return DEFAULT_FILTER_LOAD_MODE;
  }

  /** For the future Settings UI. */
  function getFilterLoadMode() {
    return resolveFilterLoadMode();
  }

  /** @param {"last"|"all"} mode */
  function setFilterLoadMode(mode) {
    if (mode !== FILTER_LOAD_MODE.LAST && mode !== FILTER_LOAD_MODE.ALL) return;
    persistence.saveFilterLoadMode(mode);
    notify();
  }

  // ---------- loading / abort ----------

  function beginLoad() {
    if (isLoading && loadAbort) {
      loadAbort.abort();
    }
    isLoading = true;
    loadAbort = new AbortController();
    notify();
    return loadAbort.signal;
  }

  function endLoad() {
    isLoading = false;
    loadAbort = null;
    notify();
  }

  function getIsLoading() {
    return isLoading;
  }

  function getLoadSignal() {
    return loadAbort ? loadAbort.signal : undefined;
  }

  // ---------- drag guard ----------

  function startDrag() {
    isDragging = true;
    dragStartedAt = Date.now();
    // mirror to window for any legacy inline handlers during migration
    if (typeof window !== "undefined") {
      window.isDragging = true;
    }
  }

  function dragClickGuardMs() {
    const n = Number(getAppConfig().drag_click_guard_ms);
    return Number.isFinite(n) && n >= 0 ? n : 300;
  }

  function endDrag() {
    // keep isDragging true briefly so click handlers can ignore
    setTimeout(() => {
      isDragging = false;
      if (typeof window !== "undefined") {
        window.isDragging = false;
      }
    }, dragClickGuardMs());
  }

  function shouldIgnoreClick() {
    return isDragging || Date.now() - dragStartedAt < dragClickGuardMs();
  }

  // ---------- status bar cache ----------

  function clearStatusBars() {
    statusBarStore.clear();
    statusBarId = 0;
  }

  /**
   * Register blocks for a status bar, return the id string used in data-status-id.
   * @param {Array} blocks
   * @param {boolean} compact
   * @returns {string}
   */
  function registerStatusBar(blocks, compact) {
    const id = "status-" + ++statusBarId;
    statusBarStore.set(id, { blocks, compact: !!compact });
    return id;
  }

  function getStatusBar(id) {
    return statusBarStore.get(id);
  }

  function forEachStatusBar(fn) {
    statusBarStore.forEach(fn);
  }

  // ---------- refresh timer handle (owned here so visibility logic can clear it) ----------

  function setRefreshTimer(timer) {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = timer;
  }

  function clearRefreshTimer() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  function getRefreshTimer() {
    return refreshTimer;
  }

  // ---------- theme persistence helpers (UI layer still applies data-theme) ----------

  function loadPersistedTheme(fallback) {
    return persistence.loadTheme(fallback);
  }

  function saveTheme(theme) {
    persistence.saveTheme(theme);
  }

  // ---------- status bar density preview width ----------
  //
  // Thin pass-through to persistence, same pattern as
  // loadPersistedTheme/saveTheme above: no in-memory copy kept here
  // (this value changes on every dashboard resize, so caching it in
  // store state would mean a notify() storm for something no UI
  // reactively depends on), and no page-to-page live sync — this is
  // the READ/WRITE side for whichever page is calling it right now.
  // Cross-page pickup (admin.html noticing the dashboard wrote a new
  // value) is handled separately via the native `storage` event,
  // where the listener just calls getPreviewWidth() again.

  /**
   * @param {number|null} [fallback]
   * @returns {number|null}
   */
  function getPreviewWidth(fallback = null) {
    return persistence.loadPreviewWidth(fallback);
  }

  /**
   * @param {number} width
   */
  function setPreviewWidth(width) {
    persistence.savePreviewWidth(width);
  }

  // ---------- admin table pagination ----------

  function getAdminEntityPageSize() {
    return persistence.loadAdminEntityPageSize();
  }

  function setAdminEntityPageSize(pageSize) {
    persistence.saveAdminEntityPageSize(pageSize);
  }

  function getAdminGroupPageSize() {
    return persistence.loadAdminGroupPageSize();
  }

  function setAdminGroupPageSize(pageSize) {
    persistence.saveAdminGroupPageSize(pageSize);
  }

  function getAdminDataMgmtBackupsPageSize() {
    return persistence.loadAdminDataMgmtBackupsPageSize();
  }

  function setAdminDataMgmtBackupsPageSize(pageSize) {
    persistence.saveAdminDataMgmtBackupsPageSize(pageSize);
  }

  function getAdminDataMgmtSeedsPageSize() {
    return persistence.loadAdminDataMgmtSeedsPageSize();
  }

  function setAdminDataMgmtSeedsPageSize(pageSize) {
    persistence.saveAdminDataMgmtSeedsPageSize(pageSize);
  }

  function getAdminDataMgmtTasksPageSize() {
    return persistence.loadAdminDataMgmtTasksPageSize();
  }

  function setAdminDataMgmtTasksPageSize(pageSize) {
    persistence.saveAdminDataMgmtTasksPageSize(pageSize);
  }

  function getAdminNotificationEventsPurgeDays() {
    return persistence.loadAdminNotificationEventsPurgeDays();
  }

  function setAdminNotificationEventsPurgeDays(days) {
    persistence.saveAdminNotificationEventsPurgeDays(days);
  }

  function getAdminDataMgmtAuditPageSize() {
    return persistence.loadAdminDataMgmtAuditPageSize();
  }

  function setAdminDataMgmtAuditPageSize(pageSize) {
    persistence.saveAdminDataMgmtAuditPageSize(pageSize);
  }

  // ---------- system information → logs ----------

  function getSystemLogRefreshInterval() {
    return persistence.loadSystemLogRefreshInterval();
  }

  function setSystemLogRefreshInterval(seconds) {
    persistence.saveSystemLogRefreshInterval(seconds);
  }

  function getDrawerPinned(fallback = true) {
    return persistence.loadDrawerPinned(fallback);
  }

  function setDrawerPinned(pinned) {
    persistence.saveDrawerPinned(pinned);
  }

  function getViewPanelPinned(fallback = false) {
    return persistence.loadViewPanelPinned(fallback);
  }

  function setViewPanelPinned(pinned) {
    persistence.saveViewPanelPinned(pinned);
  }

  function getDrawerWidth(fallback = null) {
    return persistence.loadDrawerWidth(fallback);
  }

  function setDrawerWidth(drawerWidth) {
    persistence.saveDrawerWidth(drawerWidth);
  }

  return {
    // lifecycle
    initFromPersistence,
    getSnapshot,

    // mode
    getMode,
    setMode,
    applyUiConfigFromAppConfig,

    // grouping mode (grouped vs flat layout)
    getGroupingMode,
    setGroupingMode,
    applyGroupingConfigFromAppConfig,

    // card order
    getCardOrder,
    setCardOrder,
    ensureCardOrderKeys,
    reorderCard,

    // group order
    getGroupOrder,
    setGroupOrder,
    ensureGroupOrder,
    reorderGroup,

    // group expand
    isGroupExpanded,
    setGroupExpanded,
    toggleGroupExpand,
    getDashboardFilter,
    setDashboardFilter,
    getFilterLoadMode,
    setFilterLoadMode,

    // config
    setAppConfig,
    getApiBase,
    getThemeLight,
    getVersionInfo,
    setSvrConfig,
    getSvrConfig,
    setNotifySummary,
    getNotifySummary,
    isDndUiActive,
    isDndNotifyExempt,
    addDndNotifyExempt,
    removeDndNotifyExempt,
    getDndNotifyExemptEntityIds,
    getDndNotifyExemptGroupIds,
    clearDndNotifyExempt,
    getGlobalInterval,

    // loading
    beginLoad,
    endLoad,
    getIsLoading,
    getLoadSignal,

    // drag
    startDrag,
    endDrag,
    shouldIgnoreClick,

    // status bars
    clearStatusBars,
    registerStatusBar,
    getStatusBar,
    forEachStatusBar,

    // refresh timer
    setRefreshTimer,
    clearRefreshTimer,
    getRefreshTimer,

    // theme
    loadPersistedTheme,
    saveTheme,

    // status bar density preview width
    getPreviewWidth,
    setPreviewWidth,

    restorePersistedFilterIfNeeded,

    // reports 
    getDrawerPinned,
    setDrawerPinned,
    getViewPanelPinned,
    setViewPanelPinned,

    getDrawerWidth,
    setDrawerWidth,

    // admin table pagination
    getAdminEntityPageSize,
    setAdminEntityPageSize,
    getAdminGroupPageSize,
    setAdminGroupPageSize,
    getAdminDataMgmtBackupsPageSize,
    setAdminDataMgmtBackupsPageSize,
    getAdminDataMgmtSeedsPageSize,
    setAdminDataMgmtSeedsPageSize,
    getAdminDataMgmtTasksPageSize,
    setAdminDataMgmtTasksPageSize,
    getAdminDataMgmtAuditPageSize,
    setAdminDataMgmtAuditPageSize,
    getAdminNotificationEventsPurgeDays,
    setAdminNotificationEventsPurgeDays,

    // system information → logs
    getSystemLogRefreshInterval,
    setSystemLogRefreshInterval,

    /** for tests / advanced */
    _persistence: persistence,
  };
}

/** Default singleton for the real app (created lazily by main if preferred) */
export const store = createStore();