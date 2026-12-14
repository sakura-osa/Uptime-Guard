/**
 * Light half of the latency chart popup: the series cache the sparkline fills on every render,
 * the "fetched at" clock, and the delegated click binder.
 *
 * The heavy half (chart SVG + modal DOM, see ./LatencyChartModal.js, and the reports chart
 * code it pulls in) is loaded on demand, so the dashboard's first paint does not pay for it.
 * Keep this file free of imports from ../reports/ and ./LatencyChartModal.js (except the
 * dynamic import below).
 */

import { apiRowsToLatencySeries } from "../utils/latencySeries.js";
import { lazyModule } from "../utils/lazyModule.js";
import { t } from "../i18n.js";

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
 * @typedef {{
 *   series: LatencyPoint[],
 *   title: string,
 *   timeSpan: string
 * }} CachedLatency
 */

/** @type {Map<string, CachedLatency>} */
const cache = new Map();

/**
 * Normalize an already converted latency series.
 *
 * Slots may contain null values because the sparkline preserves
 * gaps between time buckets.
 *
 * The modal only needs actual LatencyPoint values.
 *
 * @param {Array} slots
 * @returns {LatencyPoint[]}
 */
export function normalizeSlots(slots) {
  if (!Array.isArray(slots)) {
    return [];
  }

  return slots.filter(
    (point) =>
      point &&
      typeof point === "object",
  );
}

/**
 * Source of the Reports data layer (see reports/reportsData.js).
 *
 * Injected by bindLatencyChartModal() as a getter because app.js
 * re-creates `reportsData` whenever the endpoints change.
 *
 * @type {(() => (ReturnType<typeof import("../reports/reportsData.js").createReportsData>|null))|null}
 */
let getReportsData = null;

/**
 * Epoch ms at which the dashboard requested the latency rows currently on
 * screen, i.e. the end ("now") of the window the sparkline covers.
 * Set by app.js whenever fresh data arrives.
 *
 * @type {number|null}
 */
let latencyFetchedAt = null;

/**
 * @param {number|null|undefined} ms
 */
export function setLatencyFetchedAt(ms) {
  latencyFetchedAt = Number.isFinite(Number(ms)) ? Number(ms) : null;
}

/**
 * @param {string|number} key
 * @returns {CachedLatency & { fetchedAt?: number|null } | undefined}
 */
export function getCachedLatency(key) {
  return cache.get(String(key));
}

/** @returns {number|null} */
export function getLatencyFetchedAt() {
  return latencyFetchedAt;
}

/** @returns {typeof getReportsData} */
export function getReportsDataGetter() {
  return getReportsData;
}

/**
 * Cache latency series for later modal opening.
 *
 * Supported payload formats:
 *
 *   { series: LatencyPoint[] }
 *
 *   { slots: Array<LatencyPoint|null> }
 *
 *   { rows: API rows[] }
 *
 * `slots` is the format currently produced by LatencySparkline.
 *
 * @param {string} key
 * @param {{
 *   series?: LatencyPoint[],
 *   slots?: Array<LatencyPoint|null>,
 *   rows?: Array,
 *   title?: string,
 *   timeSpan?: string
 * }} payload
 */
export function cacheLatencySeries(
  key,
  payload = {},
) {
  if (key == null || key === "") {
    return;
  }

  let series = [];

  if (Array.isArray(payload.series)) {
    series = payload.series.filter(Boolean);
  } else if (Array.isArray(payload.slots)) {
    /*
     * LatencySparkline passes `slots`.
     *
     * slots may contain null entries representing missing
     * buckets. The detailed modal uses the actual points only.
     */
    series = normalizeSlots(
      payload.slots,
    );
  } else if (Array.isArray(payload.rows)) {
    series =
      apiRowsToLatencySeries(
        payload.rows,
      );
  }

  cache.set(String(key), {
    series,
    title: payload.title || "",
    timeSpan:
      payload.timeSpan || "",
    fetchedAt:
      payload.fetchedAt ?? latencyFetchedAt,
  });
}

const chartModal = lazyModule(() => import("./LatencyChartModal.js"));

/**
 * Event delegation:
 * click sparkline chart body → open detail modal (loaded on first use).
 *
 * @param {ParentNode} [root=document]
 * @param {{
 *   getReportsData?: () => (object|null),
 *   toast?: (msg: string, type?: string) => void
 * }} [opts]
 *   getReportsData: returns the live Reports data layer, used to fetch the
 *   precise status segments shown in the chart.
 *   toast: reports a failed lazy load.
 */
export function bindLatencyChartModal(
  root = document,
  { getReportsData: reportsDataGetter = null, toast } = {},
) {
  if (reportsDataGetter) {
    getReportsData = reportsDataGetter;
  }

  if (root.__latencyChartModalBound) {
    return;
  }

  root.__latencyChartModalBound = true;
  chartModal.prefetch();

  root.addEventListener("click", (ev) => {
    const target = ev.target;

    if (!(target instanceof Element)) {
      return;
    }

    const chartHit = target.closest("[data-latency-chart]");

    if (!chartHit) {
      return;
    }

    const wrap = chartHit.closest(".latency-sparkline");

    const key =
      wrap?.getAttribute("data-latency-key") ||
      chartHit.getAttribute("data-latency-key");

    if (!key) {
      return;
    }

    ev.preventDefault();
    ev.stopPropagation();

    // A failed load is reported here and ignored by the caller; an error thrown by
    // openLatencyChartModal() itself surfaces in the console.
    chartModal.load().then(
      ({ openLatencyChartModal }) => openLatencyChartModal(key),
      () => toast?.(t("Could not load this feature. Reload the page and try again."), "error"),
    );
  });
}
