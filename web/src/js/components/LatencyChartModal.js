/**
 * Full latency chart popup (axes, grid, avg line, max envelope).
 *
 * Data source:
 *   /api/v1/stats/latency/batch/timespan
 *
 * The modal consumes already converted LatencyPoint[] data.
 * It does NOT fetch data itself.
 *
 * This is the heavy half (chart SVG + modal DOM) and is loaded on demand. The cache that
 * the sparkline fills on every render, and the click binder, live in ./latencyChartCache.js.
 *
 * New API row:
 * {
 *   bucket_start,
 *   status,
 *   latency_avg_ms,
 *   latency_max_ms,
 *   latency_last_ms,
 *   count
 * }
 */

import {
  seriesExtent,
  seriesLatencyStats,
  apiRowsToLatencySeries,
} from "../utils/latencySeries.js";

import {
  buildLatencyHistoryChartSvg,
  attachChartInteractions,
  bindLegendToggles,
  legendRow,
  latencySeriesLegendItems,
  statusLegendItems,
} from "../reports/reportsCharts.js";

import { escapeHTML } from "../utils/html.js";
import { t } from "../i18n.js";
import {
  iconClose,
  iconExternal,
  iconFullscreen,
  iconFullscreenExit,
} from "../utils/icons.js";
import {
  normalizeSlots,
  getCachedLatency,
  getLatencyFetchedAt,
  getReportsDataGetter,
} from "./latencyChartCache.js";

/**
 * @typedef {{
 *   time: string|null,
 *   avg: number,
 *   last: number,
 *   max: number,
 *   status: number,
 *   index: number
 * }} LatencyPoint
 */

/**
 * Estimate the real bucket duration of a series, in milliseconds.
 *
 * The backend compresses rows into at most `scheduler.max_blocks` blocks
 * (a runtime setting), so the bucket size depends on both the timespan and
 * that setting, and is NOT tied to the "hour"/"day" label granularity.
 * Nothing here assumes a particular max_blocks value: the size is derived
 * from the data itself. The median of positive deltas between consecutive
 * bucket starts is robust against missing buckets and a few merged blocks.
 *
 * @param {Array} series
 * @returns {number} NaN when it cannot be estimated
 */
export function estimateBucketMs(series) {
  const times = (series || [])
    .map((p) => (p && p.time ? Date.parse(p.time) : NaN))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);

  const deltas = [];
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - times[i - 1];
    if (d > 0) deltas.push(d);
  }
  if (!deltas.length) return NaN;

  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length / 2)];
}

/**
 * Hours from a timespan label such as "12h" / "0.5h" (see getTimeSpanLabel).
 *
 * @param {string} timeSpan
 * @returns {number} NaN when the label is not an hour count
 */
export function parseTimeSpanHours(timeSpan) {
  const m = String(timeSpan || "").trim().match(/^(\d+(?:\.\d+)?)\s*h$/i);
  return m ? Number(m[1]) : NaN;
}

/**
 * The time window the chart covers: the FULL configured timespan, ending
 * where the sparkline's data ends.
 *
 * The sparkline is labelled "12h ... now" and always stands for the whole
 * window, even if the first hours have no latency rows (paused,
 * maintenance, not yet monitored). So the window must come from the
 * timespan, not from where the samples happen to start, otherwise a
 * 12h window with samples only in its last 7h would be shown as 7h.
 *
 * End = when those rows were requested (never earlier than the newest
 * bucket). Start = end - timespan (never later than the oldest bucket, so
 * no sample is ever squeezed against the edge).
 *
 * Without a parseable timespan, falls back to the span of the samples.
 *
 * @param {Array} series
 * @param {number} bucketMs see estimateBucketMs
 * @param {string} timeSpan label such as "12h"
 * @param {number|null} fetchedAt epoch ms, see setLatencyFetchedAt
 * @returns {{startMs:number,endMs:number}|null}
 */
export function chartWindow(series, bucketMs, timeSpan, fetchedAt) {
  const times = (series || [])
    .map((p) => (p && p.time ? Date.parse(p.time) : NaN))
    .filter(Number.isFinite);

  const tail = Number.isFinite(bucketMs) && bucketMs > 0
    ? bucketMs
    : 60 * 60 * 1000;
  const firstMs = times.length ? Math.min(...times) : NaN;
  const lastMs = times.length ? Math.max(...times) : NaN;

  const hours = parseTimeSpanHours(timeSpan);
  const anchored = Number.isFinite(fetchedAt) ? fetchedAt : NaN;

  if (Number.isFinite(hours) && hours > 0 && (Number.isFinite(anchored) || times.length)) {
    let endMs = Number.isFinite(anchored) ? anchored : lastMs + tail;
    if (Number.isFinite(lastMs)) endMs = Math.max(endMs, lastMs);
    let startMs = endMs - hours * 60 * 60 * 1000;
    if (Number.isFinite(firstMs)) startMs = Math.min(startMs, firstMs);
    return { startMs, endMs };
  }

  if (!times.length) return null;
  return { startMs: firstMs, endMs: lastMs + tail };
}

/**
 * Precise status intervals (Abnormal / Maintenance / Paused) for the
 * chart's window, fetched through the Reports data layer so the modal and
 * the Reports page share one source: entity_status_segment, clipped to the
 * requested window by the backend.
 *
 * @param {string} key cache key, e.g. "entity-12"
 * @param {{startMs:number,endMs:number}|null} win
 * @returns {Promise<Array|null>} null when segments cannot be fetched
 */
async function fetchWindowStatusSegments(key, win) {
  const reportsData = getReportsDataGetter()?.() || null;
  const entityId = entityIdFromKey(key);

  if (!reportsData || entityId == null || !win) {
    return null;
  }

  try {
    const bySegments = await reportsData.fetchStatusSegments({
      entityIds: [entityId],
      startTime: new Date(win.startMs).toISOString(),
      endTime: new Date(win.endMs).toISOString(),
    });
    return bySegments[entityId] || [];
  } catch (err) {
    console.warn("[LatencyChartModal] status segments unavailable:", err);
    return null;
  }
}

/**
 * @param {string|null|undefined} t
 * @returns {string}
 */
function fmtTime(t) {
  if (!t) return "";

  const s = String(t).replace(
    "T",
    " ",
  );

  /*
   * ISO:
   * 2026-08-25 03:38:00+00:00
   *
   * Display:
   * 08-25 03:38
   */

  if (s.length >= 16) {
    return s.slice(5, 16);
  }

  if (s.length >= 19) {
    return s.slice(0, 19);
  }

  return s.slice(0, 16);
}

/**
 * @param {number} n
 * @returns {string}
 */
function fmtMs(n) {
  if (!Number.isFinite(n)) {
    return "—";
  }

  if (n >= 1000) {
    return t("{{n}}s", { n: (n / 1000).toFixed(2) });
  }

  return t("{{n}}ms", { n: Math.round(n) });
}

/**
 * Label granularity for a timespan such as "12h", "24h", "48h".
 *
 * Parsed numerically: the old regex only knew a fixed list of labels,
 * so e.g. "48h" fell through to "day".
 *
 * @param {string} [timeSpan]
 * @returns {"hour"|"day"|"month"}
 */
export function inferGranularityFromTimeSpan(timeSpan = "") {
  const text = String(timeSpan).trim().toLowerCase();
  const m = text.match(/^(\d+(?:\.\d+)?)\s*h/);

  if (m) {
    const hours = Number(m[1]);
    // Up to 30 days the backend serves minute/hour rows.
    if (hours <= 24 * 30) return "hour";
    if (hours <= 24 * 365) return "day";
    return "month";
  }

  if (/(month|monthly)/.test(text)) return "month";
  if (/(week|weekly|day|daily)/.test(text)) return "day";
  if (/hour/.test(text)) return "hour";

  return "day";
}

function entityIdFromKey(key) {
  if (key == null) return null;
  const text = String(key).trim();
  const match = text.match(/(?:^|\D)(\d+)(?:\D|$)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function buildReportUrlForKey(key) {
  const entityId = entityIdFromKey(key);
  if (entityId == null) return "";
  return `/reports.html?entity_ids=${encodeURIComponent(entityId)}`;
}

/**
 * Build detailed SVG chart.
 *
 * Unlike the old block-based implementation, the new latency API
 * already returns time buckets. Therefore every LatencyPoint has
 * its own real timestamp and the X axis is based directly on time.
 *
 * @param {LatencyPoint[]} series
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
export function buildDetailChartSvg(
  series,
  width = 720,
  height = 280,
) {
  const points = (series || [])
    .filter(Boolean);

  if (points.length < 1) {
    return `
      <div class="text-body p-4 text-muted">
        ${t("No latency samples in this window.")}
      </div>
    `.trim();
  }

  const padL = 60;   // room for 12px y-axis labels up to "100.00s" (typography scale)
  const padR = 16;
  const padT = 16;
  const padB = 36;

  const innerW =
    width - padL - padR;

  const innerH =
    height - padT - padB;

  const { min, max } =
    seriesExtent(points);

  /*
   * Add a little headroom.
   */
  const yMin =
    Math.max(0, min * 0.95);

  const yMax =
    max * 1.05 || 1;

  /*
   * Use actual timestamps for X positioning.
   */
  const timestamps =
    points.map((p) => {
      const value = Date.parse(
        p.time || "",
      );

      return Number.isFinite(value)
        ? value
        : null;
    });

  const validTimes =
    timestamps.filter(
      (value) =>
        Number.isFinite(value),
    );

  let timeMin = validTimes.length
    ? Math.min(...validTimes)
    : 0;

  let timeMax = validTimes.length
    ? Math.max(...validTimes)
    : 1;

  /*
   * If there is only one bucket, avoid division by zero.
   * Give it a small virtual time range so the point is centered.
   */
  if (timeMax <= timeMin) {
    timeMin -=
      30 * 60 * 1000;

    timeMax +=
      30 * 60 * 1000;
  }

  function xAt(point) {
    const ts = Date.parse(
      point.time || "",
    );

    if (!Number.isFinite(ts)) {
      return (
        padL +
        innerW / 2
      );
    }

    const t =
      (ts - timeMin) /
      (timeMax - timeMin || 1);

    return (
      padL +
      t * innerW
    );
  }

  function yAt(ms) {
    const t =
      (ms - yMin) /
      (yMax - yMin || 1);

    return (
      padT +
      innerH * (1 - t)
    );
  }

  /**
   * @type {{
   *   x: number,
   *   yAvg: number,
   *   yMax: number,
   *   p: LatencyPoint
   * }[]}
   */
  const placed = points.map(
    (p) => ({
      x: xAt(p),
      yAvg: yAt(p.avg),
      yMax: yAt(p.max),
      p,
    }),
  );

  /*
   * With real timestamps there is no artificial "slot gap".
   * The X coordinate preserves the actual time distance
   * between buckets.
   */

  const avgPts =
    placed
      .map(
        (pt) =>
          `${pt.x.toFixed(1)},${pt.yAvg.toFixed(1)}`,
      )
      .join(" ");

  const maxPts =
    placed
      .map(
        (pt) =>
          `${pt.x.toFixed(1)},${pt.yMax.toFixed(1)}`,
      )
      .join(" ");

  const avgArea =
    placed.length >= 1
      ? `${placed[0].x.toFixed(1)},${(
        padT + innerH
      ).toFixed(1)} ` +
      avgPts +
      ` ${placed[
        placed.length - 1
      ].x.toFixed(1)},${(
        padT + innerH
      ).toFixed(1)}`
      : "";

  const avgChart =
    avgPts &&
      placed.length >= 2
      ? `
        <polygon
          points="${avgArea}"
          class="fill-info/10"
        />

        <polyline
          points="${avgPts}"
          fill="none"
          class="stroke-info"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
        />
      `
      : "";

  const maxChart =
    maxPts &&
      placed.length >= 2
      ? `
        <polyline
          points="${maxPts}"
          fill="none"
          class="stroke-warning/70"
          stroke-width="1.25"
          stroke-dasharray="4 3"
          stroke-linejoin="round"
        />
      `
      : "";

  /*
   * One dot per bucket.
   */
  const dots =
    placed
      .map((pt) => {
        const tip =
          escapeHTML(
            `${fmtTime(
              pt.p.time,
            )}\n${t("avg {{avg}} · last {{last}} · max {{max}}", {
              avg: fmtMs(pt.p.avg),
              last: fmtMs(pt.p.last),
              max: fmtMs(pt.p.max),
            })}`,
          );

        return `
          <circle
            cx="${pt.x.toFixed(1)}"
            cy="${pt.yAvg.toFixed(1)}"
            r="3"
            class="fill-info stroke-base-100"
            stroke-width="1"
          >
          </circle>
          <title>${tip}</title>
        `;
      })
      .join("");

  /*
   * Y grid + labels.
   */
  const yTicks = 4;
  let yGrid = "";

  for (
    let t = 0;
    t <= yTicks;
    t++
  ) {
    const ms =
      yMin +
      ((yMax - yMin) * t) /
      yTicks;

    const y = yAt(ms);

    yGrid += `
      <line
        x1="${padL}"
        y1="${y.toFixed(1)}"
        x2="${(
        padL + innerW
      ).toFixed(1)}"
        y2="${y.toFixed(1)}"
        class="stroke-base-content/15"
        stroke-width="1"
      />

      <text
        x="${padL - 6}"
        y="${(y + 4).toFixed(1)}"
        text-anchor="end"
        class="fill-current text-muted text-caption"
        font-family="var(--font-mono)"
      >${escapeHTML(
        fmtMs(ms),
      )}</text>
    `;
  }

  /*
   * X labels.
   *
   * Show first / middle / last actual buckets.
   */
  const xLabelPoints = [];

  if (placed.length) {
    xLabelPoints.push(
      placed[0],
    );

    if (placed.length > 2) {
      xLabelPoints.push(
        placed[
        Math.floor(
          placed.length / 2,
        )
        ],
      );
    }

    if (placed.length > 1) {
      xLabelPoints.push(
        placed[
        placed.length - 1
        ],
      );
    }
  }

  const xLabels =
    xLabelPoints
      .map(
        (pt) => `
        <text
          x="${pt.x.toFixed(1)}"
          y="${(height - 10).toFixed(1)}"
          text-anchor="middle"
          class="fill-current text-muted text-caption"
          font-family="var(--font-mono)"
        >${escapeHTML(
          fmtTime(pt.p.time),
        )}</text>
      `,
      )
      .join("");

  /*
   * Axes.
   */
  const axes = `
    <line
      x1="${padL}"
      y1="${padT}"
      x2="${padL}"
      y2="${padT + innerH}"
      class="stroke-base-content/40"
      stroke-width="1.25"
    />

    <line
      x1="${padL}"
      y1="${padT + innerH}"
      x2="${padL + innerW}"
      y2="${padT + innerH}"
      class="stroke-base-content/40"
      stroke-width="1.25"
    />
  `;

  return `
    <svg
      viewBox="0 0 ${width} ${height}"
      class="w-full h-auto text-base-content"
      role="img"
      aria-label="${escapeHTML(t("Latency detail chart"))}"
    >
      ${yGrid}
      ${axes}
      ${maxChart}
      ${avgChart}
      ${dots}
      ${xLabels}

      <text
        x="${padL}"
        y="${height - 2}"
        class="fill-current text-muted text-caption"
      >${t("time →")}</text>
    </svg>
  `.trim();
}

/**
 * Create modal lazily.
 *
 * @returns {HTMLDialogElement}
 */
function ensureModal() {
  let dlg =
    document.getElementById(
      "latency-chart-modal",
    );

  if (dlg) {
    return dlg;
  }

  dlg =
    document.createElement(
      "dialog",
    );

  dlg.id =
    "latency-chart-modal";

  dlg.className = "modal";

  dlg.innerHTML = `
    <div class="modal-box max-w-3xl w-[min(96vw,60rem)] bg-base-100 p-3 pt-2" data-role="modal-box">
      <div class="flex items-center justify-between gap-2 min-w-0 mb-2">
        <div class="min-w-0 flex-1"></div>

        <div class="flex items-center gap-0 shrink-0">
          <a
            href=""
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-xs btn-ghost btn-square hidden"
            title="${escapeHTML(t("Open full report"))}"
            aria-label="${escapeHTML(t("Open full report"))}"
            data-i18n="[title]Open full report;[aria-label]Open full report"
            data-role="report-link"
          >${iconExternal()}</a>

          <button
            type="button"
            class="btn btn-xs btn-ghost btn-square"
            title="${escapeHTML(t("Fullscreen"))}"
            aria-label="${escapeHTML(t("Fullscreen"))}"
            data-i18n="[title]Fullscreen;[aria-label]Fullscreen"
            data-role="fullscreen-toggle"
          >${iconFullscreen()}</button>

          <form method="dialog" class="contents">
            <button
              type="submit"
              class="btn btn-xs btn-ghost btn-square"
              title="${escapeHTML(t("Close"))}"
              aria-label="${escapeHTML(t("Close"))}"
              data-i18n="[title]Close;[aria-label]Close"
            >${iconClose()}</button>
          </form>
        </div>
      </div>

      <div class="flex items-center gap-2 min-w-0">
        <h2 class="text-title font-semibold truncate" data-role="title">${t("Latency")}</h2>
        <span class="badge badge-ghost badge-sm shrink-0">${t("Latency")}</span>
      </div>

      <p class="text-caption mt-2 mb-3 font-mono text-muted" data-role="subtitle"></p>
      <section class="reports-view-chart min-w-0 rounded-xl border border-base-content/10 bg-base-100/30 p-3">
        <div class="w-full overflow-x-auto" data-role="chart"></div>

        <div class="w-full flex flex-wrap justify-end gap-3 mt-3 text-caption text-muted" data-role="legend"></div>
      </section>
    </div>

    <form method="dialog" class="modal-backdrop">
      <button>${t("close")}</button>
    </form>
  `;

  document.body.appendChild(dlg);
  bindFullscreenToggle(dlg);

  return dlg;
}

/** Default modal-box size classes (must stay in sync with the template above). */
const MODAL_BOX_DEFAULT =
  "modal-box max-w-3xl w-[min(96vw,60rem)] bg-base-100 p-3 pt-2";
const MODAL_BOX_FULLSCREEN =
  "modal-box max-w-none w-[100vw] h-[100dvh] max-h-[100dvh] rounded-none m-0 bg-base-100 p-3 pt-2 overflow-y-auto";

/**
 * Wire fullscreen toggle on a dialog that has [data-role="fullscreen-toggle"]
 * and [data-role="modal-box"].
 *
 * Size is restored only on the next open (not on close) so the close
 * animation is not interrupted by a shrink-to-default layout change.
 *
 * @param {HTMLDialogElement} dlg
 */
function bindFullscreenToggle(dlg) {
  const btn = dlg.querySelector('[data-role="fullscreen-toggle"]');
  const box = dlg.querySelector('[data-role="modal-box"]');
  if (!btn || !box) return;

  let fullscreen = false;

  function applyChrome() {
    btn.innerHTML = fullscreen ? iconFullscreenExit() : iconFullscreen();
    // Keep English keys in data-i18n so language switches re-translate the
    // tooltip without a hard refresh; apply the current locale immediately.
    const key = fullscreen ? "Exit fullscreen" : "Fullscreen";
    btn.setAttribute("data-i18n", `[title]${key};[aria-label]${key}`);
    btn.setAttribute("title", t(key));
    btn.setAttribute("aria-label", t(key));
    btn.setAttribute("aria-pressed", fullscreen ? "true" : "false");
  }

  function applySize() {
    box.className = fullscreen ? MODAL_BOX_FULLSCREEN : MODAL_BOX_DEFAULT;
  }

  function apply() {
    applySize();
    applyChrome();
  }

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    fullscreen = !fullscreen;
    apply();
  });

  // On close: only clear the flag + chrome. Leave the box size alone so the
  // dialog can fade out at its current size. Size is restored on next open.
  dlg.addEventListener("close", () => {
    if (!fullscreen) return;
    fullscreen = false;
    applyChrome();
  });

  // Called by openLatencyChartModal before showModal so a previous
  // fullscreen session does not leak into the next open.
  dlg.__resetFullscreen = () => {
    fullscreen = false;
    apply();
  };

  apply();
}

/**
 * Open latency detail modal.
 *
 * @param {string} key
 * @param {{
 *   title?: string,
 *   timeSpan?: string,
 *   series?: LatencyPoint[],
 *   slots?: Array<LatencyPoint|null>,
 *   rows?: Array
 * }} [fallback]
 */
export function openLatencyChartModal(
  key,
  fallback = {},
) {
  let entry =
    getCachedLatency(key);

  /*
   * Allow caller to provide data directly as a fallback.
   */
  if (!entry) {
    let series = [];

    if (
      Array.isArray(
        fallback.series,
      )
    ) {
      series =
        fallback.series.filter(
          Boolean,
        );
    } else if (
      Array.isArray(
        fallback.slots,
      )
    ) {
      series =
        normalizeSlots(
          fallback.slots,
        );
    } else if (
      Array.isArray(
        fallback.rows,
      )
    ) {
      series =
        apiRowsToLatencySeries(
          fallback.rows,
        );
    }

    entry = {
      series,
      title:
        fallback.title ||
        t("Latency"),
      timeSpan:
        fallback.timeSpan ||
        "",
    };
  }

  const series =
    (entry.series || [])
      .filter(Boolean);

  console.debug(
    "[LatencyChartModal] open:",
    {
      key: String(key),
      points: series.length,
      title: entry.title,
      timeSpan: entry.timeSpan,
      series,
    },
  );

  // Status-only buckets (maintenance/paused) have avg === null and must
  // not be counted as 0ms samples in the summary line.
  const latencySeries = series.filter(
    (p) => Number.isFinite(p.avg),
  );

  const stats =
    latencySeries.length
      ? seriesLatencyStats(
        latencySeries,
      )
      : {
        avg: NaN,
        last: NaN,
        max: NaN,
        min: NaN,
        n: 0,
      };

  const dlg =
    ensureModal();

  const titleEl =
    dlg.querySelector(
      '[data-role="title"]',
    );

  const subEl =
    dlg.querySelector(
      '[data-role="subtitle"]',
    );

  const chartEl =
    dlg.querySelector(
      '[data-role="chart"]',
    );

  const legendEl =
    dlg.querySelector(
      '[data-role="legend"]',
    );

  const reportLinkEl =
    dlg.querySelector(
      '[data-role="report-link"]',
    );

  const reportUrl =
    buildReportUrlForKey(
      String(key || ""),
    );

  if (reportLinkEl) {
    if (reportUrl) {
      reportLinkEl.href = reportUrl;
      reportLinkEl.classList.remove("hidden");
    } else {
      reportLinkEl.removeAttribute("href");
      reportLinkEl.classList.add("hidden");
    }
  }

  if (titleEl) {
    titleEl.textContent =
      entry.title ||
      t("Latency");
  }

  if (subEl) {
    const span =
      entry.timeSpan
        ? t("{{span}} → now · ", { span: t(String(entry.timeSpan), {}, String(entry.timeSpan)) })
        : "";

    subEl.textContent =
      `${span}` +
      t("mean {{avg}} · last {{last}} · max {{max}} · min {{min}} · n={{n}}", {
        avg: fmtMs(stats.avg),
        last: fmtMs(stats.last),
        max: fmtMs(stats.max),
        min: fmtMs(stats.min),
        n: latencySeries.length,
      });
  }

  if (legendEl) {
    // "latency": same remembered toggles as the Reports latency chart.
    legendEl.innerHTML = legendRow([
      ...latencySeriesLegendItems(),
      ...statusLegendItems(),
    ], "latency");
  }

  // Restore default size before showing (fullscreen was left intact on close
  // so the close animation was not interrupted by a shrink).
  dlg.__resetFullscreen?.();

  // Open first: the chart is sized from its container, which is 0 wide while hidden.
  if (typeof dlg.showModal === "function") {
    dlg.showModal();
  } else {
    dlg.setAttribute("open", "");
  }

  if (chartEl) {
    const timeSpan = entry.timeSpan || fallback.timeSpan || "";
    const granularity = inferGranularityFromTimeSpan(timeSpan);
    const bucketMs = estimateBucketMs(series);
    const win = chartWindow(
      series,
      bucketMs,
      timeSpan,
      entry.fetchedAt ?? getLatencyFetchedAt(),
    );

    // Guards against a slow response from an earlier open landing on top
    // of the chart of a newer one.
    const token = (dlg.__latencyLoadToken = (dlg.__latencyLoadToken || 0) + 1);

    // The SVG is generated at the container's width (1 user unit = 1 px), so its
    // 12px labels are really 12px. A fixed 720-wide viewBox scaled down to a phone
    // screen would shrink them to about half.
    const chartWidth = () => Math.max(320, Math.round(chartEl.clientWidth) || 720);
    let lastSegments = [];
    let lastWidth = 0;

    const draw = (statusSegments) => {
      lastSegments = statusSegments;
      lastWidth = chartWidth();
      chartEl.innerHTML =
        buildLatencyHistoryChartSvg(
          series,
          statusSegments,
          granularity,
          lastWidth,
          300,
          {
            includeLegend: false,
            bucketMs,
            domain: win,
          },
        );

      attachChartInteractions(
        chartEl,
      );

      if (legendEl) {
        bindLegendToggles(
          legendEl,
          chartEl,
        );
      }
    };

    // Latency first (already in memory), status bands as soon as the
    // Reports endpoint answers.
    draw([]);

    // Re-draw when the container's width changes (rotation, window resize).
    if (typeof ResizeObserver === "function") {
      chartEl.__latencyResize?.disconnect();
      chartEl.__latencyResize = new ResizeObserver(() => {
        if (token !== dlg.__latencyLoadToken) return;
        if (chartEl.clientWidth === 0) return; // dialog closed
        if (Math.abs(chartWidth() - lastWidth) > 2) draw(lastSegments);
      });
      chartEl.__latencyResize.observe(chartEl);
    }

    fetchWindowStatusSegments(key, win).then((segments) => {
      if (token !== dlg.__latencyLoadToken) return;
      if (segments === null) {
        if (subEl) subEl.textContent += t(" · status bands unavailable");
        return;
      }
      draw(segments);
    });
  }
}
