/**
 * constants.js
 * Status codes.
 *
 * Single source of truth for status identity.
 */
import { t, N_ } from "../i18n.js";

export const STATUS = Object.freeze({
  ABNORMAL: 0,
  NORMAL: 1,
  MAINTENANCE: 2,
  DND: 3,
  CHANGE_DETECTED: 4,
  PAUSED: 5,
  MUTED: 6,
  UNKNOWN: 7,
});

/**
 * Status display labels.
 *
 * Keyed by STATUS values.
 */
export const STATUS_LABEL = Object.freeze({
  [STATUS.ABNORMAL]: "Abnormal",
  [STATUS.NORMAL]: "Normal",
  [STATUS.MAINTENANCE]: "Maintenance",
  [STATUS.DND]: "Do Not Disturb",
  [STATUS.CHANGE_DETECTED]: "Change Detected",
  [STATUS.PAUSED]: "Paused",
  [STATUS.MUTED]: "Muted",
  [STATUS.UNKNOWN]: "Unknown",
});

/**
 * Status priority.
 *
 * Higher in the list = higher priority.
 *
 * Used when multiple statuses compete for a visual block.
 */
export const STATUS_PRIORITY = Object.freeze([
  STATUS.CHANGE_DETECTED,
  STATUS.ABNORMAL,
  STATUS.MAINTENANCE,
  STATUS.PAUSED,
  STATUS.MUTED,
  STATUS.DND,
]);


/**
 * Statuses considered abnormal for dashboard KPI.
 *
 * CHANGE_DETECTED is intentionally excluded:
 * it is a separate status and has its own KPI.
 *
 * UNKNOWN is also excluded.
 */
export const ABNORMAL_STATUSES = new Set([
  STATUS.ABNORMAL,
]);

/**
 * Statuses in the Attention smart composite filter (dashboard "Attention" tab).
 * Abnormal + Change Detected only; Paused/Muted stay on stats cards.
 * @see design/Filters&Search Bar Refactory Design.md
 */
export const ATTENTION_STATUSES = Object.freeze([
  STATUS.ABNORMAL,
  STATUS.CHANGE_DETECTED,
]);

/**
 * Statuses included in uptime calculation.
 *
 * These statuses contribute to the uptime denominator.
 *
 * Change this set when the business definition of uptime changes.
 */
export const UPTIME_STATUS_INCLUDED = new Set([
  STATUS.NORMAL,
  STATUS.ABNORMAL,
  // STATUS.MUTED,
  // STATUS.CHANGE_DETECTED,
]);

/**
 * Statuses do not show tooltips in the status bar.
 *
 * These statuses are considered "unimportant" for the user.
 * They are not shown in the status bar tooltip.
 */
export const STATUS_NO_TOOLTIP = new Set([
  // STATUS.MAINTENANCE,
  // STATUS.NORMAL,
]);


/**
 * Statuses considered successful for uptime calculation.
 *
 * These statuses contribute to the uptime numerator.
 *
 * A status should normally also exist in UPTIME_STATUS_INCLUDED.
 */
export const UPTIME_STATUS_SUCCESS = new Set([
  STATUS.NORMAL,
  // STATUS.MUTED,
  // STATUS.CHANGE_DETECTED,
]);

export const HEALTH_OK_STATUSES = new Set([
  STATUS.NORMAL,
  STATUS.MUTED,
  STATUS.CHANGE_DETECTED,
]);

export const HEALTH_EXCLUDED_STATUSES = new Set([
  STATUS.UNKNOWN,
  STATUS.MAINTENANCE,
  STATUS.PAUSED,
  STATUS.DND,
]);

// default group_id for those targets belong to no group.
export const DEFAULT_NON_GROUP_ID = 1000;

export const GROUP_DEFAULT_EXPANDED = true;
export const GROUP_EXPAND_STORAGE_KEY = "UG_GroupExpand";
export const GROUP_ORDER_STORAGE_KEY = "UG_GroupOrder";
export const CARD_ORDER_STORAGE_KEY = "UG_CardOrder";
export const VIEW_MODE_STORAGE_KEY = "UG_CurrentViewMode";
export const FILTER_MODE_STORAGE_KEY = "UG_CurrentFilter";
export const THEME_STORAGE_KEY = "UG_Theme";
/** @deprecated legacy mode cache — kept only for one-time migration, see events/theme.js */
export const THEME_MODE_STORAGE_KEY = "UG_ThemeMode";
/** @deprecated legacy explicit-override flag — kept only for one-time migration */
export const THEME_MODE_EXPLICIT_STORAGE_KEY = "UG_ThemeModeExplicit";
/** "light" | "dark" | "system" | "auto" — user's personal theme choice, or unset (follow site default) */
export const THEME_SELECTION_STORAGE_KEY = "UG_ThemeSelection";

/**
 * The selection the theme trigger icon last showed (the user's choice, else the site default). Read by the inline
 * <head> script so the next page load paints the right icon before any JS runs.
 */
export const THEME_EFFECTIVE_STORAGE_KEY = "UG_ThemeEffective";

/** Update-check toast state (browser-local only; policy lives in ui.update_check on the server). */
export const UPDATE_TOAST_DISMISSED_KEY = "UG_UpdateToastDismissed";
export const UPDATE_REMIND_AFTER_KEY = "UG_UpdateRemindAfter";
export const UPDATE_TOAST_SHOWN_KEY = "UG_UpdateToastShownWindow";
/** Optional short client mirror of server latest release for fast footer paint. */
export const UPDATE_LATEST_CACHE_KEY = "UG_LatestRelease";

// filter mode
export const FILTER_LOAD_MODE_STORAGE_KEY = "UG_FilterLoadMode";

// Reports Target Drawer
export const DRAWER_PIN_KEY = "UG_Reports_Targets_Pinned";

/** Dashboard View controls panel pin (keep segment panel open). */
export const VIEW_PANEL_PIN_STORAGE_KEY = "UG_ViewPanelPinned";
export const DRAWER_WIDTH_KEY = "UG_Reports_Targets_Width";

// Admin table pagination
export const DEFAULT_ADMIN_ENTITY_PAGE_SIZE = 25;
export const DEFAULT_ADMIN_GROUP_PAGE_SIZE = 25;
export const DEFAULT_ADMIN_DATA_MGMT_PAGE_SIZE = 25;
export const ADMIN_PAGE_SIZES = Object.freeze([10, 25, 50, 100, 200]);
export const ADMIN_ENTITY_PAGE_SIZE_STORAGE_KEY = "UG_Admin_Targets_PageSize";
export const ADMIN_GROUP_PAGE_SIZE_STORAGE_KEY = "UG_Admin_Groups_PageSize";
export const ADMIN_DATA_MGMT_BACKUPS_PAGE_SIZE_STORAGE_KEY = "UG_Admin_DataMgmt_Backups_PageSize";
export const ADMIN_DATA_MGMT_SEEDS_PAGE_SIZE_STORAGE_KEY = "UG_Admin_DataMgmt_Seeds_PageSize";
export const ADMIN_NOTIFICATION_EVENTS_PURGE_DAYS_STORAGE_KEY = "UG_Admin_Events_PurgeDays";
export const ADMIN_DATA_MGMT_TASKS_PAGE_SIZE_STORAGE_KEY = "UG_Admin_DataMgmt_Tasks_PageSize";
export const ADMIN_DATA_MGMT_AUDIT_PAGE_SIZE_STORAGE_KEY = "UG_Admin_DataMgmt_Audit_PageSize";

// System Information → Logs tab
/** Default auto-refresh interval for the live log viewer (seconds). */
export const DEFAULT_SYSTEM_LOG_REFRESH_INTERVAL = 5;
/** Allowed range for the log viewer refresh interval (seconds). */
export const SYSTEM_LOG_REFRESH_INTERVAL_MIN = 1;
export const SYSTEM_LOG_REFRESH_INTERVAL_MAX = 300;
export const SYSTEM_LOG_REFRESH_INTERVAL_STORAGE_KEY = "UG_System_Log_RefreshInterval";
// Reports charts: remembered legend toggles, one bitmask string per chart
// (format and key order: reports/reportsLegendMask.js).
export const REPORTS_LEGEND_STORAGE_KEYS = Object.freeze({
  latency: "UG_Reports_LegendLatency",
  availability: "UG_Reports_LegendAvailability",
});

export const SYSTEM_LOG_MAX_ITEMS = 8000;
export const SYSTEM_LOG_PAGE_SIZE = 500;

export const FILTER_LOAD_MODE = {
  LAST: "last",
  ALL: "all",
};

export const DEFAULT_FILTER_LOAD_MODE = FILTER_LOAD_MODE.LAST;

/** Valid view modes */
export const VIEW_MODES = Object.freeze(["relaxed", "compact", "aggregate"]);

/**
 * Grouping (layout) mode — orthogonal to VIEW_MODES: whether the
 * dashboard shows entities under their group headers, or as one flat
 * list with no grouping at all. See views/FlatView.js and
 * config/appConfig.js's resolveDefaultGroupingMode().
 */
export const GROUPING_MODE_STORAGE_KEY = "UG_GroupingMode";
export const REPORTS_TARGETBAR_TAB_STORAGE_KEY = "UG_Reports_Targets_Tab";
export const GROUPING_MODES = Object.freeze(["grouped", "flat"]);
export const DEFAULT_GROUPING_MODE = "grouped";

/** Default API base when config is not yet loaded */
export const DEFAULT_API_BASE = "http://localhost:8097";

/** Entity check_type values (server default HTTP) */
export const CHECK_TYPES = Object.freeze([
  "HTTP",
  "HTTP_TIMESTAMP",
  "HTTP_PROXY",
  "CONTENT_MATCH",
  "CHANGE_DETECTION",
  // P0–P2
  "HTTP_STATUS",
  "HTTP_LATENCY",
  "HTTP_HEADER",
  "TCP_PORT",
  "TLS_CERT",
  "DNS",
  "PING",
  "DOCKER",
  "POSTGRESQL",
  "REDIS",
]);

/**
 * User-facing CheckType names.
 *
 * Keep CHECK_TYPES and all persisted/API values as backend enum strings. This
 * map is presentation-only; callers must never use its values in business
 * comparisons, API payloads, or persisted settings.
 */
export const CHECK_TYPE_LABELS = Object.freeze({
  HTTP: "HTTP(S) Check",
  HTTP_TIMESTAMP: "HTTP Timestamp",
  HTTP_PROXY: "HTTP Proxy",
  CONTENT_MATCH: "Content Match",
  CHANGE_DETECTION: "Change Detection",
  HTTP_STATUS: "HTTP Status Code",
  HTTP_LATENCY: "HTTP Latency",
  HTTP_HEADER: "HTTP Header",
  TCP_PORT: "TCP Port",
  TLS_CERT: "TLS Certificate",
  DNS: "DNS Lookup",
  PING: "ICMP Echo Check",
  DOCKER: "Docker Container",
  POSTGRESQL: "PostgreSQL Database",
  REDIS: "Redis Database",
});

/** Return the localized display name without changing the enum identity. */
export function getCheckTypeLabel(checkType) {
  const value = String(checkType ?? "");
  const key = CHECK_TYPE_LABELS[value];
  return key ? t(key) : value;
}

/**
 * check_type values that show the criteria / criteria_type fields.
 * New probe types store rules as criteria JSON (optional criteria_type hint).
 */
export const CRITERIA_TYPE_CHECK = Object.freeze(
  new Set([
    "CONTENT_MATCH",
    "CHANGE_DETECTION",
    "HTTP_STATUS",
    "HTTP_LATENCY",
    "HTTP_HEADER",
    "TCP_PORT",
    "TLS_CERT",
    "DNS",
    // Optional JSON only (no criteria_type). Empty criteria → backend defaults.
    "PING",
    "POSTGRESQL",
    "REDIS",
  ])
);

/**
 * Allowed criteria_type values.
 * Keep in sync with backend app.enums.criteria_type.CriteriaType.
 */
export const CRITERIA_TYPES = Object.freeze([
  "KEYWORDS",
  "REGEX",
  "XPATH",
  "JSON",
  "RESPONSE_CODE",
  "TIMESTAMP",
  "HEADER",
  "LATENCY",
  "TLS",
  "DNS",
  "TCP",
]);

/**
 * Which criteria_type values may appear for a given check_type.
 * Empty / missing → hide the criteria_type select (criteria JSON may still show).
 * Keep CONTENT_MATCH multi-choice; probe types map 1:1 when a type is shown.
 */
export const CHECK_TYPE_CRITERIA_TYPES = Object.freeze({
  CONTENT_MATCH: ["KEYWORDS", "REGEX", "XPATH", "JSON"],
  CHANGE_DETECTION: ["JSON", "KEYWORDS", "REGEX", "XPATH"],
  HTTP_STATUS: ["RESPONSE_CODE"],
  HTTP_LATENCY: ["LATENCY"],
  HTTP_HEADER: ["HEADER"],
  HTTP_TIMESTAMP: ["TIMESTAMP"],
  TCP_PORT: ["TCP"],
  TLS_CERT: ["TLS"],
  DNS: ["DNS"],
  // PING / POSTGRESQL / REDIS / DOCKER: no criteria_type dropdown
});

/**
 * Short labels + colors for dashboard type pills (AggregateRow).
 *
 * `desc` must stay in lockstep with backend
 * `app/enums/check_type.py` → CHECK_TYPE_DESCRIPTIONS.
 * The English string is both the catalogue key (i18n) and the
 * source-of-truth copy; `t(desc)` yields the translated line.
 * When adding a CheckType: update the backend enum + descriptions
 * first (tests enforce completeness), then mirror the description,
 * CHECK_TYPES value, and CHECK_TYPE_LABELS entry in the frontend.
 */
export const CHECK_TYPE_BADGE = Object.freeze({
  HTTP: {
    color: "bg-success/40",
    label: "H",
    desc: t("URL is reachable over HTTP(S)"),
  },
  HTTP_TIMESTAMP: {
    color: "bg-info/40",
    label: "S",
    desc: t("Timestamp in the response is not older than max age"),
  },
  HTTP_PROXY: {
    color: "bg-secondary/40",
    label: "P",
    desc: t("A configured proxy can reach its test target"),
  },
  CONTENT_MATCH: {
    color: "bg-primary/40",
    label: "C",
    desc: t("Response body matches keywords / regex / XPath rules"),
  },
  CHANGE_DETECTION: {
    color: "bg-warning/40",
    label: "D",
    desc: t("Extracted value changed since the last check"),
  },
  HTTP_STATUS: {
    color: "bg-success/50",
    label: "HS",
    desc: t("Response status code is within the expected set"),
  },
  HTTP_LATENCY: {
    color: "bg-accent/40",
    label: "L",
    desc: t("Response time is within the max_ms threshold"),
  },
  HTTP_HEADER: {
    color: "bg-primary/50",
    label: "Hdr",
    desc: t("Response headers satisfy the configured rules"),
  },
  TCP_PORT: {
    color: "bg-neutral/50",
    label: "TCP",
    desc: t("TCP port accepts connections"),
  },
  TLS_CERT: {
    color: "bg-info/50",
    label: "TLS",
    desc: t("TLS certificate is valid and not close to expiry"),
  },
  DNS: {
    color: "bg-secondary/50",
    label: "DNS",
    desc: t("Hostname resolves (optionally to the expected records)"),
  },
  PING: {
    color: "bg-success/40",
    label: "P",
    desc: t("Host responds to ICMP echo (ping)"),
  },
  DOCKER: {
    color: "bg-info/40",
    label: "DK",
    desc: t("Docker container is running on a configured host"),
  },
  POSTGRESQL: {
    color: "bg-primary/40",
    label: "PQ",
    desc: t("PostgreSQL accepts the connection and optional query"),
  },
  REDIS: {
    color: "bg-error/40",
    label: "RD",
    desc: t("Redis accepts the connection (PING)"),
  },
});



/**
 * Default criteria JSON examples for Admin form placeholders.
 */
export const CHECK_TYPE_CRITERIA_PLACEHOLDER = Object.freeze({
  CONTENT_MATCH: '[{"keywords":["ok","ready"],"mode":"all"}]  or  {"keyword":"ok"}',
  CHANGE_DETECTION: '[{"jsonpath":"$.tag_name","index":0,"transform":["trim","remove_prefix:v"]}]',
  HTTP_STATUS: '{"ok_codes":[200,204]}  or  {"ok_range":[200,299]}',
  HTTP_LATENCY: '{"max_ms":500}',
  HTTP_HEADER: '{"headers":[{"name":"Content-Type","contains":"json"}]}',
  TCP_PORT: '{"timeout":5}',
  TLS_CERT: '{"warn_days":14,"critical_days":3}',
  DNS: '{"record":"A","expect":["1.2.3.4"]}',
  PING: '{"packet_size":56,"timeout":2,"count":1}',
  DOCKER: '{"docker_host_id":"local","expect_running":true}',
  POSTGRESQL: '{"query":"SELECT 1","timeout":5}',
  REDIS: '{"timeout":5}',
});

/** Suggested criteria_type when selecting a check_type (optional). */
export const CHECK_TYPE_DEFAULT_CRITERIA_TYPE = Object.freeze({
  CONTENT_MATCH: "KEYWORDS",
  CHANGE_DETECTION: "JSON",
  HTTP_STATUS: "RESPONSE_CODE",
  HTTP_LATENCY: "LATENCY",
  HTTP_HEADER: "HEADER",
  HTTP_TIMESTAMP: "TIMESTAMP",
  TCP_PORT: "TCP",
  TLS_CERT: "TLS",
  DNS: "DNS",
});

/**
 * check_type values that show max_age_minutes.
 */
export const MAX_AGE_CHECK_TYPES = Object.freeze(new Set(["HTTP_TIMESTAMP"]));

/** Default max_age_minutes for HTTP_TIMESTAMP */
export const DEFAULT_MAX_AGE_MINUTES = 0;

/**
 * Entity.proxy_mode values — whether/how a target's checks use a proxy.
 * Keep in sync with backend app.enums.proxy_mode.ProxyMode.
 */
export const PROXY_MODES = Object.freeze(["off", "default", "custom"]);

export const PROXY_MODE_LABEL = Object.freeze({
  off: "No proxy",
  default: "Default proxy",
  custom: "Selected proxy",
});

/**
 * check_type values a configured proxy actually affects (the checkers
 * that make their own outbound aiohttp request). TCP_PORT / DNS / TLS_CERT
 * probe via raw sockets/DNS, which have no proxy concept in this codebase.
 */
export const PROXY_CAPABLE_CHECK_TYPES = Object.freeze(
  new Set([
    "HTTP",
    "HTTP_STATUS",
    "HTTP_LATENCY",
    "HTTP_HEADER",
    "HTTP_TIMESTAMP",
    "CONTENT_MATCH",
    "CHANGE_DETECTION",
    "TLS_CERT",
  ])
);

export const ENTITY_CONTROLS = Object.freeze({
  /** API field: true = probes allowed */
  CHECK_ENABLED: "check_enabled",
  /** API field: true = notifications allowed */
  NOTIFY_ENABLED: "notify_enabled",
});

export const LIGHT_THEMES = Object.freeze([
  "light",
  "cupcake",
  "bumblebee",
  "emerald",
  "corporate",
  "retro",
  "cyberpunk",
  "valentine",
  "garden",
  "aqua",
  "pastel",
  "fantasy",
  "wireframe",
  "lemonade",
  "winter",
  "nord",
  "caramellatte",
  "silk",
]);

export const DARK_THEMES = Object.freeze([
  "dark",
  "synthwave",
  "halloween",
  "forest",
  "black",
  "luxury",
  "dracula",
  "business",
  "night",
  "coffee",
  "dim",
  "sunset",
]);

// Auto mode has no geolocation to compute a real sunrise/sunset, so it
// approximates "day" as this local (browser-timezone) hour range.
export const AUTO_DAY_START_HOUR = 6;
export const AUTO_NIGHT_START_HOUR = 18;

export const STATUS_BAR_USE_NEW = true;
export const USE_NEW_STATUS_BLOCKS_API = true;

/**
 * Aggregate dense-row name-slot actions (info / edit / report).
 *
 * false (default): collapse to "⋯"; expand to real controls on
 *   whole-row hover or focus-within.
 * true: always show the real controls (no "⋯" affordance).
 */
export const AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE = false;

/**
 * Aggregate mobile card corner/meta actions (edit / info / report + controls).
 * Same semantics as AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE.
 */
export const AGGREGATE_CARD_ACTIONS_ALWAYS_VISIBLE = false;

/**
 * Compact card corner actions visibility.
 */
export const COMPACT_CARD_ACTIONS_ALWAYS_VISIBLE = false;

/**
 * Relaxed card corner actions visibility.
 */
export const RELAXED_CARD_ACTIONS_ALWAYS_VISIBLE = false;

/**
 * Status bar look: consecutive same-status runs.
 *
 * false (default): discrete chips (one visual cell per allocated slot).
 * true: merge consecutive same-status spans into one segment (single tooltip).
 *
 * Runtime setting ui.status_bar_merge_same_status overrides this fallback
 * when passed as createStatusBar({ mergeBlocks }).
 * Look-and-feel only — does not change aggregation, APIs, or other UI.
 */
export const STATUS_BAR_MERGE_SAME_STATUS = false;



/**
 * Default status bar density config.
 * Mirrors AppConfig.statusBarDensity shape stored in PostgreSQL.
 */
export const DEFAULT_CONFIG = {
  minBlocks: 12,
  maxBlocks: 72,
  footprintPx: 7,
};

export const LIMITS = {
  minBlocks: {
    min: 1,
    max: 1000,
  },

  maxBlocks: {
    min: 2,
    max: 2000,
  },

  footprintPx: {
    min: 1,
    max: 32,
  },
};

export const DEFAULT_DEBOUNCE_MS = 400;


/*
 * ------------------------------------------------------------
 * Status bar preview width policy
 * ------------------------------------------------------------
 *
 * Determines which real .status-container width is used by
 * StatusBarDensityControl when multiple status bars exist.
 *
 * Supported:
 *
 *   "median"  - median width
 *   "min"     - smallest width
 *   "average" - arithmetic mean
 *
 * Median is intentionally the default because it is less affected
 * by one unusually narrow or unusually wide status container.
 */

export const STATUS_BAR_PREVIEW_WIDTH_POLICY = {
  MEDIAN: "median",
  MIN: "min",
  AVERAGE: "average",
};

export const DEFAULT_STATUS_BAR_PREVIEW_WIDTH_POLICY =
  STATUS_BAR_PREVIEW_WIDTH_POLICY.MEDIAN;

export const STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY = "UG_StatusbarPreviewWidth";

/**
 * Per-check-type rules for pulling the important, structured bits out of
 * a block's free-text `message` field (see utils/blockDetails.js's
 * extractBlockDetails()). Each rule:
 *   - key:   stable identifier (unused for display, handy for tests)
 *   - label: shown before the value, e.g. "Cert expires: <value>"
 *   - regex: run against the raw message; capture group 1 is the value
 *            (falls back to the full match if there's no group)
 *   - format(raw, match): optional — post-process the captured text
 *            (e.g. round a number, reword a phrase)
 *
 * These are best-effort patterns based on common phrasing and WILL need
 * tuning to match your backend's actual message strings — treat them as
 * a starting point, not a guarantee. A rule that never matches simply
 * contributes nothing; it never throws or blocks the other rules.
 *
 * Fields that are already structured on the block itself (latency_last_ms,
 * latency_max_ms, response_time_ms, event_time) don't need a rule here —
 * extractBlockDetails() always includes those directly, for every check
 * type, without regex.
 */
export const CHECK_TYPE_DETAIL_RULES = Object.freeze({
  // "Certificate expired {d} days ago ({date})"
  // "Certificate expires in {d} days (critical≤{n})" / "(warn≤{n})"
  // "Certificate OK — {d} days left (until {date})"
  // "TLS error: {repr}"
  TLS_CERT: [
    {
      key: "expired_days_ago",
      label: N_("Expired"),
      regex: /expired\s+([\d.]+)\s*days ago/i,
      format: (v) => t("{{count}} day ago", { count: Math.round(Number(v)) }),
    },
    {
      key: "expires_in_days",
      label: N_("Expires in"),
      regex: /expires in\s+([\d.]+)\s*days/i,
      format: (v) => t("{{count}} day", { count: Math.round(Number(v)) }),
    },
    {
      key: "days_left_ok",
      label: N_("Days left"),
      regex: /([\d.]+)\s*days left/i,
      format: (v) => `${Math.round(Number(v))}`,
    },
    {
      key: "valid_until",
      label: N_("Valid until"),
      regex: /until\s+(\d{4}-\d{2}-\d{2})/i,
    },
    {
      key: "tls_error",
      label: N_("TLS error"),
      regex: /TLS error:\s*(.+)$/i,
    },
  ],

  // "DNS {host} → {addrs}; expected one of {expect}"
  // "DNS {host} → {addrs} (matched expect)"
  // "DNS {host} → {addrs}"
  // "DNS {host} resolved empty"
  // "DNS {host} failed: {repr}"
  DNS: [
    {
      key: "resolved",
      label: N_("Resolved to"),
      regex: /→\s*(\[[^\]]*\]|\S+)/,
    },
    {
      key: "expected",
      label: N_("Expected one of"),
      regex: /expected one of\s*(\[[^\]]*\])/i,
    },
    {
      key: "resolved_empty",
      label: N_("Result"),
      regex: /(resolved empty)/i,
      format: () => t("empty"),
    },
    {
      key: "dns_error",
      label: N_("DNS error"),
      regex: /DNS\s+\S+\s+failed:\s*(.+)$/i,
    },
  ],

  // "TCP {host}:{port} open ({elapsed_ms}ms)"
  // "TCP {host}:{port} failed ({repr})"
  PING: [
    {
      key: "packet_size",
      label: N_("Packet size"),
      regex: /size=(\d+)/i,
      format: (v) => t("{{n}} bytes", { n: v }),
    },
  ],
  DOCKER: [
    {
      key: "container_state",
      label: N_("Container"),
      regex: /Docker\s+(\S+)\s+on\s+/i,
    },
  ],
  POSTGRESQL: [
    {
      key: "response_time_s",
      label: N_("Response time"),
      regex: /\((\d+)ms\)/,
      format: (v) => t("{{ms}} ms", { ms: v }),
    },
  ],
  REDIS: [
    {
      key: "response_time_s",
      label: N_("Response time"),
      regex: /\((\d+)ms\)/,
      format: (v) => t("{{ms}} ms", { ms: v }),
    },
  ],
  TCP_PORT: [
    {
      key: "port",
      label: N_("Port"),
      regex: /TCP\s+\S*?:(\d+)/i,
    },
    {
      key: "connect_ms",
      label: N_("Connect time"),
      regex: /open\s*\((\d+)ms\)/i,
      format: (v) => t("{{ms}} ms", { ms: v }),
    },
    {
      key: "fail_reason",
      label: N_("Failure"),
      // Greedy + anchored at the end: Python exception reprs often carry
      // their own trailing "()" (e.g. ConnectionRefusedError()), which a
      // non-greedy [^)]+ would stop at prematurely, truncating the text.
      regex: /failed\s*\((.+)\)\s*$/i,
    },
  ],

  // "HTTP {code} ok ({elapsed}s)"
  // "Status not accepted (HTTP {code})" / "(error: {repr})"
  HTTP_STATUS: [
    {
      key: "status_code",
      label: N_("Status code"),
      regex: /HTTP\s+(\d{3})\s+ok/i,
    },
    {
      key: "rejected_code",
      label: N_("Rejected"),
      regex: /Status not accepted\s*\(HTTP\s+(\d{3})\)/i,
    },
    {
      key: "error_detail",
      label: N_("Error"),
      regex: /Status not accepted\s*\(error:\s*(.+)\)\s*$/i,
    },
  ],

  // "Latency {elapsed_ms}ms > {max_ms}ms (HTTP {code})"
  // "Latency {elapsed_ms}ms ≤ {max_ms}ms (HTTP {code})"
  // "Request failed ({repr})"
  HTTP_LATENCY: [
    {
      key: "measured_ms",
      label: N_("Measured"),
      regex: /Latency\s+(\d+)ms/i,
      format: (v) => t("{{ms}} ms", { ms: v }),
    },
    {
      key: "threshold_ms",
      label: N_("Threshold"),
      regex: /[>≤]\s*(\d+)ms/i,
      format: (v) => t("{{ms}} ms", { ms: v }),
    },
    {
      key: "fail_reason",
      label: N_("Failure"),
      regex: /Request failed\s*\((.+)\)\s*$/i,
    },
  ],

  // "Headers ok (HTTP {code})"
  // failures joined by "; " — each like:
  //   "missing header {name}" / "{name}={val} != {x}" / "!~" / "> max" / "< min"
  HTTP_HEADER: [
    {
      key: "missing_header",
      label: N_("Issue"),
      // Header names never contain ";" (the failures-list separator) —
      // stop there instead of the greedy \S+ eating the trailing ";".
      regex: /missing header\s+([^\s;]+)/i,
      format: (v) => t("missing {{name}}", { name: v }),
    },
    {
      key: "first_failure",
      label: N_("Issue"),
      // Never match the success message itself — only the abnormal
      // ("; "-joined failures) message shape reaches this rule.
      regex: /^(?!Headers ok\b)(.+?)(?:;\s|$)/i,
    },
  ],

  // "Accessible (HTTP 200/2xx, {s}s)" / "Unreachable (after retries)"
  // "HTTP connection failed" / "Connection timeout"
  HTTP: [
    {
      key: "response_time_s",
      label: N_("Response time"),
      regex: /,\s*([\d.]+)s\)/,
      format: (v) => t("{{ms}} ms", { ms: Math.round(Number(v) * 1000) }),
    },
  ],

  // "Reachable (HTTP 204, {s}s)" / "Proxy unavailable (...)"
  HTTP_PROXY: [
    {
      key: "response_time_s",
      label: N_("Response time"),
      regex: /,\s*([\d.]+)s\)/,
      format: (v) => t("{{ms}} ms", { ms: Math.round(Number(v) * 1000) }),
    },
  ],

  // "Check passed ({msg}, {s}s)" / "Check failed: {msg}"
  CONTENT_MATCH: [
    {
      key: "response_time_s",
      label: N_("Response time"),
      regex: /,\s*([\d.]+)s\)/,
      format: (v) => t("{{ms}} ms", { ms: Math.round(Number(v) * 1000) }),
    },
    {
      key: "fail_reason",
      label: N_("Failure"),
      regex: /Check failed:\s*(.+)$/i,
    },
  ],

  // "No changes detected ({msg}, {s}s) [Not Changed]" / "[{old} -> {new}]" / "[Bootstrap: {key}]"
  // "Check failed: {msg}"
  CHANGE_DETECTION: [
    {
      key: "key_change",
      label: N_("Key change"),
      regex: /\[([^\[\]]+?)\s*->\s*([^\[\]]+?)\]/,
      format: (_v, m) => `${m[1].trim()} → ${m[2].trim()}`,
    },
    {
      key: "bootstrap",
      label: N_("Bootstrap key"),
      regex: /\[Bootstrap:\s*([^\]]+)\]/i,
    },
    {
      key: "fail_reason",
      label: N_("Failure"),
      regex: /Check failed:\s*(.+)$/i,
    },
  ],

  // "OK age={n}m method={method}" / "Data expired age={n}m limit={n}m method={method}"
  // "Unable to fetch: {e}"
  HTTP_TIMESTAMP: [
    {
      key: "age",
      label: N_("Age"),
      regex: /age=(\d+)m/i,
      format: (v) => t("{{n}} min", { n: v }),
    },
    {
      key: "limit",
      label: N_("Limit"),
      regex: /limit=(\d+)m/i,
      format: (v) => t("{{n}} min", { n: v }),
    },
    {
      key: "fetch_error",
      label: N_("Fetch error"),
      regex: /Unable to fetch:\s*(.+)$/i,
    },
  ],
});

