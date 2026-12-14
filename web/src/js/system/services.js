/**
 * Services tab for System Information: health / reachability table.
 *
 * Data comes from report.services (application-level probes from the API container).
 * Styling matches Overview cards (rounded section + DaisyUI table / badges).
 */

import { N_ } from "../i18n.js";
import { formatDuration, formatNumber } from "./format.js";

const DASH = "—";

const STATUS_BADGE = {
  ok: "badge-success",
  degraded: "badge-warning",
  down: "badge-error",
  inactive: "badge-ghost",
  unknown: "badge-ghost",
};

const SERVICE_LABEL = {
  app: N_("API"),
  db: N_("Database"),
  "dm-worker": N_("Data-management worker"),
  web: N_("Web UI"),
};

const STATUS_LABEL = {
  ok: N_("OK"),
  degraded: N_("Degraded"),
  down: N_("Down"),
  inactive: N_("Inactive"),
  unknown: N_("Unknown"),
};

const REACH_LABEL = {
  reachable: N_("Reachable"),
  unreachable: N_("Unreachable"),
  not_applicable: N_("Not applicable"),
  skipped: N_("Skipped"),
  unknown: N_("Unknown"),
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** @param {string|null|undefined} code @param {Record<string, unknown>} params @param {(k: string, o?: object) => string} t */
export function describeServiceDetail(code, params, t) {
  const p = params || {};
  switch (code) {
    case "self_ok":
      return t("API process is running");
    case "db_connected":
      return p.server_version
        ? t("Database is connected ({{version}})", { version: p.server_version })
        : t("Database is connected");
    case "db_disconnected":
      return p.error
        ? t("Database is not reachable ({{error}})", { error: p.error })
        : t("Database is not reachable");
    case "db_migration_pending":
      return t("Database schema is not at head");
    case "worker_alive":
      return p.age_seconds != null
        ? t("Worker heartbeat is fresh ({{age}} ago)", { age: formatDuration(p.age_seconds, t) })
        : t("Worker heartbeat is fresh");
    case "worker_heartbeat_stale":
      return p.age_seconds != null
        ? t("Worker heartbeat is stale ({{age}} ago)", { age: formatDuration(p.age_seconds, t) })
        : t("Worker heartbeat is stale");
    case "worker_heartbeat_missing":
      return t("Worker heartbeat not found");
    case "http_ok":
      return p.http_status != null
        ? t("HTTP probe succeeded ({{status}})", { status: p.http_status })
        : t("HTTP probe succeeded");
    case "http_bad_status":
      return t("HTTP probe returned {{status}}", { status: p.http_status ?? DASH });
    case "http_unreachable":
      return t("HTTP probe failed");
    case "skipped_not_deployed":
      return t("Service is not part of this deployment");
    case "probe_timeout":
      return t("Probe timed out");
    case "probe_error":
      return t("Probe failed");
    default:
      return code ? String(code) : DASH;
  }
}

/**
 * @param {object|null|undefined} servicesBlock report.services
 * @returns {{ available: boolean, rows: object[], footnote: string }}
 */
export function buildServicesView(servicesBlock) {
  if (!servicesBlock || !Array.isArray(servicesBlock.items)) {
    return { available: false, rows: [], footnote: N_("Services data is not available on this API version.") };
  }
  if (!servicesBlock.items.length) {
    return { available: true, rows: [], footnote: N_("No services reported.") };
  }
  const rows = servicesBlock.items.map((item) => ({
    id: item.id,
    role: item.role,
    status: item.status || "unknown",
    health: item.health || "unknown",
    reachability: item.reachability || "unknown",
    latency_ms: item.latency_ms,
    detail_code: item.detail_code,
    detail_params: item.detail_params || {},
    checked_at: item.checked_at,
  }));
  return {
    available: true,
    rows,
    footnote: N_(
      "Probes run from the API container on the Compose network. They do not prove browser reachability from your device."
    ),
  };
}

/**
 * @param {{ available: boolean, rows: object[], footnote: string }} view
 * @param {{ t: Function, locale: string }} env
 */
export function renderServicesHtml(view, { t, locale }) {
  if (!view.available) {
    return `<section class="rounded-xl border border-base-content/10 bg-base-100/40 p-4" data-card="services">
      <h2 class="text-title font-semibold mb-2">${esc(t("Services"))}</h2>
      <p class="text-body text-muted">${esc(t(view.footnote))}</p>
    </section>`;
  }
  if (!view.rows.length) {
    return `<section class="rounded-xl border border-base-content/10 bg-base-100/40 p-4" data-card="services">
      <h2 class="text-title font-semibold mb-2">${esc(t("Service status"))}</h2>
      <p class="text-body text-muted">${esc(t(view.footnote))}</p>
    </section>`;
  }

  const renderRow = (row) => {
    const name = SERVICE_LABEL[row.id] ? t(SERVICE_LABEL[row.id]) : row.id;
    const statusText = STATUS_LABEL[row.status] ? t(STATUS_LABEL[row.status]) : row.status;
    const badgeClass = STATUS_BADGE[row.status] || STATUS_BADGE.unknown;
    const reachText = REACH_LABEL[row.reachability]
      ? t(REACH_LABEL[row.reachability])
      : row.reachability;
    const latency =
      row.latency_ms == null || row.latency_ms === ""
        ? DASH
        : `${formatNumber(row.latency_ms, locale)} ms`;
    const detail = describeServiceDetail(row.detail_code, row.detail_params, t);
    return { row, name, statusText, badgeClass, reachText, latency, detail };
  };

  const rows = view.rows.map(renderRow);
  const head = `
    <thead>
      <tr class="text-left">
        <th scope="col">${esc(t("Service"))}</th>
        <th scope="col">${esc(t("Status"))}</th>
        <th scope="col">${esc(t("Reachability"))}</th>
        <th scope="col">${esc(t("Latency"))}</th>
        <th scope="col">${esc(t("Detail"))}</th>
      </tr>
    </thead>`;

  const body = rows
    .map(({ row, name, statusText, badgeClass, reachText, latency, detail }) => `<tr>
      <td>
        <div class="font-medium">${esc(name)}</div>
        <div class="text-caption text-muted font-mono">${esc(row.id)}</div>
      </td>
      <td><span class="badge ${badgeClass} badge-sm">${esc(statusText)}</span></td>
      <td>${esc(reachText)}</td>
      <td class="font-mono whitespace-nowrap">${esc(latency)}</td>
      <td class="min-w-[12rem]">${esc(detail)}</td>
    </tr>`)
    .join("");

  const cards = rows
    .map(({ row, name, statusText, badgeClass, reachText, latency, detail }) => `<article class="rounded-lg border border-base-content/10 bg-base-100 p-3">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 class="font-semibold break-words">${esc(name)}</h3>
          <p class="text-caption text-muted font-mono">${esc(row.id)}</p>
        </div>
        <span class="badge ${badgeClass} badge-sm shrink-0">${esc(statusText)}</span>
      </div>
      <dl class="mt-3 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-4 gap-y-3 text-body">
        <div class="min-w-0">
          <dt class="text-caption text-muted">${esc(t("Reachability"))}</dt>
          <dd class="mt-1 break-words">${esc(reachText)}</dd>
        </div>
        <div class="min-w-0">
          <dt class="text-caption text-muted">${esc(t("Latency"))}</dt>
          <dd class="mt-1 font-mono">${esc(latency)}</dd>
        </div>
        <div class="col-span-2 min-w-0">
          <dt class="text-caption text-muted">${esc(t("Detail"))}</dt>
          <dd class="mt-1 break-words">${esc(detail)}</dd>
        </div>
      </dl>
    </article>`)
    .join("");

  return `<section class="rounded-xl border border-base-content/10 bg-base-100/40 p-4" data-card="services">
    <h2 class="text-title font-semibold mb-2">${esc(t("Service status"))}</h2>
    <p class="text-caption text-muted mb-3">${esc(t(view.footnote))}</p>
    <div class="hidden md:block overflow-x-auto">
      <table class="table table-sm w-full">
        ${head}
        <tbody>${body}</tbody>
      </table>
    </div>
    <div class="grid grid-cols-1 gap-3 md:hidden">
      ${cards}
    </div>
  </section>`;
}

/** Plain-text lines for the diagnostics Markdown bundle. */
export function servicesMarkdownLines(servicesBlock, t) {
  const view = buildServicesView(servicesBlock);
  if (!view.available) {
    return [`- ${t(view.footnote)}`];
  }
  if (!view.rows.length) {
    return [`- ${t(view.footnote)}`];
  }
  return view.rows.map((row) => {
    const name = SERVICE_LABEL[row.id] ? t(SERVICE_LABEL[row.id]) : row.id;
    const statusText = STATUS_LABEL[row.status] ? t(STATUS_LABEL[row.status]) : row.status;
    const detail = describeServiceDetail(row.detail_code, row.detail_params, t);
    const latency =
      row.latency_ms == null || row.latency_ms === "" ? "" : ` (${formatNumber(row.latency_ms, "en")} ms)`;
    return `- ${name} (${row.id}): ${statusText}${latency} — ${detail}`;
  });
}
