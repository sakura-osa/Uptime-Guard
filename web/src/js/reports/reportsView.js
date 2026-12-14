/**
 * reportsView.js
 *
 * Reports module — view layer. Renders the tab/granularity/prev-next UI
 * and mounts the chart for whichever entity is currently focused.
 *
 * Deliberately shell-agnostic: doesn't know if it's inside a <dialog>
 * (reportsModalShell.js) or a full page (reportsPageShell.js) — that's
 * the whole point of the split (see those two files' doc comments).
 * This file is the one meant to survive a future UI-template swap
 * unchanged, along with reportsData.js and reportsCharts.js.
 *
 * Scope for v1: single-entity focus with prev/next through the caller-
 * supplied entity order (see createReportsView's `entityOrder` param —
 * the dashboard passes its current statsMonitorOrder so "prev/next"
 * follows whatever's currently filtered/sorted there). Multi-entity /
 * tag / group scope is intentionally deferred — see reportsData.js's
 * fetch functions, which already accept an entityIds array, so adding
 * that scope later is a caller-side change, not a rewrite here.
 */

import { escapeHTML } from "../utils/html.js";
import { t, getLanguage } from "../i18n.js";
import { getCheckTypeLabel } from "../config/constants.js";
import {
  iconExternal,
  iconInfoSmall,
  iconNext,
  iconPrevious,
} from "../utils/icons.js";
import {
  showFloatingTooltip,
  moveFloatingTooltip,
  hideFloatingTooltip,
} from "../utils/floatingTooltip.js";
import {
  buildAvailabilityChartSvg,
  buildLatencyHistoryChartSvg,
  buildChangeHistoryChartSvg,
  attachChartInteractions,
} from "./reportsCharts.js";
import {
  CUSTOM_KEY,
  DEFAULT_RANGE_KEY,
  GRANULARITIES,
  RANGE_KEYS,
  RANGE_PRESETS,
  resolveWindow,
} from "./reportsRange.js";
import {
  formatDuration,
  formatMs,
  lastEpisode,
  summarizeStatus,
  tallyAvailability,
} from "./reportsSummaryMath.js";
import { STATUS } from "../config/constants.js";
import { isLatencySeriesEmpty } from "./reportsDefaults.js";
import { notificationHistoryUrl } from "./reportsLinks.js";
import { renderReportsTimePicker, bindReportsTimePicker } from "./reportsTimePicker.js";

const METRICS = ["availability", "latency", "changes"];
/**
 * How many rows a detail list renders before truncating. See
 * renderDetailList — a long window on a flapping target can return
 * thousands of segments, and the list exists for scanning, not for dumping.
 */
const MAX_DETAIL_ROWS = 200;

const METRIC_LABEL = {
  availability: "Availability",
  latency: "Latency",
  changes: "Changes",
};
const metricLabel = (m) => t(METRIC_LABEL[m] || m);

const granularityLabel = (granularity) => {
  switch (granularity) {
    case "minute": return t("Minute");
    case "hour": return t("Hour");
    case "day": return t("Day");
    case "month": return t("Month");
    case "year": return t("Year");
    default: return t(granularity);
  }
};
function granularityContextLabel(granularity) {
  switch (granularity) {
    case "minute": return t("Minutely");
    case "hour": return t("Hourly");
    case "day": return t("Daily");
    case "month": return t("Monthly");
    case "year": return t("Yearly");
    default: return granularityLabel(granularity);
  }
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.mountEl
 * @param {ReturnType<import('./reportsData.js').createReportsData>} opts.reportsData
 * @param {number} opts.entityId - initially focused entity
 * @param {string} [opts.entityName] - for the header; refreshed via setEntity too
 * @param {string} [opts.entityUrl] - shown under the name. Worth the row
 *   because the name alone is ambiguous once prev/next has moved focus —
 *   especially in flat/tag mode, where the surrounding group is gone
 * @param {string} [opts.entityTags] - raw tag string, tokenized like
 *   utils/tagChips.js does
 * @param {string[]} [opts.contextLabels] - the tree bucket(s) this entity
 *   sits under (see reportsTreeData's bucketLabelsForEntity). Empty in flat
 *   mode, where there is no grouping to show
 * @param {boolean} [opts.compact] - denser layout for the dashboard modal,
 *   whose box is much narrower than the full page: stats become one wrapped
 *   row instead of a 4-column grid, and the detail lists start collapsed
 * @param {number|null} [opts.entityInterval] - effective check interval in seconds;
 *   used only when converting abnormal checks to an estimated downtime duration
 * @param {string[]} [opts.entityOrder] - ordered "entity-N" keys for prev/next
 *   (e.g. persistence.loadCardOrder()'s statsMonitorOrder, or a reports-tree
 *   caller's mode-aware order) — prev/next is a no-op if entityId isn't
 *   found in this list or the list is empty. Update later via the returned
 *   setEntityOrder(), e.g. when the caller's own ordering changes (a tree
 *   mode switch) without the focused entity changing.
 * @param {(entityId: number) => void} [opts.onEntityChange] - called after
 *   prev/next moves focus, so the shell can update its own chrome (e.g. the
 *   modal's title, or swap the escape-hatch link's URL)
 * @param {string} [opts.openFullReportUrl] - if set, an "Open full report ↗"
 *   link is shown (see reportsModalShell.js) linking here; the page shell
 *   leaves this unset since it IS the full report already
 * @param {(state: object) => void} [opts.onStateChange] - called after the
 *   user changes metric, range or granularity (the page shell mirrors them
 *   into the URL; the dashboard modal has no URL and leaves it unset)
 * @param {{ metric?: string, autoMetric?: boolean, granularity?: string,
 *   rangeKey?: string, customStart?: string, customEnd?: string }} [opts.initial]
 *   `granularity` is "auto" or an explicit bucket size; `rangeKey` is a
 *   preset ("1h" … "1y", default "24h") or "custom" with ISO start/end
 */
export function createReportsView({
  mountEl,
  reportsData,
  entityId,
  entityName = "",
  entityCheckType = "",
  entityInterval = null,
  entityUrl = "",
  entityTags = "",
  contextLabels = [],
  entityOrder = [],
  compact = false,
  onEntityChange,
  openFullReportUrl,
  onStateChange,
  initial = {},
}) {
  let currentEntityId = entityId;
  let currentEntityName = entityName;
  let currentEntityUrl = entityUrl;
  let currentEntityTags = entityTags;
  let currentContextLabels = Array.isArray(contextLabels) ? contextLabels : [];
  let currentOpenFullReportUrl = openFullReportUrl;
  // Fetched once, lazily, and reused for every subsequent render — the
  // configured retention doesn't change while a page is open, and a failed
  // or unsupported fetch resolves to null (see fetchRetention), so this
  // stays null forever in that case rather than retrying on every tab click.
  let retention = null;
  let retentionRequested = false;
  let currentEntityInterval = Number.isFinite(Number(entityInterval)) && Number(entityInterval) > 0
    ? Number(entityInterval)
    : null;
  let availableMetrics = entityCheckType === "CHANGE_DETECTION" ? METRICS : METRICS.filter((m) => m !== "changes");
  let metric = availableMetrics.includes(initial.metric) ? initial.metric : "availability";
  // The page opened on Latency by default (not by the user's choice, see
  // reportsDefaults.js): if that target has no latency data at all, fall
  // back to Availability ONCE so the first view is not an empty chart. Any
  // explicit tab click turns this off for good.
  let autoMetric = initial.autoMetric === true && metric === "latency";
  // Range (how far back) and granularity (bucket size) are separate. Range
  // is a preset key or "custom" with its own start/end; granularityMode is
  // "auto" or an explicit choice. `granularity` below is always the EFFECTIVE
  // bucket size for the current window (see computeWindow), so everything
  // that already reads it keeps working.
  let rangeKey = RANGE_KEYS.includes(initial.rangeKey) ? initial.rangeKey : DEFAULT_RANGE_KEY;
  let customStart = initial.customStart || null;
  let customEnd = initial.customEnd || null;
  let granularityMode = GRANULARITIES.includes(initial.granularity) ? initial.granularity : "auto";
  let granularity = "hour";
  let activeWindow = null;
  let loadToken = 0;

  // Changes-tab zoom state. The chart is always rendered from
  // changeSeriesCache (one fetch per entity+granularity, at the full
  // default range) — "zooming" narrows startTime/endTime and re-renders
  // client-side rather than re-fetching, since any zoomed window is a
  // subset of what's already cached. changeRangeStack holds the ranges to
  // return to on "back"; changeRange is null when showing the full range.
  let changeSeriesCache = null;
  let changeRange = null;
  let changeRangeStack = [];

  function resetChangeZoom() {
    changeSeriesCache = null;
    changeRange = null;
    changeRangeStack = [];
  }

  /**
   * Resolve the chosen range/granularity into a concrete window ending NOW
   * and publish the effective granularity. Called whenever the shell is
   * rebuilt, so every redraw, tab change and manual refresh slides the
   * window forward; loadAndRender reuses the result (it can also be called
   * on its own, for a resize or when retention arrives, and must not move
   * the window under the chart then).
   */
  function computeWindow() {
    activeWindow = resolveWindow({
      rangeKey,
      customStart,
      customEnd,
      granularityMode,
      retention,
      nowMs: Date.now(),
    });
    granularity = activeWindow.granularity;
    return activeWindow;
  }

  function notifyStateChange() {
    try { onStateChange?.(getState()); } catch (_) { /* the host's own errors are its own */ }
  }

  function entityIndex(id) {
    return entityOrder.indexOf(`entity-${id}`);
  }

  /** Tokenized like utils/tagChips.js — split on [,;], trim, drop empties. */
  function splitTags(tags) {
    if (!tags) return [];
    return String(tags).split(/[,;]/).map((t) => t.trim()).filter(Boolean);
  }

  /**
   * The one way this view renders an explanatory caveat: a small info icon
   * carrying a DaisyUI tooltip, never inline prose.
   *
   * Caveats are read once and then become noise on every subsequent look,
   * while the numbers beside them are read every time — so an always-open
   * sentence costs permanent vertical space and pushes the chart down to
   * explain something the user already knows. Same `tooltip`/`data-tip`
   * convention as EntityCard.js's detail hint, including the
   * `before:whitespace-pre-line` needed for multi-line tips.
   *
   * @param {string} text - plain text; newlines survive as line breaks
   * @param {string} [extraClass]
   */
  /**
   * Rebind every [data-hint-tip] under `root` to the floating tooltip.
   * Called after each of the three summary branches in loadAndRender sets
   * [data-reports-summary]'s innerHTML — the only place infoHint() is
   * ever used — since replacing innerHTML discards whatever listeners
   * were on the old nodes; there's nothing to unbind first, only fresh
   * nodes to bind.
   */
  function wireHintTooltips(root) {
    root.querySelectorAll("[data-hint-tip]").forEach((el) => {
      const text = el.getAttribute("data-hint-tip");
      el.addEventListener("mouseenter", (e) => showFloatingTooltip(e.clientX, e.clientY, text, el));
      el.addEventListener("mousemove", (e) => moveFloatingTooltip(e.clientX, e.clientY));
      el.addEventListener("mouseleave", () => hideFloatingTooltip());
      // Keyboard/touch: anchor to the element itself rather than a cursor
      // position that doesn't exist for these input modes.
      el.addEventListener("focus", () => {
        const r = el.getBoundingClientRect();
        showFloatingTooltip(r.left + r.width / 2, r.bottom, text, el);
      });
      el.addEventListener("blur", () => hideFloatingTooltip(0));
    });
  }

  function infoHint(text, extraClass = "") {
    if (!text) return "";
    // data-hint-tip, not DaisyUI's data-tip: that CSS tooltip is a
    // position:absolute pseudo-element clipped by any scrollable ancestor
    // (the report modal, a summary card) and stacked at whatever z-index
    // its trigger's containing block has — exactly the "obscured or cut
    // off" bug this replaces. wireHintTooltips() below turns this into a
    // fixed-position, max-z-index, forced-wrap tooltip instead (see
    // utils/floatingTooltip.js for why).
    return `<span
      tabindex="0" role="button" aria-label="${escapeHTML(text)}"
      class="inline-flex items-center align-middle
             text-muted hover:text-info transition-colors cursor-help ${extraClass}"
      data-hint-tip="${escapeHTML(text)}"
    >${iconInfoSmall()}</span>`;
  }

  /**
   * The stat row shared by all three summaries. `compact` collapses the
   * 4-column grid into one wrapped row, because the modal's box is roughly
   * half the page's width and a 4-column grid there produces two cramped
   * rows of truncated numbers.
   *
   * @param {{label:string, value:string, tone?:string, hint?:string}[]} items
   * @param {string} [footer] - pre-escaped HTML for the secondary line
   */
  function renderStatBlock(items, footer = "") {
    const cells = items
      .map(
        (it) => `
          <div class="min-w-0">
            <div class="text-caption flex items-center gap-1 text-muted">
              <span>${escapeHTML(it.label)}</span>${it.hint ? infoHint(it.hint) : ""}
            </div>
            <div class="${compact ? "text-body" : "text-heading"} font-semibold tabular-nums truncate ${it.tone || ""}" ${it.title ? `title="${escapeHTML(it.title)}"` : ""}>${it.value}</div>
            ${it.sub ? `<div class="text-caption tabular-nums truncate text-muted">${it.sub}</div>` : ""}
          </div>`,
      )
      .join("");

    return `
      <section class="reports-view-summary mb-4 rounded-xl border border-base-content/10 bg-base-100/40 ${compact ? "px-3 py-2" : "px-4 py-3"}">
        <div class="${compact ? "flex flex-wrap gap-x-5 gap-y-2" : "grid grid-cols-2 sm:grid-cols-4 gap-x-5 gap-y-3"}">
          ${cells}
        </div>
        ${footer ? `<div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-muted">${footer}</div>` : ""}
      </section>`;
  }

  /**
   * A collapsed-by-default detail list. Uses <details> rather than a JS
   * toggle so it survives the innerHTML re-render in renderShell without
   * needing its open/closed state tracked in this module's state.
   *
   * Capped at MAX_DETAIL_ROWS: these lists are meant for scanning the
   * notable events in a window, and a year of a flapping target would
   * otherwise push thousands of rows into the DOM on one click.
   */
  function renderDetailList(summaryLabel, rowsHtml, total) {
    if (!total) return "";
    const shown = Math.min(total, MAX_DETAIL_ROWS);
    return `
      <details class="reports-view-details mt-4 rounded-xl border border-base-content/10 bg-base-100/30">
        <summary class="cursor-pointer select-none px-4 py-2 text-caption text-muted">
          ${escapeHTML(summaryLabel)}
          ${total > shown ? `<span class="text-muted"> ${escapeHTML(t("· showing first {{shown}} of {{total}}", { shown, total: total.toLocaleString() }))}</span>` : ""}
        </summary>
        <div class="max-h-72 overflow-y-auto border-t border-base-content/10 divide-y divide-base-content/5">
          ${rowsHtml}
        </div>
      </details>`;
  }

  /**
   * Tooltip text for a window reaching back further than precise status
   * intervals are retained, or "" when the window is fully covered.
   *
   * Returns TEXT, not markup: the caller decides where the icon hangs (see
   * the "reporting window" stat), so the same caveat can be attached to
   * whichever figure it qualifies without this function knowing the layout.
   *
   * The day count is always the server's configured value, fetched from
   * /stats/retention — it's an env-tunable cleanup setting, so a number
   * baked in here would quietly disagree with any deployment that changed
   * it, in the one place whose whole job is to be precise about coverage.
   */
  function segmentCoverageHint(startTime) {
    const days = retention?.statusSegmentDays;
    if (!Number.isFinite(days) || days <= 0) return "";
    const cutoff = Date.now() - days * 86400 * 1000;
    const rangeStart = new Date(startTime).getTime();
    if (!Number.isFinite(rangeStart) || rangeStart >= cutoff) return "";
    return t("This window reaches further back than precise status intervals are kept.\n\nDowntime, outages and maintenance/paused totals cover the last {{days}} days only. Availability % and check counts cover the full window.\n\n{{days}} days is this server's configured retention for status intervals (STAT_CLEANUP_ENTITY_STATUS_SEGMENT_MAX_AGE_DAYS); raise it to widen this coverage.", { days });
  }

  function renderAvailabilitySummary(points, statusSegments, startTime, endTime) {
    const { normal, abnormal, changeDetected, included, uptimePct: uptime } = tallyAvailability(points);

    const outage = summarizeStatus(statusSegments, STATUS.ABNORMAL);
    const maint = summarizeStatus(statusSegments, STATUS.MAINTENANCE);
    const pause = summarizeStatus(statusSegments, STATUS.PAUSED);

    // Prefer the real, segment-derived downtime. Fall back to the old
    // abnormal_count × interval estimate only when there are no abnormal
    // segments at all but the counters say there were failures — which
    // means the segments have aged out of their (shorter) retention, or
    // the backend predates returning them. The estimate is explicitly
    // labelled as one: it silently mis-reports any entity whose interval
    // has changed during the window, since it applies today's interval to
    // every historical check.
    const hasOutageSegments = outage.count > 0;
    const estimatedDowntime = currentEntityInterval && abnormal > 0
      ? abnormal * currentEntityInterval * 1000
      : null;
    const useEstimate = !hasOutageSegments && estimatedDowntime != null;
    const downtimeLabel = useEstimate ? t("Downtime (est.)") : t("Downtime");
    const downtimeValue = hasOutageSegments
      ? formatDuration(outage.totalMs)
      : useEstimate
        ? formatDuration(estimatedDowntime)
        : abnormal > 0
          ? t("{{count}} checks", { count: abnormal.toLocaleString() })
          : formatDuration(0);

    const rangeStart = new Date(startTime).getTime();
    const rangeEnd = new Date(endTime).getTime();
    const rangeMs = Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart
      ? rangeEnd - rangeStart
      : null;
    const normalPct = included > 0 ? (normal / included) * 100 : null;
    const abnormalPct = included > 0 ? (abnormal / included) * 100 : null;

    const coverageHint = segmentCoverageHint(startTime);
    const estimateHint = useEstimate
      ? t("No precise status intervals available for this window, so downtime is estimated as abnormal checks × the current check interval. That over- or under-states it for any target whose interval changed during the window.")
      : "";

    // "How long ago" is only meaningful when there is an outage in this
    // window; an ongoing one has no end to count from.
    const lastOutage = lastEpisode(statusSegments, STATUS.ABNORMAL);
    const lastOutageText = !lastOutage
      ? "—"
      : lastOutage.ongoing
        ? t("ongoing")
        : lastOutage.endMs != null
          ? t("{{duration}} ago", { duration: formatDuration(Math.max(0, Date.now() - lastOutage.endMs)) })
          : "—";

    const stats = [
      {
        label: t("Availability"),
        value: uptime == null ? "—" : `${uptime.toFixed(2)}%`,
      },
      {
        label: downtimeLabel,
        value: downtimeValue,
        tone: outage.ongoing ? "text-error" : "",
        // The coverage caveat hangs on the figures it actually qualifies,
        // rather than on one note at the bottom that the reader has to
        // map back onto the right numbers themselves.
        hint: estimateHint || coverageHint,
      },
      {
        label: t("Outages"),
        value: outage.count
          ? `${outage.count.toLocaleString()}${outage.ongoing ? t(" · ongoing") : ""}`
          : "0",
        tone: outage.ongoing ? "text-error" : "",
        hint: coverageHint,
      },
      {
        label: t("Mean outage"),
        value: outage.count && outage.totalMs ? formatDuration(outage.totalMs / outage.count) : "—",
        hint: coverageHint,
      },
      {
        label: t("Longest outage"),
        value: outage.longestMs ? formatDuration(outage.longestMs) : "—",
        hint: coverageHint,
      },
      {
        label: t("Last outage"),
        value: lastOutageText,
        tone: lastOutage?.ongoing ? "text-error" : "",
        hint: coverageHint,
      },
    ];

    const footer = [
      `<span>${t("Normal {{pct}} · {{count}} checks", { pct: normalPct == null ? "—" : `${normalPct.toFixed(2)}%`, count: normal.toLocaleString() })}</span>`,
      `<span>${t("Abnormal {{pct}} · {{count}} checks", { pct: abnormalPct == null ? "—" : `${abnormalPct.toFixed(2)}%`, count: abnormal.toLocaleString() })}</span>`,
      // Both are reported as "N × duration" rather than duration alone:
      // one 6-hour maintenance window and twelve 30-minute ones are very
      // different operationally and identical as a bare total.
      `<span>${t("Maintenance {{count}} × · {{duration}}", { count: maint.count.toLocaleString(), duration: formatDuration(maint.totalMs) })}${coverageHint ? infoHint(coverageHint, "ml-1") : ""}</span>`,
      `<span>${t("Paused {{count}} × · {{duration}}", { count: pause.count.toLocaleString(), duration: formatDuration(pause.totalMs) })}${coverageHint ? infoHint(coverageHint, "ml-1") : ""}</span>`,
      // Only shown where it can be non-zero: cd_count counts checks that
      // came back CHANGE_DETECTED, which only CHANGE_DETECTION targets
      // ever produce. On an HTTP target it's a permanent 0 and would just
      // be noise in the row.
      changeDetected > 0 || entityCheckType === "CHANGE_DETECTION"
        ? `<span>${t("Change detected · {{count}} checks", { count: changeDetected.toLocaleString() })}</span>`
        : "",
      rangeMs != null
        ? `<span>${t("{{duration}} reporting window", { duration: formatDuration(rangeMs) })}${coverageHint ? infoHint(coverageHint, "ml-1") : ""}</span>`
        : "",
    ].filter(Boolean).join("");

    return renderStatBlock(stats, footer);
  }

  /**
   * The outage/maintenance/paused episodes behind the availability
   * summary's numbers. Worth its own list because the chart can only show
   * WHERE a band falls, never why: the operator-supplied message — which
   * the segment table carries over from history — is the part that
   * actually explains an incident, and it was previously reachable only by
   * hovering the exact right pixel.
   */
  function renderOutageList(statusSegments) {
    const LABEL = {
      [STATUS.ABNORMAL]: { text: t("Abnormal"), dot: "bg-error" },
      [STATUS.MAINTENANCE]: { text: t("Maintenance"), dot: "bg-info" },
      [STATUS.PAUSED]: { text: t("Paused"), dot: "bg-base-content/40" },
    };

    const episodes = (statusSegments || [])
      .filter((s) => LABEL[Number(s.status)])
      .map((s) => {
        const a = new Date(s.startTime).getTime();
        const b = new Date(s.endTime).getTime();
        return { ...s, startMs: a, endMs: b, durationMs: b > a ? b - a : 0 };
      })
      .filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs))
      // Most recent first: a report is read to answer "what happened
      // lately", and the truncation cap below has to keep the newest rows,
      // not the oldest ones.
      .sort((a, b) => b.startMs - a.startMs);

    if (!episodes.length) return "";

    const rowsHtml = episodes
      .slice(0, MAX_DETAIL_ROWS)
      .map((s) => {
        const cfg = LABEL[Number(s.status)];
        // Native <details>: expands inline, keyboard-operable, no JS state
        // (and none to lose when the view re-renders). `name` makes it an
        // exclusive accordion in browsers that support it; elsewhere several
        // rows may stay open, which is harmless.
        const facts = [
          s.sampleCount > 0 ? `${t("Samples")} ${s.sampleCount.toLocaleString()}` : "",
          Number.isFinite(s.latencyMinMs) ? `${t("Min")} ${formatMs(s.latencyMinMs)}` : "",
          Number.isFinite(s.latencyAvgMs) ? `${t("Average")} ${formatMs(s.latencyAvgMs)}` : "",
          Number.isFinite(s.latencyMaxMs) ? `${t("Peak")} ${formatMs(s.latencyMaxMs)}` : "",
        ].filter(Boolean);
        const historyHref = notificationHistoryUrl({ entityId: currentEntityId, sinceMs: s.startMs });
        return `
          <details name="reports-episode" class="group px-4 py-2 text-caption">
            <summary class="flex items-center gap-2 flex-wrap cursor-pointer list-none select-none">
              <span class="inline-block text-faint transition-transform group-open:rotate-90" aria-hidden="true">▸</span>
              <span class="inline-block w-2 h-2 rounded-full ${cfg.dot} shrink-0"></span>
              <span class="font-medium">${cfg.text}</span>
              <span class="tabular-nums text-muted">${escapeHTML(new Date(s.startMs).toLocaleString())}</span>
              <span class="text-faint">→</span>
              <span class="tabular-nums text-muted">${s.isOpen ? escapeHTML(t("now")) : escapeHTML(new Date(s.endMs).toLocaleString())}</span>
              <span class="badge badge-ghost badge-sm tabular-nums">${escapeHTML(formatDuration(s.durationMs))}</span>
              ${s.isOpen ? `<span class="badge badge-error badge-sm">${escapeHTML(t("ongoing"))}</span>` : ""}
              ${s.message
            ? `<span class="min-w-0 basis-full truncate pl-4 font-mono text-muted group-open:hidden">${escapeHTML(s.message)}</span>`
            : ""}
            </summary>
            <div class="mt-2 pl-4 flex flex-col gap-1">
              ${s.message
            ? `<div class="font-mono break-all text-muted">${escapeHTML(s.message)}</div>`
            : ""}
              ${facts.length
            ? `<div class="flex flex-wrap gap-x-4 gap-y-1 tabular-nums text-muted">${facts.map((f) => `<span>${escapeHTML(f)}</span>`).join("")}</div>`
            : ""}
              <a class="link link-hover self-start" href="${escapeHTML(historyHref)}">${escapeHTML(t("Notification History"))} ›</a>
            </div>
          </details>`;
      })
      .join("");

    return renderDetailList("Episodes", rowsHtml, episodes.length);
  }

  function renderLatencySummary(points) {
    const rows = (points || []).filter(Boolean);
    let weighted = 0;
    let weight = 0;
    let peak = null;
    let trough = null;
    let latest = null;
    let samples = 0;
    for (const p of rows) {
      const count = Math.max(0, (Number(p.count) || 0) - (Number(p.maintenanceCount) || 0) - (Number(p.pausedCount) || 0));
      if (Number.isFinite(p.avg) && count > 0) { weighted += p.avg * count; weight += count; samples += count; }
      if (Number.isFinite(p.max)) peak = peak == null ? p.max : Math.max(peak, p.max);
      if (Number.isFinite(p.min)) trough = trough == null ? p.min : Math.min(trough, p.min);
      if (Number.isFinite(p.last)) latest = p.last;
    }

    const avg = weight ? weighted / weight : null;
    // How far the worst bucket sits above the weighted average — the tail
    // signal derivable from bucketed avg/max, short of a real percentile
    // (which needs a distribution sketch stored per bucket, not just the
    // four scalars this table keeps; see aggregation.py's merge_group).
    const peakRatio = avg && Number.isFinite(peak) && avg > 0 ? peak / avg : null;

    const excluded = rows.reduce(
      (n, p) => n + (Number(p.maintenanceCount) || 0) + (Number(p.pausedCount) || 0),
      0,
    );

    const stats = [
      { label: t("Average"), value: formatMs(avg) },
      { label: t("Min"), value: formatMs(trough) },
      { label: t("Peak"), value: formatMs(peak) },
      { label: t("Latest"), value: formatMs(latest) },
      {
        label: t("Samples"),
        value: samples ? samples.toLocaleString() : "—",
        // Explains the one thing a reader is likely to think is a bug:
        // this count not matching the Availability tab's check count.
        hint: excluded > 0
          ? t("Latency is only recorded for checks that actually ran a request.\n\n{{n}} maintenance/paused checks in this window are excluded, so this is lower than the Availability tab's check count.", { n: excluded.toLocaleString() })
          : "",
      },
    ];

    const footer = peakRatio != null
      ? `<span>${t("Peak is")} ${peakRatio.toFixed(1)}${t("× the average")}</span>`
      : "";

    return renderStatBlock(stats, footer);
  }

  function renderChangesSummary(rows) {
    const events = (rows || []).filter(Boolean);
    const methods = new Set(events.map((e) => e.changeMethod).filter(Boolean));
    const latest = events.length ? new Date(events[events.length - 1].time) : null;
    const first = events.length ? new Date(events[0].time) : null;

    // Mean gap between consecutive events — "how often does this thing
    // change" is the question a change report is usually opened to answer,
    // and it's derivable from the timestamps already fetched. Needs two
    // events to have a gap at all.
    let cadenceMs = null;
    if (events.length >= 2) {
      const firstMs = new Date(events[0].time).getTime();
      const lastMs = new Date(events[events.length - 1].time).getTime();
      if (Number.isFinite(firstMs) && Number.isFinite(lastMs) && lastMs > firstMs) {
        cadenceMs = (lastMs - firstMs) / (events.length - 1);
      }
    }

    const stats = [
      { label: t("Changes"), value: events.length.toLocaleString() },
      {
        label: t("Latest"),
        // change_key is what a change report is actually read for —
        // WHAT it changed to, not WHEN, which used to be the visually
        // dominant line with the key nowhere in the summary at all.
        value: latest && events.length
          ? escapeHTML(events[events.length - 1].changeKey ?? "—")
          : "—",
        title: latest && events.length ? events[events.length - 1].changeKey : "",
        sub: latest && Number.isFinite(latest.getTime())
          ? escapeHTML(latest.toLocaleString())
          : "",
      },
      {
        label: t("First"),
        value: first && events.length ? escapeHTML(events[0].changeKey ?? "—") : "—",
        title: first && events.length ? events[0].changeKey : "",
        sub: first && Number.isFinite(first.getTime())
          ? escapeHTML(first.toLocaleString())
          : "",
      },
      { label: t("Avg interval"), value: cadenceMs ? formatDuration(cadenceMs) : "—" },
    ];

    const footer = [
      methods.size
        ? `<span>${t("Methods · {{methods}}", { methods: [...methods].join(", ") })}</span>`
        : "",
    ].filter(Boolean).join("");

    return renderStatBlock(stats, footer);
  }

  function formatRangeContext(startTime, endTime, windowRangeKey) {
    const start = new Date(startTime);
    const end = new Date(endTime);
    const durationMs = end.getTime() - start.getTime();
    if (!Number.isFinite(durationMs) || durationMs <= 0) return "";

    const preset = RANGE_PRESETS.find((p) => p.key === windowRangeKey);
    let duration;
    if (preset) {
      duration = preset.unit === "h"
        ? t("Last {{n}}-hour range", { n: preset.n })
        : preset.unit === "d"
          ? t("Last {{n}}-day range", { n: preset.n })
          : t("Last {{n}}-year range", { n: preset.n });
    } else {
      duration = `${t("Custom range")} · ${formatDuration(durationMs)}`;
    }

    const timeZone = "Asia/Shanghai";
    const yearFormatter = new Intl.DateTimeFormat("en", { timeZone, year: "numeric" });
    const sameYear = yearFormatter.format(start) === yearFormatter.format(end);
    const formatter = new Intl.DateTimeFormat(getLanguage() || undefined, {
      timeZone,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(sameYear ? {} : { year: "numeric" }),
    });
    return `${duration} · ${formatter.format(start)} – ${formatter.format(end)} · ${timeZone}`;
  }

  function renderShell() {
    const idx = entityIndex(currentEntityId);
    const hasPrev = idx > 0;
    const hasNext = idx >= 0 && idx < entityOrder.length - 1;
    computeWindow();
    const activeRange = changeRange || { startTime: activeWindow.startTime, endTime: activeWindow.endTime };

    // "3 / 12" rather than bare arrows: with prev/next now walking the
    // tree's own order, knowing how far through that order you are is the
    // difference between navigating and guessing. Hidden when this entity
    // isn't in the order at all, where a position would be a lie.
    const positionText = idx >= 0 && entityOrder.length
      ? `${idx + 1} / ${entityOrder.length}`
      : "";

    // Build the meta line as one deduplicated set. In TAG mode the tree's
    // bucket labels ARE this entity's tags, so rendering context labels
    // and tag chips separately printed every tag twice — and a tag that
    // names the check type made it look like the check-type badge was
    // repeated as well. Everything already shown above (check type, and
    // each label once) is therefore suppressed here.
    const checkTypeLabel = getCheckTypeLabel(entityCheckType);
    const seenMeta = new Set(
      [entityCheckType, entityCheckType.replaceAll("_", " "), checkTypeLabel]
        .filter(Boolean)
        .map((s) => s.toLowerCase()),
    );
    const metaParts = [];
    for (const label of currentContextLabels) {
      const key = String(label).toLowerCase();
      if (!label || seenMeta.has(key)) continue;
      seenMeta.add(key);
      metaParts.push(
        `<span class="truncate">${escapeHTML(label)}</span>`,
      );
    }
    for (const tag of splitTags(currentEntityTags)) {
      const key = tag.toLowerCase();
      if (seenMeta.has(key)) continue;
      seenMeta.add(key);
      metaParts.push(
        `<span class="badge badge-ghost badge-sm">${escapeHTML(tag)}</span>`,
      );
    }

    mountEl.innerHTML = `
      <section class="reports-view-header mb-4">
        <div class="flex items-start justify-between gap-3 min-w-0">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-title font-semibold truncate" data-reports-entity-name>
                ${escapeHTML(currentEntityName || t("Target #{{id}}", { id: currentEntityId }))}
              </span>
              ${entityCheckType
        ? `<span class="badge badge-ghost badge-sm shrink-0">${escapeHTML(checkTypeLabel)}</span>`
        : ""
      }
            </div>

            ${currentEntityUrl
        ? `<div class="text-caption mt-0.5 min-w-0 text-muted">
                <a href="${escapeHTML(currentEntityUrl)}" target="_blank" rel="noopener noreferrer"
                   class="inline-flex items-center gap-1 max-w-full min-w-0
                          hover:text-info hover:underline transition-colors"
                   title="${escapeHTML(currentEntityUrl)}">
                  <span class="truncate min-w-0 font-mono">${escapeHTML(currentEntityUrl)}</span>
                  <span class="shrink-0 opacity-70 [&>svg]:w-3 [&>svg]:h-3">${iconExternal()}</span>
                </a>
              </div>`
        : ""
      }

            ${metaParts.length
        ? `<div class="flex items-center gap-x-2 gap-y-1 flex-wrap mt-1 text-caption min-w-0 text-muted">${metaParts.join("")}</div>`
        : ""
      }
          </div>

          <div class="flex items-center gap-1 shrink-0">
            ${positionText
        ? `<span class="text-caption tabular-nums mr-1 whitespace-nowrap text-muted">${escapeHTML(positionText)}</span>`
        : ""
      }
            <button type="button" data-reports-nav="prev"
              class="btn btn-sm btn-ghost btn-square" ${hasPrev ? "" : "disabled"}
              title="${t("Previous target")}" aria-label="${t("Previous target")}">${iconPrevious()}</button>
            <button type="button" data-reports-nav="next"
              class="btn btn-sm btn-ghost btn-square" ${hasNext ? "" : "disabled"}
              title="${t("Next target")}" aria-label="${t("Next target")}">${iconNext()}</button>
          </div>
        </div>
      </section>

      <div class="reports-view-toolbar flex items-center justify-between gap-x-4 gap-y-2 mb-3 flex-wrap">
        <div role="tablist" class="tabs tabs-bordered tabs-sm shrink-0">
          ${availableMetrics.map(
        (m) => `
              <a role="tab" data-reports-metric="${m}"
                class="tab ${m === metric ? "tab-active" : ""}">${metricLabel(m)}</a>
            `,
      ).join("")}
        </div>

        <div class="w-full min-w-0 sm:w-auto">
          ${renderReportsTimePicker({
            rangeKey,
            customStart,
            customEnd,
            activeWindow,
            granularityLabel,
          })}
        </div>
      </div>

            ${metric === "changes"
        ? `
        <div class="reports-view-subtoolbar min-h-[1.5rem] mb-3 flex items-center justify-between gap-2 text-caption">
          <span class="text-muted">${t("Changes · {{granularity}} view", { granularity: granularityLabel(granularity) })}</span>
          ${changeRangeStack.length
          ? `
              <div class="flex items-center gap-2">
                <span class="text-muted">${new Date(activeRange.startTime).toLocaleString()} – ${new Date(activeRange.endTime).toLocaleString()}</span>
                <button type="button" data-change-zoom-out class="btn btn-sm btn-ghost gap-1">${iconPrevious()} ${t("Back")}</button>
                ${changeRangeStack.length > 1
            ? `<button type="button" data-change-zoom-reset class="link link-hover text-muted">${t("Reset")}</button>`
            : ""
          }
              </div>
            `
          : ""
        }
        </div>
      `
        : `
        <div class="reports-view-context mb-3">
          <div class="text-caption font-medium">${metricLabel(metric)} · ${granularityContextLabel(granularity)}</div>
          <div class="text-caption text-muted">${formatRangeContext(activeRange.startTime, activeRange.endTime, activeWindow.rangeKey)}</div>
        </div>
      `
      }

      <div data-reports-summary></div>

      <section class="reports-view-chart min-w-0 rounded-xl border border-base-content/10 bg-base-100/30 p-3">
        <div data-reports-chart class="w-full ${metric === "changes" ? "min-h-[110px]" : "min-h-[280px] flex items-center justify-center"}">
          <span class="loading loading-spinner loading-sm opacity-50"></span>
        </div>
      </section>

      <div data-reports-details></div>
    `;

    bindShellEvents();
  }

  function bindShellEvents() {
    mountEl.querySelector('[data-reports-nav="prev"]')?.addEventListener("click", () => navigate(-1));
    mountEl.querySelector('[data-reports-nav="next"]')?.addEventListener("click", () => navigate(1));

    mountEl.querySelectorAll("[data-reports-metric]").forEach((el) => {
      el.addEventListener("click", () => {
        metric = el.getAttribute("data-reports-metric");
        autoMetric = false;
        notifyStateChange();
        renderShell();
        loadAndRender();
      });
    });

    // Range, granularity and the custom dates all change what the window is,
    // so they share one path: drop any Changes zoom (it was a subset of the
    // old window), redraw, fetch, and tell the host.
    const applyWindowChange = () => {
      resetChangeZoom();
      notifyStateChange();
      renderShell();
      loadAndRender();
    };

    bindReportsTimePicker(mountEl, {
      isCurrentRange: (key) => key === rangeKey,
      onRange: (key) => {
        if (key === rangeKey) return;
        if (key === CUSTOM_KEY && !(customStart && customEnd)) {
          // Seed the absolute inputs with the currently displayed window.
          customStart = activeWindow.startTime;
          customEnd = activeWindow.endTime;
        }
        rangeKey = key;
        applyWindowChange();
        if (key === CUSTOM_KEY) mountEl.querySelector("[data-reports-time-toggle]")?.focus();
      },
      onGranularity: (value) => {
        granularityMode = value;
        applyWindowChange();
      },
      onCustomApply: (start, end) => {
        customStart = Number.isFinite(start) ? new Date(start).toISOString() : null;
        customEnd = Number.isFinite(end) ? new Date(end).toISOString() : null;
        rangeKey = CUSTOM_KEY;
        applyWindowChange();
        // false = rejected (the message is shown in the panel): the picker
        // keeps its panel open instead of hiding the message.
        return !activeWindow?.error;
      },
    });

    // The breadcrumb row itself is always present in the Changes tab (see
    // renderShell) so this row never appears/disappears and shifts the
    // chart below it — only its content (placeholder vs. Back/Reset)
    // changes with zoom depth, which is why these re-render the whole
    // shell rather than patching just the chart, unlike the cluster click
    // handling in renderChangeChart below.
    //
    // Back pops one level (changeRangeStack is a full undo stack, so this
    // supports any zoom depth, not just one level); Reset jumps straight
    // to the unzoomed granularity view. Those two only produce different
    // results once the stack is more than one deep — at depth 1, popping
    // the single entry IS the unzoomed view — so renderShell only renders
    // the Reset control past depth 1, rather than showing two controls
    // that would currently do the same thing.
    mountEl.querySelector("[data-change-zoom-out]")?.addEventListener("click", () => {
      changeRange = changeRangeStack.pop() || null;
      // A stack that just became empty means we've popped back to the
      // base level — force null rather than leave changeRange holding the
      // (numerically equivalent, but semantically stale) full-range object
      // that was pushed when the first zoom happened.
      if (!changeRangeStack.length) changeRange = null;
      renderShell();
      loadAndRender();
    });
    mountEl.querySelector("[data-change-zoom-reset]")?.addEventListener("click", () => {
      changeRangeStack = [];
      changeRange = null;
      renderShell();
      loadAndRender();
    });
  }

  function navigate(delta) {
    const idx = entityIndex(currentEntityId);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= entityOrder.length) return;

    const key = entityOrder[nextIdx];
    const match = /^entity-(\d+)$/.exec(key);
    if (!match) return;

    currentEntityId = Number(match[1]);
    const entityChange = onEntityChange?.(currentEntityId);
    if (entityChange && typeof entityChange === "object") {
      currentEntityName = entityChange.name || "";
      entityCheckType = entityChange.checkType || "";
      currentEntityInterval = Number.isFinite(Number(entityChange.interval)) && Number(entityChange.interval) > 0
        ? Number(entityChange.interval)
        : null;
      // Absent keys mean "this caller doesn't supply these" (the dashboard
      // modal may not), so they clear rather than persist — a stale URL or
      // group label from the PREVIOUS target under the new target's name is
      // worse than showing nothing.
      currentEntityUrl = entityChange.url || "";
      currentEntityTags = entityChange.tags || "";
      currentContextLabels = Array.isArray(entityChange.contextLabels)
        ? entityChange.contextLabels
        : [];
      // Refresh the escape-hatch link for whichever entity is now focused —
      // it's caller-supplied (see reportsModalShell.js), so a caller that
      // doesn't use it (reportsPageShell.js, which IS the full report
      // already) simply never sets this key and the link stays hidden.
      if ("openFullReportUrl" in entityChange) {
        currentOpenFullReportUrl = entityChange.openFullReportUrl;
      }
      availableMetrics = entityCheckType === "CHANGE_DETECTION"
        ? METRICS
        : METRICS.filter((m) => m !== "changes");
      if (!availableMetrics.includes(metric)) metric = "availability";
    } else {
      currentEntityName = entityChange || "";
      currentEntityUrl = "";
      currentEntityTags = "";
      currentContextLabels = [];
    }
    resetChangeZoom();
    renderShell();
    loadAndRender();
  }

  async function loadAndRender() {
    const token = ++loadToken;
    const chartEl = mountEl.querySelector("[data-reports-chart]");
    if (!chartEl) return;

    // Measure the actual plot width so the SVG's viewBox matches what's
    // really rendered — a hardcoded default here is what caused the chart
    // to render narrower than its container (viewBox/box aspect-ratio
    // mismatch under the default preserveAspectRatio) and made the
    // x-axis label count fixed regardless of how much room there was.
    const chartWidth = Math.max(280, Math.floor(chartEl.clientWidth) || 720);
    // Keep the resize guard's baseline in step with what was actually
    // drawn, so the next observation compares against a real value rather
    // than one measured before the shell existed.
    lastChartWidth = Math.floor(chartEl.clientWidth);

    const { startTime, endTime } = activeWindow || computeWindow();

    // Fire-and-forget, once per view: it only feeds an advisory caption,
    // so it must not delay or block the chart. It does have to trigger one
    // redraw when it lands, though — otherwise a report opened straight
    // onto a year-long window shows segment-derived totals with no note
    // saying they only cover the recent tail, until the user happens to
    // click something. Re-rendered only when there's actually a retention
    // figure to report, so the common case costs nothing extra.
    if (!retentionRequested) {
      retentionRequested = true;
      reportsData.fetchRetention?.().then((r) => {
        retention = r;
        if (!r) return;
        // Real retention can change which granularities are allowed for
        // the window (the defaults before it arrives are conservative), so
        // recompute; rebuild the toolbar only if that actually changed.
        const before = activeWindow;
        computeWindow();
        if (before && (before.granularity !== activeWindow.granularity
          || before.allowed.join() !== activeWindow.allowed.join())) {
          renderShell();
        }
        loadAndRender();
      }).catch(() => { });
    }

    try {
      let svg = "";
      if (metric === "availability") {
        const [series, statusSegments] = await Promise.all([
          reportsData.fetchAvailability({
            entityIds: [currentEntityId],
            startTime,
            endTime,
            granularity,
          }),
          reportsData.fetchStatusSegments({
            entityIds: [currentEntityId],
            startTime,
            endTime,
          }),
        ]);
        if (token !== loadToken) return; // a newer request superseded this one
        const points = series[currentEntityId] || [];
        const segments = statusSegments[currentEntityId] || [];
        mountEl.querySelector("[data-reports-summary]")?.replaceChildren();
        const summaryEl = mountEl.querySelector("[data-reports-summary]");
        if (summaryEl) {
          summaryEl.innerHTML = renderAvailabilitySummary(points, segments, startTime, endTime);
          wireHintTooltips(summaryEl);
        }
        // The episodes list is the LAST section of the Availability tab
        // (below the chart), not part of the summary block above it.
        const detailsEl = mountEl.querySelector("[data-reports-details]");
        if (detailsEl) detailsEl.innerHTML = renderOutageList(segments);
        svg = buildAvailabilityChartSvg(
          points,
          segments,
          granularity,
          chartWidth,
        );
      } else if (metric === "latency") {
        const [series, statusSegments] = await Promise.all([
          reportsData.fetchLatencyHistory({
            entityIds: [currentEntityId],
            startTime,
            endTime,
            granularity,
          }),
          reportsData.fetchStatusSegments({
            entityIds: [currentEntityId],
            startTime,
            endTime,
          }),
        ]);
        if (token !== loadToken) return;
        const points = series[currentEntityId] || [];
        if (autoMetric) {
          autoMetric = false;
          if (isLatencySeriesEmpty(points)) {
            metric = "availability";
            renderShell();
            loadAndRender();
            return;
          }
        }
        const segments = statusSegments[currentEntityId] || [];
        const summaryEl = mountEl.querySelector("[data-reports-summary]");
        if (summaryEl) {
          summaryEl.innerHTML = renderLatencySummary(points);
          wireHintTooltips(summaryEl);
        }
        svg = buildLatencyHistoryChartSvg(
          points,
          segments,
          granularity,
          chartWidth,
        );
      } else {
        // One fetch per entity+granularity, always at the full default
        // range — zooming (see renderChangeChart below) re-renders from
        // this same cache with a narrower startTime/endTime rather than
        // re-fetching, since a zoomed window is always a subset of it.
        if (!changeSeriesCache) {
          changeSeriesCache = await reportsData.fetchChangeHistory({
            entityIds: [currentEntityId],
            startTime,
            endTime,
            granularity,
          });
        }
        if (token !== loadToken) return;
        // The current zoom level, whatever its depth — buildChangeHistoryChartSvg
        // doesn't know or care whether this is the top level or three clicks deep,
        // it just clusters whatever's inside this window.
        const activeRange = changeRange || { startTime, endTime };
        const summaryEl = mountEl.querySelector("[data-reports-summary]");
        if (summaryEl) {
          summaryEl.innerHTML = renderChangesSummary(changeSeriesCache[currentEntityId] || []);
          wireHintTooltips(summaryEl);
        }
        svg = buildChangeHistoryChartSvg(
          changeSeriesCache[currentEntityId] || [],
          granularity,
          activeRange.startTime,
          activeRange.endTime,
          chartWidth,
        );
      }
      if (token !== loadToken) return;
      if (metric === "changes") {
        renderChangeChart(chartEl, svg, { startTime, endTime });
      } else {
        chartEl.innerHTML = svg;
        attachChartInteractions(chartEl);
      }
    } catch (err) {
      if (token !== loadToken) return;
      chartEl.innerHTML = `<div class="text-body text-error p-4">${escapeHTML(t("Failed to load report: {{error}}", { error: err.message || String(err) }))}</div>`;
    }
  }

  /**
   * Mount the changes-tab chart and wire clicks (and Enter/Space, for
   * keyboard users — the cluster marks are role="button") on multi-event
   * cluster markers from buildChangeHistoryChartSvg to zoom the chart into
   * that cluster's own time span. The breadcrumb ("Back"/"Reset to X
   * view") lives in renderShell instead of here — it's a fixed row that's
   * always present in the Changes tab so entering/exiting a zoom never
   * shifts this chart up or down; that's why a zoom click below re-renders
   * the whole shell rather than just patching chartEl.
   *
   * @param {HTMLElement} chartEl
   * @param {string} svg
   * @param {{startTime:string, endTime:string}} fullRange - the granularity's
   *   full default range: the outer bound a zoom can't exceed, and the
   *   target when resetting.
   */
  function renderChangeChart(chartEl, svg, fullRange) {
    chartEl.innerHTML = svg;
    attachChartInteractions(chartEl);

    const outerRange = changeRange || fullRange;
    chartEl.querySelectorAll("[data-change-cluster]").forEach((el) => {
      const zoomIntoCluster = () => {
        const startMs = new Date(el.getAttribute("data-cluster-start")).getTime();
        const endMs = new Date(el.getAttribute("data-cluster-end")).getTime();
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return;

        // Pad the cluster's own span so its events aren't pinned exactly to
        // the plot edges, but never past the range already showing — zooming
        // in should always narrow, never widen, the visible window.
        const span = Math.max(1, endMs - startMs);
        const pad = Math.max(span * 0.15, 5 * 60 * 1000);
        const outerStartMs = new Date(outerRange.startTime).getTime();
        const outerEndMs = new Date(outerRange.endTime).getTime();
        const nextStartMs = Math.max(outerStartMs, startMs - pad);
        const nextEndMs = Math.min(outerEndMs, endMs + pad);

        changeRangeStack.push(outerRange);
        changeRange = {
          startTime: new Date(nextStartMs).toISOString(),
          endTime: new Date(nextEndMs).toISOString(),
        };
        renderShell();
        loadAndRender();
      };

      el.addEventListener("click", zoomIntoCluster);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          zoomIntoCluster();
        }
      });
    });
  }

  /**
   * Focus a different entity.
   *
   * `extra` is a trailing object rather than three more positional
   * parameters so existing four-argument callers keep working unchanged.
   * Its keys default to empty rather than to the current values: an
   * omitted url/tag/context means "this caller doesn't supply these", and
   * carrying the PREVIOUS target's URL or group label under the new
   * target's name would be worse than showing nothing.
   *
   * @param {number} id
   * @param {string} [name]
   * @param {string} [checkType]
   * @param {number|null} [interval]
   * @param {{url?: string, tags?: string, contextLabels?: string[]}} [extra]
   */
  function setEntity(id, name = "", checkType = "", interval = null, extra = {}) {
    currentEntityId = id;
    currentEntityName = name;
    entityCheckType = checkType;
    currentEntityUrl = extra.url || "";
    currentEntityTags = extra.tags || "";
    currentContextLabels = Array.isArray(extra.contextLabels) ? extra.contextLabels : [];
    currentEntityInterval = Number.isFinite(Number(interval)) && Number(interval) > 0
      ? Number(interval)
      : null;
    availableMetrics = entityCheckType === "CHANGE_DETECTION"
      ? METRICS
      : METRICS.filter((m) => m !== "changes");
    if (!availableMetrics.includes(metric)) metric = "availability";
    resetChangeZoom();
    renderShell();
    loadAndRender();
  }

  function refresh() {
    // Slide the window forward (it ends "now"), then redraw and refetch.
    // The Changes cache belongs to the old window, so drop it (the zoom
    // stack stays: its ranges are still inside the new window).
    changeSeriesCache = null;
    renderShell();
    loadAndRender();
  }
  function getState() {
    return {
      entityId: currentEntityId,
      metric,
      // Effective bucket size for the current window; granularityMode is
      // what the user chose ("auto" or explicit) and what belongs in a URL.
      granularity,
      granularityMode,
      rangeKey,
      customStart,
      customEnd,
    };
  }

  /**
   * Replace the prev/next order without changing the focused entity —
   * e.g. the reports tree switched group/tag/flat mode. Only re-renders
   * the shell (prev/next enabled state, position counter, context line),
   * not the chart: none of the report DATA depends on tree mode.
   *
   * A mode switch changes the context label as well as the order (the same
   * target reads "Production" in group mode and "prod · edge" in tag mode,
   * and nothing at all in flat mode), so both update together here rather
   * than leaving the header describing the mode the tree just left.
   *
   * @param {string[]} order
   * @param {{contextLabels?: string[]}} [opts] - omitted contextLabels
   *   clears the line rather than keeping the outgoing mode's label
   */
  function setEntityOrder(order, opts = {}) {
    entityOrder = Array.isArray(order) ? order : [];
    currentContextLabels = Array.isArray(opts.contextLabels) ? opts.contextLabels : [];
    // renderShell() replaces the chart mount with a loading spinner; must redraw.
    renderShell();
    loadAndRender();
  }

  // Chart width is measured at draw time (see loadAndRender), so both a real
  // window resize and an in-container targetbar resize/toggle need a redraw.
  //
  // WIDTH only, deliberately. ResizeObserver fires on height changes too,
  // and the mount grows taller whenever an Episodes / Change events
  // <details> is opened — which re-entered loadAndRender, replaced the
  // summary's innerHTML, and snapped the drawer shut ~120ms after the user
  // clicked it. Nothing about the SVG depends on height, so a height-only
  // change has no redraw to do.
  let resizeDebounce = null;
  let lastChartWidth = null;
  function measureChartWidth() {
    const chartEl = mountEl.querySelector("[data-reports-chart]");
    return chartEl ? Math.floor(chartEl.clientWidth) : null;
  }
  function onLayoutResize() {
    const width = measureChartWidth();
    // null means the chart isn't mounted yet (first observation fires
    // before the shell renders); let that through so the initial draw
    // isn't suppressed by a stale comparison.
    if (width !== null && width === lastChartWidth) return;
    lastChartWidth = width;
    clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(loadAndRender, 120);
  }
  window.addEventListener("resize", onLayoutResize);

  // The Reports targetbar changes the report panel width without changing
  // the window size. Observe this view's actual mount width so the SVG is
  // regenerated with the newly available space.
  const viewResizeObserver = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(onLayoutResize)
    : null;
  viewResizeObserver?.observe(mountEl);

  function destroy() {
    window.removeEventListener("resize", onLayoutResize);
    viewResizeObserver?.disconnect();
    clearTimeout(resizeDebounce);
  }

  renderShell();
  loadAndRender();

  function refreshI18n() {
    renderShell();
    loadAndRender();
  }

  if (typeof window !== "undefined") {
    window.addEventListener("ug:reports-i18n-refresh", refreshI18n);
  }

  return {
    setEntity,
    setEntityOrder,
    refresh,
    refreshI18n,
    destroy,
    getState,
  };
}