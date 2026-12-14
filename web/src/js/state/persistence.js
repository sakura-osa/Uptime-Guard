/**
 * localStorage persistence for stats monitor.
 *
 * Design for testability:
 * - `storage` is injectable (default: globalThis.localStorage)
 * - All read/write go through safe JSON parse/stringify
 * - Never throws to callers — corrupt data falls back to defaults
 * - Keys come from config/constants.js (single source of truth)
 */

import {
  CARD_ORDER_STORAGE_KEY,
  GROUP_ORDER_STORAGE_KEY,
  GROUP_EXPAND_STORAGE_KEY,
  VIEW_MODE_STORAGE_KEY,
  FILTER_MODE_STORAGE_KEY,
  FILTER_LOAD_MODE_STORAGE_KEY,
  FILTER_LOAD_MODE,
  THEME_STORAGE_KEY,
  VIEW_MODES,
  GROUP_DEFAULT_EXPANDED,
  STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY,
  GROUPING_MODE_STORAGE_KEY,
  GROUPING_MODES,
  REPORTS_TARGETBAR_TAB_STORAGE_KEY,
  DRAWER_PIN_KEY,
  DRAWER_WIDTH_KEY,
  VIEW_PANEL_PIN_STORAGE_KEY,
  DEFAULT_ADMIN_ENTITY_PAGE_SIZE,
  DEFAULT_ADMIN_GROUP_PAGE_SIZE,
  DEFAULT_ADMIN_DATA_MGMT_PAGE_SIZE,
  ADMIN_PAGE_SIZES,
  ADMIN_ENTITY_PAGE_SIZE_STORAGE_KEY,
  ADMIN_GROUP_PAGE_SIZE_STORAGE_KEY,
  ADMIN_DATA_MGMT_BACKUPS_PAGE_SIZE_STORAGE_KEY,
  ADMIN_DATA_MGMT_SEEDS_PAGE_SIZE_STORAGE_KEY,
  ADMIN_NOTIFICATION_EVENTS_PURGE_DAYS_STORAGE_KEY,
  ADMIN_DATA_MGMT_TASKS_PAGE_SIZE_STORAGE_KEY,
  ADMIN_DATA_MGMT_AUDIT_PAGE_SIZE_STORAGE_KEY,
  DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL,
  SYSTEM_LOG_REFRESH_INTERVAL_MIN,
  SYSTEM_LOG_REFRESH_INTERVAL_MAX,
  SYSTEM_LOG_REFRESH_INTERVAL_STORAGE_KEY,
  REPORTS_LEGEND_STORAGE_KEYS,
} from "../config/constants.js";
import {
  getEnabledViewModes,
  resolveDefaultViewMode,
  resolveDefaultGroupingMode,
} from "../config/appConfig.js";

/**
 * @typedef {Object} PersistenceOptions
 * @property {Storage | { getItem(k: string): string|null, setItem(k: string, v: string): void, removeItem?(k: string): void }} [storage]
 */

/**
 * @param {PersistenceOptions} [options]
 */
export function createPersistence({ storage } = {}) {
  const store =
    storage ??
    (typeof globalThis !== "undefined" ? globalThis.localStorage : null);

  function safeGet(key) {
    if (!store) return null;
    try {
      return store.getItem(key);
    } catch {
      return null;
    }
  }

  function safeSet(key, value) {
    if (!store) return;
    try {
      store.setItem(key, value);
    } catch (e) {
      console.warn("[persistence] setItem failed:", key, e);
    }
  }

  function readJSON(key, fallback) {
    const raw = safeGet(key);
    if (raw == null) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      console.warn("[persistence] corrupt JSON for", key);
      return fallback;
    }
  }

  function writeJSON(key, value) {
    safeSet(key, JSON.stringify(value));
  }

  // ---------- card order ----------

  /** @returns {string[]} */
  function loadCardOrder() {
    const data = readJSON(CARD_ORDER_STORAGE_KEY, []);
    return Array.isArray(data) ? data.map(String) : [];
  }

  /** @param {string[]} names */
  function saveCardOrder(names) {
    writeJSON(
      CARD_ORDER_STORAGE_KEY,
      (names || []).map(String)
    );
  }

  // ---------- group order ----------

  /** @returns {string[]} */
  function loadGroupOrder() {
    const data = readJSON(GROUP_ORDER_STORAGE_KEY, []);
    return Array.isArray(data) ? data.map(String) : [];
  }

  /** @param {(string|number)[]} ids */
  function saveGroupOrder(ids) {
    writeJSON(
      GROUP_ORDER_STORAGE_KEY,
      (ids || []).map(String)
    );
  }

  // ---------- group expand ----------

  /**
   * @returns {Map<string, boolean>}
   */
  function loadGroupExpand() {
    const obj = readJSON(GROUP_EXPAND_STORAGE_KEY, null);
    const map = new Map();
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        map.set(String(k), !!v);
      }
    }
    return map;
  }

  /**
   * @param {Map<string, boolean> | Record<string, boolean>} state
   */
  function saveGroupExpand(state) {
    const obj = {};
    if (state instanceof Map) {
      for (const [k, v] of state.entries()) {
        obj[String(k)] = !!v;
      }
    } else if (state && typeof state === "object") {
      for (const [k, v] of Object.entries(state)) {
        obj[String(k)] = !!v;
      }
    }
    writeJSON(GROUP_EXPAND_STORAGE_KEY, obj);
  }

  // ---------- view mode ----------

  /** @returns {"relaxed"|"compact"|"aggregate"} */
  function loadViewMode() {
    const saved = safeGet(VIEW_MODE_STORAGE_KEY);
    const enabled = getEnabledViewModes();
    if (saved && enabled.includes(saved)) {
      return saved;
    }
    return resolveDefaultViewMode();
  }

  /** @param {string} mode */
  function saveViewMode(mode) {
    if (!VIEW_MODES.includes(mode)) return;
    safeSet(VIEW_MODE_STORAGE_KEY, mode);
  }

  // ---------- grouping mode (grouped vs flat layout) ----------

  /** @returns {"grouped"|"flat"} */
  function loadGroupingMode() {
    const saved = safeGet(GROUPING_MODE_STORAGE_KEY);
    if (saved && GROUPING_MODES.includes(saved)) return saved;
    return resolveDefaultGroupingMode();
  }

  /** @param {"grouped"|"flat"} mode */
  function saveGroupingMode(mode) {
    if (!GROUPING_MODES.includes(mode)) return;
    safeSet(GROUPING_MODE_STORAGE_KEY, mode);
  }

  // ---------- Reports targetbar tab ----------

  /** @returns {"group"|"tag"|"flat"|null} */
  function loadReportsTargetbarTab() {
    const saved = safeGet(REPORTS_TARGETBAR_TAB_STORAGE_KEY);
    return ["group", "tag", "flat"].includes(saved) ? saved : null;
  }

  /** @param {"group"|"tag"|"flat"} mode */
  function saveReportsTargetbarTab(mode) {
    if (!["group", "tag", "flat"].includes(mode)) return;
    safeSet(REPORTS_TARGETBAR_TAB_STORAGE_KEY, mode);
  }


  function loadDrawerPinned(fallback = true) {
    const pinned = safeGet(DRAWER_PIN_KEY);
    if (pinned === null) {
      return fallback;
    }
    return pinned !== "0";
  }

  function saveDrawerPinned(pinned) {
    safeSet(DRAWER_PIN_KEY, pinned ? "1" : "0");
  }

  function loadViewPanelPinned(fallback = false) {
    const pinned = safeGet(VIEW_PANEL_PIN_STORAGE_KEY);
    if (pinned === null) {
      return fallback;
    }
    return pinned !== "0";
  }

  function saveViewPanelPinned(pinned) {
    safeSet(VIEW_PANEL_PIN_STORAGE_KEY, pinned ? "1" : "0");
  }

  const DEFAULT_DRAWER_WIDTH = 288;

  function loadDrawerWidth(fallback = DEFAULT_DRAWER_WIDTH) {
    let drawerWidth = Number(safeGet(DRAWER_WIDTH_KEY));
    if (!Number.isFinite(drawerWidth)) {
      drawerWidth = fallback;
    }
    return drawerWidth;
  }

  function saveDrawerWidth(drawerWidth) {
    if (!Number.isFinite(drawerWidth)) {
      drawerWidth = DEFAULT_DRAWER_WIDTH;
    }
    safeSet(DRAWER_WIDTH_KEY, String(drawerWidth));
  }



  // ---------- dashboard filter ----------

  /** @returns {object|null} null when nothing has been saved yet */
  function loadFilters() {
    // BUG FIX: this used to go through safeGet/safeSet directly, which
    // stores objects via implicit toString() -> "[object Object]" and
    // never round-trips. Use the JSON helpers, same as saveGroupExpand.
    return readJSON(FILTER_MODE_STORAGE_KEY, null);
  }

  /** @param {object} filters */
  function saveFilters(filters) {
    writeJSON(FILTER_MODE_STORAGE_KEY, filters);
  }
  // ---------- filter load mode (settings: restore last filter vs. always show all) ----------

  /** @returns {"last"|"all"|null} null = user hasn't chosen yet */
  function loadFilterLoadMode() {
    const saved = safeGet(FILTER_LOAD_MODE_STORAGE_KEY);
    return saved === FILTER_LOAD_MODE.LAST || saved === FILTER_LOAD_MODE.ALL
      ? saved
      : null;
  }

  /** @param {"last"|"all"} mode */
  function saveFilterLoadMode(mode) {
    if (mode !== FILTER_LOAD_MODE.LAST && mode !== FILTER_LOAD_MODE.ALL) return;
    safeSet(FILTER_LOAD_MODE_STORAGE_KEY, mode);
  }
  // ---------- admin table pagination ----------

  /** @param {number} [fallback] */
  function loadAdminEntityPageSize(fallback = DEFAULT_ADMIN_ENTITY_PAGE_SIZE) {
    const n = Number(safeGet(ADMIN_ENTITY_PAGE_SIZE_STORAGE_KEY));
    return ADMIN_PAGE_SIZES.includes(n) ? n : fallback;
  }

  /** @param {number} pageSize */
  function saveAdminEntityPageSize(pageSize) {
    const n = Number(pageSize);
    if (!ADMIN_PAGE_SIZES.includes(n)) return;
    safeSet(ADMIN_ENTITY_PAGE_SIZE_STORAGE_KEY, String(n));
  }

  /** @param {number} [fallback] */
  function loadAdminGroupPageSize(fallback = DEFAULT_ADMIN_GROUP_PAGE_SIZE) {
    const n = Number(safeGet(ADMIN_GROUP_PAGE_SIZE_STORAGE_KEY));
    return ADMIN_PAGE_SIZES.includes(n) ? n : fallback;
  }

  /** @param {number} pageSize */
  function saveAdminGroupPageSize(pageSize) {
    const n = Number(pageSize);
    if (!ADMIN_PAGE_SIZES.includes(n)) return;
    safeSet(ADMIN_GROUP_PAGE_SIZE_STORAGE_KEY, String(n));
  }

  /** @param {number} [fallback] */
  function loadAdminDataMgmtBackupsPageSize(fallback = DEFAULT_ADMIN_DATA_MGMT_PAGE_SIZE) {
    const n = Number(safeGet(ADMIN_DATA_MGMT_BACKUPS_PAGE_SIZE_STORAGE_KEY));
    return ADMIN_PAGE_SIZES.includes(n) ? n : fallback;
  }

  /** @param {number} pageSize */
  function saveAdminDataMgmtBackupsPageSize(pageSize) {
    const n = Number(pageSize);
    if (!ADMIN_PAGE_SIZES.includes(n)) return;
    safeSet(ADMIN_DATA_MGMT_BACKUPS_PAGE_SIZE_STORAGE_KEY, String(n));
  }

  /** @param {number} [fallback] */
  function loadAdminDataMgmtSeedsPageSize(fallback = DEFAULT_ADMIN_DATA_MGMT_PAGE_SIZE) {
    const n = Number(safeGet(ADMIN_DATA_MGMT_SEEDS_PAGE_SIZE_STORAGE_KEY));
    return ADMIN_PAGE_SIZES.includes(n) ? n : fallback;
  }

  /** @param {number} pageSize */
  function saveAdminDataMgmtSeedsPageSize(pageSize) {
    const n = Number(pageSize);
    if (!ADMIN_PAGE_SIZES.includes(n)) return;
    safeSet(ADMIN_DATA_MGMT_SEEDS_PAGE_SIZE_STORAGE_KEY, String(n));
  }

  /** @param {number} [fallback] */
  function loadAdminDataMgmtTasksPageSize(fallback = DEFAULT_ADMIN_DATA_MGMT_PAGE_SIZE) {
    const n = Number(safeGet(ADMIN_DATA_MGMT_TASKS_PAGE_SIZE_STORAGE_KEY));
    return ADMIN_PAGE_SIZES.includes(n) ? n : fallback;
  }

  /** @param {number} pageSize */
  function saveAdminDataMgmtTasksPageSize(pageSize) {
    const n = Number(pageSize);
    if (!ADMIN_PAGE_SIZES.includes(n)) return;
    safeSet(ADMIN_DATA_MGMT_TASKS_PAGE_SIZE_STORAGE_KEY, String(n));
  }

  /** @param {number} [fallback] */
  function loadAdminDataMgmtAuditPageSize(fallback = DEFAULT_ADMIN_DATA_MGMT_PAGE_SIZE) {
    const n = Number(safeGet(ADMIN_DATA_MGMT_AUDIT_PAGE_SIZE_STORAGE_KEY));
    return ADMIN_PAGE_SIZES.includes(n) ? n : fallback;
  }

  /** @param {number} pageSize */
  function saveAdminDataMgmtAuditPageSize(pageSize) {
    const n = Number(pageSize);
    if (!ADMIN_PAGE_SIZES.includes(n)) return;
    safeSet(ADMIN_DATA_MGMT_AUDIT_PAGE_SIZE_STORAGE_KEY, String(n));
  }

  // ---------- admin notification events ----------

  /** @returns {number} Retention days; 0 means purge all events. */
  function loadAdminNotificationEventsPurgeDays(fallback = 30) {
    const raw = safeGet(ADMIN_NOTIFICATION_EVENTS_PURGE_DAYS_STORAGE_KEY);
    if (raw == null || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
  }

  /** @param {number} days 0 means purge all events. */
  function saveAdminNotificationEventsPurgeDays(days) {
    const n = Number(days);
    if (!Number.isInteger(n) || n < 0) return;
    safeSet(ADMIN_NOTIFICATION_EVENTS_PURGE_DAYS_STORAGE_KEY, String(n));
  }

  // ---------- system information → logs ----------

  /**
   * @param {number} [fallback]
   * @returns {number} seconds in [SYSTEM_LOG_REFRESH_INTERVAL_MIN, SYSTEM_LOG_REFRESH_INTERVAL_MAX]
   */
  function loadSystemLogRefreshInterval(fallback = DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL) {
    const n = Number(safeGet(SYSTEM_LOG_REFRESH_INTERVAL_STORAGE_KEY));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(SYSTEM_LOG_REFRESH_INTERVAL_MIN, Math.min(SYSTEM_LOG_REFRESH_INTERVAL_MAX, Math.round(n)));
  }

  /** @param {number} seconds */
  /**
   * Reports chart legend toggles as a "0"/"1" string per chart kind
   * ("latency" | "availability"); anything else reads as "not stored", so a
   * stale or hand-edited value falls back to the defaults.
   */
  const LEGEND_MASK_RE = /^[01]{1,16}$/;
  function loadReportsLegendMask(kind) {
    const key = REPORTS_LEGEND_STORAGE_KEYS[kind];
    if (!key) return null;
    const raw = safeGet(key);
    return typeof raw === "string" && LEGEND_MASK_RE.test(raw) ? raw : null;
  }
  function saveReportsLegendMask(kind, mask) {
    const key = REPORTS_LEGEND_STORAGE_KEYS[kind];
    // Strings only: a number would silently lose leading zeros (011 -> 11).
    if (!key || typeof mask !== "string" || !LEGEND_MASK_RE.test(mask)) return;
    safeSet(key, mask);
  }
  function saveSystemLogRefreshInterval(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n)) return;
    const clamped = Math.max(
      SYSTEM_LOG_REFRESH_INTERVAL_MIN,
      Math.min(SYSTEM_LOG_REFRESH_INTERVAL_MAX, Math.round(n)),
    );
    safeSet(SYSTEM_LOG_REFRESH_INTERVAL_STORAGE_KEY, String(clamped));
  }

  // ---------- theme ----------

  /**
   * @param {string} [fallback]
   * @returns {string|null}
   */
  function loadTheme(fallback = null) {
    return safeGet(THEME_STORAGE_KEY) ?? fallback;
  }

  /** @param {string} theme */
  function saveTheme(theme) {
    if (theme == null || theme === "") return;
    safeSet(THEME_STORAGE_KEY, String(theme));
  }

  // ---------- status bar density preview width ----------
  //
  // Cross-page handoff: index.html/app.js measures the real
  // .status-container width and writes it here; admin.html/
  // settingsApp.js reads it back to seed StatusBarDensityControl's
  // preview, since the two are separate page loads with no shared
  // in-memory state. See STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY's doc
  // comment in constants.js.

  /**
   * @param {number|null} [fallback]
   * @returns {number|null}
   */
  function loadPreviewWidth(fallback = null) {
    const raw = safeGet(STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY);
    if (raw == null) return fallback;

    const n = Number(raw);

    // BUG FIX: localStorage always returns a string. Returning that
    // raw string here meant every caller downstream received e.g.
    // "423.5" instead of 423.5 — StatusBarDensityControl.
    // setPreviewWidth() guards on Number.isFinite(width), which is
    // false for a string, so the value was silently rejected every
    // time. Convert and validate here, once, at the source.
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  /**
   * @param {number} width
   */
  function savePreviewWidth(width) {
    const n = Number(width);

    // BUG FIX: the previous check `width == 0 || width == null` used
    // loose equality, which does NOT catch NaN (NaN == 0 and
    // NaN == null are both false) — a NaN could slip through and get
    // persisted as the literal string "NaN". Validate as a proper
    // finite positive number instead, and store an explicit string
    // (matching saveTheme's pattern) rather than relying on
    // setItem's implicit coercion.
    if (!Number.isFinite(n) || n <= 0) return;

    safeSet(STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY, String(n));
  }

  // ---------- bulk hydrate (used by store.init) ----------

  /**
   * Read all persisted UI preferences in one shot.
   * @returns {{
   *   cardOrder: string[],
   *   groupOrder: string[],
   *   groupExpand: Map<string, boolean>,
   *   mode: string,
   *   theme: string|null,
   *   previewWidth: number|null,
   * }}
   */
  function loadAll() {
    return {
      cardOrder: loadCardOrder(),
      groupOrder: loadGroupOrder(),
      groupExpand: loadGroupExpand(),
      mode: loadViewMode(),
      groupingMode: loadGroupingMode(),
      theme: loadTheme(),
      previewWidth: loadPreviewWidth(),
      filters: loadFilters(),
      filterLoadMode: loadFilterLoadMode(),
      drawerWidth: loadDrawerWidth(),
      drawerPinned: loadDrawerPinned(),
      adminEntityPageSize: loadAdminEntityPageSize(),
      adminGroupPageSize: loadAdminGroupPageSize(),
      adminDataMgmtBackupsPageSize: loadAdminDataMgmtBackupsPageSize(),
      adminDataMgmtSeedsPageSize: loadAdminDataMgmtSeedsPageSize(),
      adminDataMgmtTasksPageSize: loadAdminDataMgmtTasksPageSize(),
      adminDataMgmtAuditPageSize: loadAdminDataMgmtAuditPageSize(),
      systemLogRefreshInterval: loadSystemLogRefreshInterval(),
    };
  }



  return {
    loadCardOrder,
    saveCardOrder,
    loadGroupOrder,
    saveGroupOrder,
    loadGroupExpand,
    saveGroupExpand,
    loadViewMode,
    saveViewMode,
    loadGroupingMode,
    saveGroupingMode,
    loadReportsTargetbarTab,
    saveReportsTargetbarTab,
    loadTheme,
    saveTheme,
    loadPreviewWidth,
    savePreviewWidth,
    loadAll,

    loadFilters,
    saveFilters,
    loadFilterLoadMode,
    saveFilterLoadMode,

    loadDrawerPinned,
    saveDrawerPinned,
    loadViewPanelPinned,
    saveViewPanelPinned,
    loadDrawerWidth,
    saveDrawerWidth,
    loadAdminEntityPageSize,
    saveAdminEntityPageSize,
    loadAdminGroupPageSize,
    saveAdminGroupPageSize,
    loadAdminDataMgmtBackupsPageSize,
    saveAdminDataMgmtBackupsPageSize,
    loadAdminDataMgmtSeedsPageSize,
    saveAdminDataMgmtSeedsPageSize,
    loadAdminNotificationEventsPurgeDays,
    saveAdminNotificationEventsPurgeDays,
    loadAdminDataMgmtTasksPageSize,
    saveAdminDataMgmtTasksPageSize,
    loadAdminDataMgmtAuditPageSize,
    saveAdminDataMgmtAuditPageSize,
    loadSystemLogRefreshInterval,
    saveSystemLogRefreshInterval,
    loadReportsLegendMask,
    saveReportsLegendMask,

    /** exposed for tests */
    _storage: store,
    _keys: {
      CARD_ORDER_STORAGE_KEY,
      GROUP_ORDER_STORAGE_KEY,
      GROUP_EXPAND_STORAGE_KEY,
      VIEW_MODE_STORAGE_KEY,
      FILTER_MODE_STORAGE_KEY,
      FILTER_LOAD_MODE_STORAGE_KEY,
      THEME_STORAGE_KEY,
      STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY,
      REPORTS_TARGETBAR_TAB_STORAGE_KEY,
      DRAWER_PIN_KEY,
      DRAWER_WIDTH_KEY,
      ADMIN_ENTITY_PAGE_SIZE_STORAGE_KEY,
      ADMIN_GROUP_PAGE_SIZE_STORAGE_KEY,
      ADMIN_DATA_MGMT_BACKUPS_PAGE_SIZE_STORAGE_KEY,
      ADMIN_DATA_MGMT_TASKS_PAGE_SIZE_STORAGE_KEY,
      ADMIN_DATA_MGMT_AUDIT_PAGE_SIZE_STORAGE_KEY,
      ADMIN_NOTIFICATION_EVENTS_PURGE_DAYS_STORAGE_KEY,
      SYSTEM_LOG_REFRESH_INTERVAL_STORAGE_KEY,
      REPORTS_LEGEND_STORAGE_KEYS,
      DEFAULT_ADMIN_ENTITY_PAGE_SIZE,
      DEFAULT_ADMIN_GROUP_PAGE_SIZE,
      ADMIN_PAGE_SIZES,
    },
  };
}

/** Convenience default instance (browser) */
export const persistence = createPersistence();