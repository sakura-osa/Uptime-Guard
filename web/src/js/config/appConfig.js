/**
 * Runtime app UI config: code defaults + bootstrap/config.json + GET /api/v1/config/public (ui).
 * Keep this free of icon helpers and domain enums — those live in constants/utils.
 */

/** Built-in defaults when config.json omits a key */
export const APP_CONFIG_DEFAULTS = Object.freeze({
  show_group_icon: true,
  show_target_icon: true,

  enable_multi_mode: true,
  enable_relaxed_mode: true,
  enable_compact_mode: true,
  enable_aggregate_mode: true,

  default_view_mode: "aggregate",
  group_default_expanded: true,
  default_max_blocks: 36,
  frontend_blocks_compress_enabled: true,
  default_max_age_minutes: 0,
  compact_show_statusbar: true,
  /** Discrete chips (false) vs merge consecutive same-status runs (true). Status bar L&F only. */
  status_bar_merge_same_status: false,
  drag_click_guard_ms: 300,

  show_latency_sparkline: true,
  latency_sparkline_default_expanded: false,
  /** Collapsed control: false = chevron only (default); true = full “Latency Nms avg” text */
  latency_sparkline_show_label: false,

  api_base_url: "http://localhost:8097",
  // apply last used filters or not. default is last
  filter_mode: "last",
  // "grouped" shows entities under group headers; "flat" lists
  // every entity in one list with no grouping. See views/FlatView.js.
  default_grouping_mode: "flat",
  // Reports targetbar tab: "default" always opens Group; "last" restores the last selected tab.
  report_targetbar_tab: "last",
});

/**
 * @param {object|null|undefined} raw - parsed config.json / window.APP_CONFIG
 * @returns {object}
 */
export function mergeAppConfig(raw) {
  const src0 = raw && typeof raw === "object" ? raw : {};
  // Flatten public API shape: { ui: { ... }, scheduler: {...} }
  const src = { ...src0 };
  if (src0.ui && typeof src0.ui === "object") {
    const u = src0.ui;
    if (u.light_theme != null) src.light_theme = u.light_theme;
    if (u.dark_theme != null) src.dark_theme = u.dark_theme;
    if (u.default_theme != null) src.default_theme = u.default_theme;
    if (u.show_group_icon != null) src.show_group_icon = u.show_group_icon;
    if (u.show_target_icon != null) src.show_target_icon = u.show_target_icon;
    if (u.enable_multi_mode != null) src.enable_multi_mode = u.enable_multi_mode;
    if (u.enable_relaxed_mode != null) src.enable_relaxed_mode = u.enable_relaxed_mode;
    if (u.enable_compact_mode != null) src.enable_compact_mode = u.enable_compact_mode;
    if (u.enable_aggregate_mode != null) src.enable_aggregate_mode = u.enable_aggregate_mode;
    if (u.default_view_mode != null) src.default_view_mode = u.default_view_mode;
    if (u.group_default_expanded != null) src.group_default_expanded = u.group_default_expanded;
    if (u.default_max_blocks != null) src.default_max_blocks = u.default_max_blocks;
    if (u.blocks_compress_enabled != null) src.frontend_blocks_compress_enabled = u.blocks_compress_enabled;
    if (u.drag_click_guard_ms != null) src.drag_click_guard_ms = u.drag_click_guard_ms;
    if (u.filter_mode != null) src.filter_mode = u.filter_mode;
    if (u.default_grouping_mode != null) src.default_grouping_mode = u.default_grouping_mode;
    if (u.report_targetbar_tab != null) src.report_targetbar_tab = u.report_targetbar_tab;
    if (u.compact_show_statusbar != null) src.compact_show_statusbar = u.compact_show_statusbar;
    if (u.status_bar_merge_same_status != null) src.status_bar_merge_same_status = u.status_bar_merge_same_status;
    if (u.latency && typeof u.latency === "object") {
      if (u.latency.show_sparkline != null) src.show_latency_sparkline = u.latency.show_sparkline;
      if (u.latency.default_expanded != null)
        src.latency_sparkline_default_expanded = u.latency.default_expanded;
      if (u.latency.show_label != null) src.latency_sparkline_show_label = u.latency.show_label;
    }
  }
  const bool = (v, d) => {
    if (v === true || v === false) return v;
    if (v === "true" || v === 1 || v === "1") return true;
    if (v === "false" || v === 0 || v === "0") return false;
    return d;
  };
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const str = (v, d) => {
    if (v == null || v === "") return d;
    return String(v);
  };

  return {
    ...src,
    show_group_icon: bool(src.show_group_icon, APP_CONFIG_DEFAULTS.show_group_icon),
    show_target_icon: bool(src.show_target_icon, APP_CONFIG_DEFAULTS.show_target_icon),
    enable_multi_mode: bool(src.enable_multi_mode, APP_CONFIG_DEFAULTS.enable_multi_mode),
    enable_relaxed_mode: bool(src.enable_relaxed_mode, APP_CONFIG_DEFAULTS.enable_relaxed_mode),
    enable_compact_mode: bool(src.enable_compact_mode, APP_CONFIG_DEFAULTS.enable_compact_mode),
    enable_aggregate_mode: bool(
      src.enable_aggregate_mode,
      APP_CONFIG_DEFAULTS.enable_aggregate_mode
    ),
    default_view_mode: str(src.default_view_mode, APP_CONFIG_DEFAULTS.default_view_mode),
    group_default_expanded: bool(
      src.group_default_expanded,
      APP_CONFIG_DEFAULTS.group_default_expanded
    ),
    default_max_blocks: num(src.default_max_blocks, APP_CONFIG_DEFAULTS.default_max_blocks),
    frontend_blocks_compress_enabled: bool(
      src.frontend_blocks_compress_enabled,
      APP_CONFIG_DEFAULTS.frontend_blocks_compress_enabled
    ),
    default_max_age_minutes: num(
      src.default_max_age_minutes,
      APP_CONFIG_DEFAULTS.default_max_age_minutes
    ),
    compact_show_statusbar: bool(
      src.compact_show_statusbar,
      APP_CONFIG_DEFAULTS.compact_show_statusbar
    ),
    status_bar_merge_same_status: bool(
      src.status_bar_merge_same_status,
      APP_CONFIG_DEFAULTS.status_bar_merge_same_status
    ),
    drag_click_guard_ms: num(
      src.drag_click_guard_ms,
      APP_CONFIG_DEFAULTS.drag_click_guard_ms
    ),
    show_latency_sparkline: bool(
      src.show_latency_sparkline,
      APP_CONFIG_DEFAULTS.show_latency_sparkline
    ),
    latency_sparkline_default_expanded: bool(
      src.latency_sparkline_default_expanded,
      APP_CONFIG_DEFAULTS.latency_sparkline_default_expanded
    ),
    latency_sparkline_show_label: bool(
      src.latency_sparkline_show_label,
      APP_CONFIG_DEFAULTS.latency_sparkline_show_label
    ),
    api_base_url: str(src.api_base_url, APP_CONFIG_DEFAULTS.api_base_url),
    filter_mode: str(src.filter_mode, APP_CONFIG_DEFAULTS.filter_mode),
    default_grouping_mode: str(
      src.default_grouping_mode,
      APP_CONFIG_DEFAULTS.default_grouping_mode
    ),
    report_targetbar_tab: ["default", "last"].includes(src.report_targetbar_tab)
      ? src.report_targetbar_tab
      : APP_CONFIG_DEFAULTS.report_targetbar_tab,
  };
}

/**
 * Enabled view modes from flags (order preserved).
 * @param {object} [cfg]
 * @returns {string[]}
 */
export function getEnabledViewModes(cfg) {
  const c = cfg || getAppConfig();
  const modes = [];
  if (c.enable_relaxed_mode) modes.push("relaxed");
  if (c.enable_compact_mode) modes.push("compact");
  if (c.enable_aggregate_mode) modes.push("aggregate");
  // Fail-safe: at least one mode
  if (!modes.length) modes.push("aggregate");
  return modes;
}

/**
 * @param {object} [cfg]
 * @returns {string}
 */
export function resolveDefaultViewMode(cfg) {
  const c = cfg || getAppConfig();
  const enabled = getEnabledViewModes(c);
  const preferred = c.default_view_mode || "aggregate";
  if (enabled.includes(preferred)) return preferred;
  return enabled[0];
}

/**
 * @param {object} [cfg]
 * @returns {"grouped"|"flat"}
 */
export function resolveDefaultGroupingMode(cfg) {
  const c = cfg || getAppConfig();
  return c.default_grouping_mode === "flat" ? "flat" : "grouped";
}

/** @type {object} */
let _runtime = mergeAppConfig(
  typeof window !== "undefined" ? window.APP_CONFIG : null
);

/**
 * Apply config.json payload (call once after configPromise resolves).
 * @param {object} raw
 * @returns {object}
 */
export function setAppConfig(raw) {
  _runtime = mergeAppConfig(raw);
  if (typeof window !== "undefined") {
    window.APP_CONFIG = { ...(window.APP_CONFIG || {}), ..._runtime };
  }
  return _runtime;
}

/** @returns {object} */
export function getAppConfig() {
  if (typeof window !== "undefined" && window.APP_CONFIG) {
    // Keep in sync if something else wrote APP_CONFIG
    return mergeAppConfig({ ..._runtime, ...window.APP_CONFIG });
  }
  return _runtime;
}


/**
 * Merge GET /api/v1/config/public into runtime (non-fatal on failure).
 * @param {(path: string, init?: object) => Promise<object>} getJson - thin GET helper
 */
export async function loadRuntimeConfigFromApi(getJson) {
  if (typeof getJson !== "function") return getAppConfig();
  try {
    const pub = await getJson("/api/v1/config/public");
    if (pub && typeof pub === "object") {
      return setAppConfig({ ...getAppConfig(), ...pub });
    }
  } catch (e) {
    console.warn("[appConfig] public config unavailable:", e?.message || e);
  }
  return getAppConfig();
}
