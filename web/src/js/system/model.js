/**
 * View model for the System Information page.
 *
 * `buildView(report, ctx)` turns the API report (schema 2, see backend app/core/system_info.py) plus
 * what only the browser knows (API address, UI language, web image build info) into two categories:
 *
 *   overview   operators / end users: health, version, database, what is being monitored, where data lives
 *   developer  developers / support: git provenance, runtime and libraries, container facts, pool, proxy
 *
 * The model holds raw values and *keys* only. Wording is produced at render time (`renderValue`,
 * `describeIssue`) so a language switch just re-renders; nothing here caches translated text.
 */
import { N_ } from "../i18n.js";
import { formatAge, formatBytes, formatDateTime, formatDuration, formatNumber, formatUtcOffset } from "./format.js";

const DASH = "—";

// ---------------------------------------------------------------------------
// enum value labels (translated at render time)
// ---------------------------------------------------------------------------
const ENUMS = {
  dbMode: { container: N_("Bundled container"), external: N_("External server") },
  migration: {
    up_to_date: N_("Up to date"),
    behind: N_("Behind this version"),
    ahead: N_("Newer than this version"),
    not_initialised: N_("Not initialised"),
    unknown: N_("Unknown"),
  },
  versionSource: { image: N_("Image"), environment: N_("Environment override"), default: N_("Not stamped") },
  i18nCheck: { passed: N_("Passed"), failed: N_("Failed"), "not-run": N_("Not run") },
  infoStatus: { ok: N_("Present"), missing: N_("Missing"), invalid: N_("Unreadable") },
  field: { version: N_("Version"), build_time: N_("Build time") },
  retention: {
    entity_status_segment_days: N_("Status history retention"),
    stat_minutely_days: N_("Per-minute statistics retention"),
    stat_hourly_days: N_("Hourly statistics retention"),
    stat_daily_days: N_("Daily statistics retention"),
    stat_change_event_days: N_("Change event retention"),
  },
};
export { ENUMS };

/** Row factory. `tone`: "ok" | "warn" | "error" | undefined, or (value) => tone. */
const row = (id, label, kind, value, extra = {}) => ({ id, label, kind, value, ...extra });
const hasValue = (v) => v !== null && v !== undefined && v !== "";

// ---------------------------------------------------------------------------
// cards
// ---------------------------------------------------------------------------
function overviewCards(report, ctx) {
  const app = report.overview.application;
  const mon = report.overview.monitoring;
  const db = report.overview.database;
  const web = ctx.web || {};

  const retention = [];
  if (hasValue(mon.retention?.history_hours)) {
    retention.push(row("history_hours", N_("Check history retention"), "hours", mon.retention.history_hours));
  }
  for (const key of Object.keys(ENUMS.retention)) {
    if (hasValue(mon.retention?.[key])) retention.push(row(key, ENUMS.retention[key], "days", mon.retention[key]));
  }

  return [
    {
      id: "application",
      title: N_("Application"),
      rows: [
        row("version", N_("Version"), "mono", app.version, {
          hint: app.version_source === "environment" ? N_("Set by the APP_VERSION environment variable") : null,
        }),
        row("production_mode", N_("Mode"), "text", app.production_mode),
        row("web_version", N_("Web UI version"), "mono", web.version || null, {
          tone: web.version && app.version && web.version !== app.version ? "warn" : undefined,
        }),
        row("started_at", N_("Started"), "datetime", app.started_at),
        row("uptime", N_("Uptime"), "duration", app.uptime_seconds),
        row("server_time", N_("Server time"), "datetime", app.server_time),
        row("timezone", N_("Time zone"), "text", [app.timezone, formatUtcOffset(app.utc_offset)].filter(Boolean).join(" · ") || null),
      ],
    },
    {
      id: "monitoring",
      title: N_("Monitoring"),
      rows: [
        row("targets_total", N_("Targets"), "number", mon.targets_total),
        row("targets_active", N_("Active targets"), "number", mon.targets_active),
        row("targets_checking", N_("Targets being checked"), "number", mon.targets_checking),
        row("targets_notifying", N_("Targets with notifications on"), "number", mon.targets_notifying),
        row("groups_total", N_("Groups"), "number", mon.groups_total),
        row("last_check_at", N_("Last check recorded"), "datetime", mon.last_check_at, {
          age: mon.last_check_age_seconds,
          tone: (_, issues) => (issues.has("no_recent_checks") ? "warn" : undefined),
        }),
        row("check_interval", N_("Check interval"), "duration", mon.check_interval_seconds),
        row("maintenance_active", N_("Maintenance window active now"), "bool", mon.maintenance_active),
        row("dnd_active", N_("Do-Not-Disturb window active now"), "bool", mon.dnd_active),
      ],
    },
    {
      id: "retention",
      title: N_("Monitoring data retention"),
      rows: retention,
    },
    {
      id: "database",
      title: N_("Database"),
      rows: [
        row("db_connected", N_("Connection"), "connection", db.connected, { error: db.error }),
        row("db_mode", N_("Database mode"), "enum", db.mode, { map: ENUMS.dbMode }),
        row("db_name", N_("Database name"), "mono", db.name),
        row("db_version", N_("Server version"), "mono", db.server_version),
        row("db_latency", N_("Response time"), "ms", db.latency_ms),
        row("db_size", N_("Database size"), "bytes", db.size_bytes),
        row("db_migration_state", N_("Schema"), "enum", db.migration?.state, {
          map: ENUMS.migration,
          tone: (value) => (value === "up_to_date" ? "ok" : value === "behind" ? "error" : value === "unknown" ? undefined : "warn"),
        }),
        row("db_migration_current", N_("Schema revision"), "mono", db.migration?.current),
        row("db_migration_head", N_("Revision expected by this version"), "mono", db.migration?.head),
      ],
    },
  ];
}

function developerCards(report, ctx) {
  const dev = report.developer;
  const build = dev.build;
  const rt = dev.runtime;
  const web = ctx.web || {};
  const pool = dev.database.pool || {};
  const overrides = (build.overrides || []).map((o) => ({ ...o }));
  // Deployment facts that used to sit on the Overview tab (design: Information Architecture, section 8)
  const db = report.overview.database || {};
  const storage = report.overview.storage || {};
  const net = report.overview.network || {};
  const published = net.database_published;

  const cards = [
    {
      id: "build",
      title: N_("Build (API image)"),
      rows: [
        row("git_branch", N_("Git branch"), "mono", build.git_branch),
        row("git_commit", N_("Git commit"), "mono", build.git_commit),
        row("git_tag", N_("Git tag"), "mono", build.git_tag),
        row("git_dirty", N_("Uncommitted changes at build time"), "bool", build.git_dirty, { tone: (v) => (v === true ? "warn" : undefined) }),
        row("image_version", N_("Image version"), "mono", build.image_version),
        row("image_build_time", N_("Image build time"), "datetime", build.image_build_time),
        row("version_source", N_("Version shown comes from"), "enum", build.version_source, { map: ENUMS.versionSource }),
        row("build_time", N_("Build time"), "datetime", report.overview.application.build_time),
        row("build_time_source", N_("Build time shown comes from"), "enum", build.build_time_source, { map: ENUMS.versionSource }),
        row("build_info_file", N_("Build info file"), "enum", build.image_info_status, { map: ENUMS.infoStatus }),
        row("i18n_check", N_("Translation check at build"), "enum", build.i18n_check, {
          map: ENUMS.i18nCheck,
          tone: (v) => (v === "failed" ? "warn" : undefined),
        }),
        row("overrides", N_("Environment overrides that differ from the image"), "overrides", overrides, {
          tone: (v) => (v && v.length ? "warn" : undefined),
        }),
      ],
    },
    {
      id: "web_build",
      title: N_("Build (web image)"),
      rows: [
        row("web_build_info", N_("Build info file"), "enum", web.status, { map: ENUMS.infoStatus }),
        row("web_version_source", N_("Version shown comes from"), "text", web.versionSource),
        row("web_build_time", N_("Build time"), "datetime", web.build_time),
        row("web_git_commit", N_("Git commit"), "mono", web.git_commit),
        row("web_git_branch", N_("Git branch"), "mono", web.git_branch),
        row("web_i18n_check", N_("Translation check at build"), "enum", web.i18n_check, { map: ENUMS.i18nCheck }),
      ],
    },
    {
      id: "runtime",
      title: N_("Runtime"),
      rows: [
        row("python", N_("Python"), "mono", rt.python ? `${rt.python} (${rt.implementation || DASH})` : null),
        row("os", N_("Operating system"), "mono", rt.os),
        row("arch", N_("Architecture"), "mono", rt.architecture),
        row("hostname", N_("Hostname"), "mono", rt.hostname),
        row("in_container", N_("Running in a container"), "bool", rt.in_container),
        row("pid", N_("Process ID"), "mono", rt.pid),
        row("uid", N_("User ID"), "mono", hasValue(rt.uid) ? `${rt.uid}${rt.uid === 0 ? " (root)" : ""}` : null),
        row("config_generation", N_("Configuration generation"), "mono", report.overview.application.config_generation),
      ],
    },
    {
      id: "packages",
      title: N_("Libraries"),
      rows: Object.entries(dev.packages || {}).map(([name, version]) => row(`pkg_${name}`, name, "mono", version)),
      rawLabels: true, // package names are proper nouns, not translated
    },
    {
      id: "db_internal",
      title: N_("Database internals"),
      rows: [
        row("driver", N_("Driver"), "mono", dev.database.driver),
        row("db_user", N_("Database user"), "mono", dev.database.user),
        row("db_timezone", N_("Server time zone"), "mono", dev.database.server_timezone),
        row("db_data_container", N_("Server data directory"), "mono", dev.database.data_directory_container),
        row(
          "pool",
          N_("Connection pool"),
          "pool",
          hasValue(pool.size) ? pool : null,
        ),
      ],
    },
    {
      id: "environment",
      title: N_("Container environment"),
      rows: [
        row("proxy_http", N_("HTTP proxy variable"), "mono", dev.environment.proxy?.http),
        row("proxy_https", N_("HTTPS proxy variable"), "mono", dev.environment.proxy?.https),
        row("no_proxy", N_("NO_PROXY"), "mono", dev.environment.proxy?.no_proxy),
        row("detail_level", N_("Detail level"), "mono", dev.environment.system_info_detail),
      ],
    },
    {
      id: "frontend",
      title: N_("Web UI"),
      rows: [
        row("language", N_("Current language"), "mono", ctx.language),
        row(
          "languages",
          N_("Supported languages"),
          "list",
          (ctx.supportedLanguages || []).map((l) => `${l.code} — ${l.nativeLabel || l.label || l.code}`),
        ),
        row("page_origin", N_("Page origin"), "mono", ctx.origin),
        row("config_version", N_("Version in config.json"), "mono", web.configVersion),
      ],
    },
    {
      id: "network",
      title: N_("Network and ports"),
      rows: [
        row("api_port", N_("API port"), "mono", net.api_port),
        row("web_port", N_("Web port"), "mono", net.web_port),
        row("api_base_url", N_("API address used by this page"), "mono", ctx.apiBase),
        row("db_address", N_("Database address"), "mono", db.host ? `${db.host}:${db.port}` : hasValue(db.port) ? `:${db.port}` : null),
        row("db_published", N_("Database published on host"), "mono", published ? `${published.bind || DASH}:${published.port || DASH}` : null),
        row("db_exposed", N_("Database reachable from the network"), "bool", published ? published.network_reachable : null, {
          tone: (value) => (value === true ? "warn" : undefined),
        }),
      ],
    },
    {
      id: "storage",
      title: N_("Storage and logs"),
      rows: [
        row("db_data_dir", N_("Database data folder (host)"), "mono", storage.database_data_dir_host),
        row("backup_dir", N_("Backup folder (host)"), "mono", storage.backup_dir_host),
        row("log_dir", N_("Log folder (container)"), "mono", storage.log_dir_container),
        row("log_file", N_("Log file"), "mono", storage.log_file),
        row("log_to_file", N_("Write logs to file"), "bool", storage.log_to_file),
      ],
    },
  ];

  // One home per fact: operators read health on Overview; deployment detail lives here, most useful first.
  const order = ["build", "web_build", "runtime", "db_internal", "network", "storage", "environment", "frontend", "packages"];
  return order.map((id) => cards.find((card) => card.id === id));
}

// ---------------------------------------------------------------------------
// issues
// ---------------------------------------------------------------------------
const LEVEL_ORDER = { error: 3, warning: 2, info: 1 };

/** Client-side findings the server cannot make (it does not know which web image is serving the page). */
export function clientIssues(report, ctx) {
  const issues = [];
  const web = ctx.web || {};
  const apiVersion = report?.overview?.application?.version;
  if (web.version && apiVersion && web.version !== apiVersion) {
    issues.push({ code: "web_api_version_mismatch", level: "warning", params: { web: web.version, api: apiVersion } });
  }
  return issues;
}

export function sortIssues(issues) {
  return [...issues].sort((a, b) => (LEVEL_ORDER[b.level] || 0) - (LEVEL_ORDER[a.level] || 0));
}

export function overallLevel(issues) {
  const levels = new Set(issues.map((i) => i.level));
  return levels.has("error") ? "error" : levels.has("warning") ? "warning" : "ok";
}

/** Human wording for an issue; `t` decides the language (UI language or English for the support bundle). */
export function describeIssue(issue, t) {
  const p = issue.params || {};
  switch (issue.code) {
    case "db_unreachable":
      return p.error
        ? t("Cannot reach the database ({{error}}). Check that it is running and that the credentials in .env are correct.", { error: p.error })
        : t("Cannot reach the database. Check that it is running and that the credentials in .env are correct.");
    case "migration_behind":
      return t("The database schema ({{current}}) is older than this version expects ({{head}}). Restart the application so migrations can run.", { current: p.current, head: p.head });
    case "migration_ahead":
      return t("The database schema ({{current}}) is newer than this version understands ({{head}}). An older image is probably running against a newer database.", { current: p.current, head: p.head });
    case "migration_not_initialised":
      return t("The database schema has not been initialised yet.");
    case "version_override":
      return t("{{field}} is set to {{environment}} in the environment, but the image was built as {{image}}. Remove it from .env to show the real value.", {
        field: ENUMS.field[p.field] ? t(ENUMS.field[p.field]) : p.field,
        environment: p.environment,
        image: p.image,
      });
    case "no_recent_checks":
      return t("No check has been recorded for {{age}} although one is expected about every {{interval}}. The scheduler may be stalled.", {
        age: formatDuration(p.age_seconds, t),
        interval: formatDuration(p.interval_seconds, t),
      });
    case "no_checks_recorded":
      return t("No checks have been recorded yet.");
    case "no_targets":
      return t("No targets are configured yet.");
    case "maintenance_active":
      return t("A maintenance window is active right now.");
    case "dnd_active":
      return t("A Do-Not-Disturb window is active right now.");
    case "build_info_missing":
      return t("Build information was not stamped into this image (development build).");
    case "web_api_version_mismatch":
      return t("The web UI ({{web}}) and the API ({{api}}) are different versions. Pull and restart both images.", { web: p.web, api: p.api });
    case "service_worker_down":
      return t("The data-management worker is not running (no heartbeat). Manual backups and deletions will not start until it is up.");
    case "service_worker_heartbeat_stale":
      return p.age_seconds != null
        ? t("The data-management worker heartbeat is stale ({{age}} ago). It may have stopped.", {
            age: formatDuration(p.age_seconds, t),
          })
        : t("The data-management worker heartbeat is stale. It may have stopped.");
    case "service_web_unreachable":
      return t("The web UI container did not respond to an internal HTTP probe. Check that the web service is running on the Compose network.");
    case "service_web_bad_status":
      return t("The web UI container returned HTTP {{status}} on the internal probe.", {
        status: p.http_status ?? p.status ?? "—",
      });
    default:
      return issue.code;
  }
}

export function summaryTitle(level, t) {
  return level === "error" ? t("Problems detected") : level === "warning" ? t("Needs attention") : t("Everything looks fine");
}

// ---------------------------------------------------------------------------
// public: build the whole view
// ---------------------------------------------------------------------------
export const TABS = [
  { id: "overview", title: N_("Overview") },
  { id: "services", title: N_("Services") },
  { id: "logs", title: N_("Logs") },
  { id: "developer", title: N_("Developer") },
];

export function buildView(report, ctx) {
  const issues = sortIssues([...(report.status?.issues || []), ...clientIssues(report, ctx)]);
  return {
    level: overallLevel(issues),
    issues,
    issueCodes: new Set(issues.map((i) => i.code)),
    generatedAt: report.generated_at,
    services: report.services ?? null,
    tabs: {
      overview: overviewCards(report, ctx),
      // Services uses a dedicated renderer (table), not card rows.
      services: true,
      logs: true,
      developer: report.developer ? developerCards(report, ctx) : null,
    },
  };
}

// ---------------------------------------------------------------------------
// value rendering
// ---------------------------------------------------------------------------
/** @returns {{ text: string, tone?: string, title?: string, mono: boolean, missing: boolean }} */
export function renderValue(item, { t, locale, rawDates = false }, view) {
  const value = item.value;
  const toneOf = typeof item.tone === "function" ? (v) => item.tone(v, view?.issueCodes || new Set()) : () => item.tone;
  const out = (text, extra = {}) => ({ text, tone: toneOf(value), mono: item.kind !== "text" && item.kind !== "enum" && item.kind !== "bool", missing: false, ...extra });
  const missing = { text: DASH, mono: false, missing: true };

  switch (item.kind) {
    case "bool":
      return value === null || value === undefined ? missing : out(value ? t("Yes") : t("No"));
    case "connection":
      return value ? out(t("Connected"), { tone: "ok" }) : out(item.error ? t("Not connected ({{error}})", { error: item.error }) : t("Not connected"), { tone: "error" });
    case "enum": {
      if (!hasValue(value)) return missing;
      const key = item.map?.[value];
      return out(key ? t(key) : String(value));
    }
    case "number":
      return hasValue(value) ? out(formatNumber(value, locale)) : missing;
    case "bytes":
      return hasValue(value) ? out(formatBytes(value, locale)) : missing;
    case "ms":
      return hasValue(value) ? out(t("{{ms}} ms", { ms: formatNumber(value, locale) })) : missing;
    case "duration":
      return hasValue(value) ? out(formatDuration(value, t)) : missing;
    case "hours":
      return hasValue(value) ? out(t("{{count}} hour", { count: Number(value) })) : missing;
    case "days":
      return hasValue(value) ? out(t("{{count}} day", { count: Number(value) })) : missing;
    case "datetime": {
      if (!hasValue(value)) return missing;
      if (rawDates) return out(String(value)); // support bundle: unambiguous UTC timestamps, not the reader's local time
      const base = formatDateTime(value, locale);
      return out(hasValue(item.age) ? `${base} (${formatAge(item.age, t)})` : base, { title: String(value) });
    }
    case "pool":
      return value ? out(t("{{used}} in use of {{size}} (overflow {{overflow}})", { used: value.checkedout ?? DASH, size: value.size ?? DASH, overflow: value.overflow ?? DASH })) : missing;
    case "overrides":
      return Array.isArray(value) && value.length
        ? out(value.map((o) => `${ENUMS.field[o.field] ? t(ENUMS.field[o.field]) : o.field}: ${o.environment} ≠ ${o.image}`).join("\n"))
        : out(t("None"), { tone: undefined });
    case "list":
      return Array.isArray(value) && value.length ? out(value.join("\n")) : missing;
    default:
      return hasValue(value) ? out(String(value)) : missing;
  }
}

/** Row label in the active language (package names stay as they are). */
export function renderLabel(card, item, t) {
  return card.rawLabels ? item.label : t(item.label);
}

/** English Markdown for bug reports; secrets are never part of the report in the first place. */
export function toDiagnosticsMarkdown(report, ctx, { t, locale = "en" }) {
  // the bundle is English: list languages by their English names, not their native scripts
  const view = buildView(report, { ...ctx, supportedLanguages: (ctx.supportedLanguages || []).map((l) => ({ code: l.code, nativeLabel: l.label || l.code })) });
  const env = { t, locale, rawDates: true };
  const lines = ["# Uptime Guard diagnostics", "", `- Generated: ${report.generated_at}`, `- Status: ${view.level}`];
  if (view.issues.length) {
    lines.push("", "## Issues");
    for (const issue of view.issues) lines.push(`- [${issue.level}] ${describeIssue(issue, t)}`);
  }
  for (const tab of TABS) {
    if (tab.id === "services") {
      lines.push("", `## ${t(tab.title)}`);
      // Lazy import avoided: inline minimal export via dynamic would break sync API; call helper from services.js at call sites that already import it.
      // Keep markdown self-contained here for the support bundle.
      const block = report.services;
      if (!block || !Array.isArray(block.items)) {
        lines.push(`- ${t("Services data is not available on this API version.")}`);
      } else if (!block.items.length) {
        lines.push(`- ${t("No services reported.")}`);
      } else {
        for (const item of block.items) {
          const label = item.id;
          const st = item.status || "unknown";
          const lat = item.latency_ms != null ? ` (${item.latency_ms} ms)` : "";
          const detail = item.detail_code || "";
          lines.push(`- ${label}: ${st}${lat}${detail ? ` — ${detail}` : ""}`);
        }
      }
      continue;
    }
    const cards = view.tabs[tab.id];
    if (!cards || cards === true) continue;
    lines.push("", `## ${t(tab.title)}`);
    for (const card of cards) {
      const rows = card.rows.filter((r) => hasValue(r.value) && !(Array.isArray(r.value) && !r.value.length));
      if (!rows.length) continue;
      lines.push("", `### ${t(card.title)}`);
      for (const r of rows) {
        const shown = renderValue(r, env, view).text.replace(/\n/g, "; ");
        lines.push(`- ${renderLabel(card, r, t)}: ${shown}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
