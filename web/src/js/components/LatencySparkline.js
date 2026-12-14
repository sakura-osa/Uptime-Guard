/**
 * Inline latency sparkline under the status bar (Layout A).
 *
 * Tooltip roles:
 * - Chevron / summary row: series-level stats
 *   (mean / last / max / min)
 * - Point <title> on circles only: that sample's values
 * - Click affordance: visual ⤢ only
 *
 * Data source:
 * - opts.latencyRows: dedicated stats latency API
 * - blocks: legacy parameter is retained for function compatibility,
 *   but is NOT used for latency.
 */

import {
  apiRowsToLatencySlots,
  seriesExtent,
  seriesLatencyStats,
} from "../utils/latencySeries.js";
import { STATUS } from "../config/constants.js";
import { normalizeStatus } from "../utils/blocks.js";

import {
  escapeHTML,
} from "../utils/html.js";
import { t } from "../i18n.js";

import {
  cacheLatencySeries,
} from "./latencyChartCache.js";

const CHEVRON_DOWN = `
<svg
  xmlns="http://www.w3.org/2000/svg"
  viewBox="0 0 16 16"
  width="1em"
  height="1em"
  class="inline-block shrink-0 align-middle"
  aria-hidden="true"
  fill="currentColor"
  style="width:1em;height:1em;font-size:inherit"
>
  <path d="M3.2 5.8a.85.85 0 0 1 1.2.06L8 9.7l3.6-3.84a.85.85 0 1 1 1.24 1.16l-4.2 4.48a.85.85 0 0 1-1.24 0l-4.2-4.48a.85.85 0 0 1 .06-1.22z"/>
</svg>
`;

const SPARKLINE_GAP_STATUSES = new Set([
  STATUS.MAINTENANCE,
  STATUS.PAUSED,
]);

function slotX(
  index,
  slotCount,
  width,
) {
  if (slotCount <= 1) {
    return width / 2;
  }

  return (
    index /
    (slotCount - 1)
  ) * width;
}

/**
 * @param {{ avg: number, last: number, max: number, time?: string|null }} p
 * @returns {string}
 */
function pointTipText(p) {
  const when =
    p.time
      ? String(p.time)
          .replace("T", " ")
          .slice(0, 19)
      : "";

  const a =
    Math.round(p.avg);

  const l =
    Math.round(p.last);

  const m =
    Math.round(p.max);

  const body =
    a === l && l === m
      ? t("{{ms}} ms", { ms: a })
      : t("avg {{avg}} · last {{last}} · max {{max}} ms", { avg: a, last: l, max: m });

  return when
    ? `${when}\n${body}`
    : body;
}

function buildSvg(slots, width, height, windowOpts = {}) {
  const list = Array.isArray(slots) ? slots : [];

  /**
   * Plottable sample: finite avg, and not a soft status (maintenance/paused).
   * Soft rows are omitted so wall-clock gaps open under the status-bar band.
   * Safety: if almost every row is soft, fall back to finite-avg only so the
   * drawer never goes blank from coarse status labeling on latency buckets.
   */
  const finiteRows = list.filter((p) => p && Number.isFinite(p.avg));
  const softCount = finiteRows.filter((p) =>
    SPARKLINE_GAP_STATUSES.has(normalizeStatus(p.status)),
  ).length;
  const softDominates =
    finiteRows.length > 0 && softCount / finiteRows.length >= 0.85;

  function isPlottable(p) {
    if (!p || !Number.isFinite(p.avg)) return false;
    if (softDominates) return true;
    if (SPARKLINE_GAP_STATUSES.has(normalizeStatus(p.status))) return false;
    return true;
  }

  const usable = list.filter(isPlottable);
  if (usable.length < 2) {
    return "";
  }

  const { min, max } = seriesExtent(usable);
  const padY = 2;
  const innerH = height - padY * 2;

  const parseTs = (p) =>
    p && p.time != null && p.time !== ""
      ? Date.parse(String(p.time))
      : NaN;

  const timestamps = usable.map(parseTs);
  const validTs = timestamps.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);

  // Prefer explicit window (same timespan as status bar); else data extent.
  let tMin = Number(windowOpts.startMs);
  let tMax = Number(windowOpts.endMs);
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax) || tMax <= tMin) {
    tMin = validTs.length ? validTs[0] : 0;
    tMax = validTs.length ? validTs[validTs.length - 1] : 1;
  }
  if (tMax <= tMin) {
    tMin -= 30 * 60 * 1000;
    tMax += 30 * 60 * 1000;
  }

  const useTimeX = validTs.length >= 2;

  // Median consecutive gap on sorted times → break line across maintenance holes.
  const deltas = [];
  for (let i = 1; i < validTs.length; i++) {
    const d = validTs[i] - validTs[i - 1];
    if (d > 0) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const medianDelta = deltas.length
    ? deltas[Math.floor(deltas.length / 2)]
    : NaN;
  // Require a clear hole (not one missed bucket). Floor avoids 0-median blowups.
  const gapBreak =
    Number.isFinite(medianDelta) && medianDelta > 0
      ? Math.max(medianDelta * 2.5, medianDelta + 60 * 1000)
      : Infinity;

  const placed = [];
  for (let i = 0; i < usable.length; i++) {
    const p = usable[i];
    const ts = timestamps[i];
    const ty = (p.avg - min) / (max - min || 1);
    const y = padY + innerH * (1 - ty);
    const x =
      useTimeX && Number.isFinite(ts)
        ? ((ts - tMin) / (tMax - tMin || 1)) * width
        : slotX(i, usable.length, width);
    placed.push({ x, y, p, ts });
  }

  // Sort by time when using time axis so segment breaks follow wall clock.
  if (useTimeX) {
    placed.sort(
      (a, b) =>
        (Number.isFinite(a.ts) ? a.ts : 0) - (Number.isFinite(b.ts) ? b.ts : 0),
    );
  }

  let segments = [];
  let cur = [];
  for (const pt of placed) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      const dt =
        Number.isFinite(pt.ts) && Number.isFinite(prev.ts)
          ? pt.ts - prev.ts
          : 0;
      if (dt > gapBreak) {
        segments.push(cur);
        cur = [];
      }
    }
    cur.push(pt);
  }
  if (cur.length) segments.push(cur);

  // Safety: never leave a blank SVG when we have enough samples.
  const drawable = segments.filter((seg) => seg.length >= 2);
  if (!drawable.length && placed.length >= 2) {
    segments = [placed];
  } else {
    segments = drawable.length ? drawable : segments;
  }

  const polylines = segments
    .filter((seg) => seg.length >= 2)
    .map((seg) => {
      const pts = seg
        .map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
        .join(" ");
      const area =
        `${seg[0].x.toFixed(1)},${height} ` +
        pts +
        ` ${seg[seg.length - 1].x.toFixed(1)},${height}`;
      return `
          <polygon
            points="${area}"
            class="fill-info/15 pointer-events-none"
          />
          <polyline
            points="${pts}"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linejoin="round"
            stroke-linecap="round"
            vector-effect="non-scaling-stroke"
            class="pointer-events-none"
          />
        `;
    })
    .join("");

  return `
    <svg
      viewBox="0 0 ${width} ${height}"
      preserveAspectRatio="none"
      class="w-full h-full block text-info pointer-events-none"
      role="img"
      aria-label="${t("Latency sparkline")}"
    >
      ${polylines}
    </svg>
  `.trim();
}


function formatLatencyTip(stats) {
  const a =
    Math.round(stats.avg);

  const l =
    Math.round(stats.last);

  const mx =
    Math.round(stats.max);

  const mn =
    Math.round(stats.min);

  const n =
    stats.n || 0;

  if (
    a === l &&
    l === mx &&
    mn === a
  ) {
    return {
      summary:
        t("Latency {{ms}}ms avg", { ms: a }),

      detail:
        n
          ? t("{{n}} samples · flat window", { n })
          : t("flat window"),

      tip:
        t("Window mean {{ms}}ms · all samples similar (n={{n}})", { ms: a, n }),
    };
  }

  return {
    summary:
      t("Latency {{ms}}ms avg", { ms: a }),

    detail:
      t("last {{last}} · max {{max}} · min {{min}} ms", { last: l, max: mx, min: mn }),

    tip:
      t("mean {{avg}}ms · last {{last}}ms · max {{max}}ms · min {{min}}ms · n={{n}}", {
        avg: a, last: l, max: mx, min: mn, n,
      }),
  };
}

export function renderTimeSpanRow(
  timeSpanLabel,
) {
  return `
    <div
      class="flex justify-between items-center
             text-caption text-muted
             px-0.5 leading-none h-4"
    >
      <span class="truncate min-w-0">
        ${escapeHTML(
          String(
            timeSpanLabel || "",
          ),
        )}
      </span>

      <span class="shrink-0">
        ${t("now")}
      </span>
    </div>
  `.trim();
}

/**
 * @param {Array} blocks
 * @param {{
 *   height?: number,
 *   width?: number,
 *   expanded?: boolean,
 *   entityKey?: string,
 *   timeSpan?: string,
 *   showLabel?: boolean,
 *   title?: string,
 *   latencyRows?: Array
 * }} [opts]
 */
export function renderLatencySparkline(
  blocks,
  opts = {},
) {
  const height =
    Math.max(
      16,
      Number(opts.height) || 28,
    );

  const width =
    Math.max(
      40,
      Number(opts.width) || 240,
    );

  const expanded =
    opts.expanded === true;

  const showLabel =
    opts.showLabel === true;

  const timeSpan =
    opts.timeSpan != null
      ? String(opts.timeSpan)
      : "";

  const title =
    opts.title != null
      ? String(opts.title)
      : "";

  /**
   * ONLY latency source.
   */
  const latencyRows =
    Array.isArray(
      opts.latencyRows,
    )
      ? opts.latencyRows
      : [];

  // console.log(
  //   "[LatencySparkline] opts:",
  //   opts,
  // );

  // console.log(
  //   "[LatencySparkline] latencyRows:",
  //   latencyRows,
  // );

  /**
   * Convert dedicated API rows into chart slots.
   *
   * Do NOT use blocks here.
   */
  const slots =
    apiRowsToLatencySlots(
      latencyRows,
    );

  const series =
    slots.filter(Boolean);

  // console.log(
  //   "[LatencySparkline] slots:",
  //   slots,
  // );

  // console.log(
  //   "[LatencySparkline] series:",
  //   series,
  // );

  if (
    opts.entityKey != null &&
    opts.entityKey !== ""
  ) {
    cacheLatencySeries(
      String(
        opts.entityKey,
      ),
      {
        slots,

        title:
          title ||
          String(
            opts.entityKey,
          ),

        timeSpan,
      },
    );
  }

  /**
   * Keep the drawer visible even when there are fewer than two samples.
   */
  if (!series.length) {
    return `
      <details
        class="latency-sparkline group/lat overflow-visible"
        ${expanded ? "open" : ""}
        ${
          opts.entityKey != null &&
          opts.entityKey !== ""
            ? `data-latency-key="${escapeHTML(
                String(
                  opts.entityKey,
                ),
              )}"`
            : ""
        }
      >
        <summary
          class="cursor-pointer list-none grid
                 grid-cols-[1fr_auto_1fr]
                 items-center gap-1
                 text-caption text-muted
                 hover:text-base-content
                 select-none px-0.5 leading-none
                 h-4 min-h-[1rem]
                 overflow-visible
                 [&::-webkit-details-marker]:hidden"
        >
          <span class="truncate min-w-0 text-left">
            ${escapeHTML(timeSpan)}
          </span>

          <span
            class="inline-flex items-center justify-center
                   text-caption text-muted"
          >
            ${CHEVRON_DOWN}
          </span>

          <span class="shrink-0 text-right">
            ${t("now")}
          </span>
        </summary>

        <div
          class="w-full px-0.5 pb-0.5 pt-0.5
                 text-caption text-muted"
        >
          ${t("No latency samples")}
        </div>
      </details>
    `.trim();
  }

  const stats =
    seriesLatencyStats(
      series,
    );

  const {
    summary,
    detail,
    tip,
  } =
    formatLatencyTip(
      stats,
    );

  const summaryEsc =
    escapeHTML(summary);

  const detailEsc =
    escapeHTML(detail);

  const tipText =
    escapeHTML(tip);

  const timespanHours = Number(opts.timespanHours);
  const endMs = Number(opts.windowEndMs);
  const windowEnd = Number.isFinite(endMs) && endMs > 0 ? endMs : Date.now();
  const windowStart =
    Number.isFinite(timespanHours) && timespanHours > 0
      ? windowEnd - timespanHours * 3600 * 1000
      : undefined;

  const svg =
    buildSvg(
      slots,
      width,
      height,
      {
        startMs: windowStart,
        endMs: windowEnd,
      },
    );

  const openAttr =
    expanded
      ? " open"
      : "";

  const keyAttr =
    opts.entityKey != null &&
    opts.entityKey !== ""
      ? ` data-latency-key="${escapeHTML(
          String(
            opts.entityKey,
          ),
        )}"`
      : "";

  const tipClasses =
    "tooltip tooltip-bottom before:whitespace-nowrap before:text-caption";

  const chevron = `
    <span
      class="inline-flex items-center justify-center
             transition-transform
             group-open/lat:rotate-180
             text-caption leading-none"
    >
      ${CHEVRON_DOWN}
    </span>
  `;

  const middle =
    showLabel
      ? `
        <span
          class="${tipClasses}
                 flex items-center justify-center
                 gap-0.5 shrink-0
                 font-mono tabular-nums
                 text-caption text-muted
                 hover:text-info transition-colors px-1"
          data-tip="${tipText}"
        >
          <span class="text-muted">
            ${t("Latency")}
          </span>

          <span>
            ${escapeHTML(
              t("{{ms}}ms avg", { ms: Math.round(stats.avg) }),
            )}
          </span>

          ${chevron}
        </span>
      `
      : `
        <span
          class="${tipClasses}
                 flex items-center justify-center
                 shrink-0
                 text-caption text-muted
                 hover:text-info transition-colors
                 min-w-[1.25rem]
                 min-h-[1rem]
                 px-1"
          data-tip="${tipText}"
          aria-label="${tipText}"
        >
          ${chevron}
        </span>
      `;

  return `
    <details
      class="latency-sparkline group/lat
             overflow-visible"
      ${openAttr}
      ${keyAttr}
    >
      <summary
        class="cursor-pointer list-none
               grid grid-cols-[1fr_auto_1fr]
               items-center gap-1
               text-caption text-muted
               hover:text-base-content
               select-none px-0.5
               leading-none h-4
               min-h-[1rem]
               overflow-visible
               [&::-webkit-details-marker]:hidden"
      >
        <span
          class="truncate min-w-0 text-left"
        >
          ${escapeHTML(timeSpan)}
        </span>

        ${middle}

        <span
          class="shrink-0 text-right"
        >
          ${t("now")}
        </span>
      </summary>

      <div
        class="w-full px-0.5
               pb-0.5 pt-0.5
               space-y-0.5"
      >
        <div
          class="flex items-center
                 justify-between
                 text-caption
                 text-muted
                 px-0.5 gap-2"
        >
          <span
            class="font-mono tabular-nums
                   shrink-0"
          >
            ${summaryEsc}
          </span>

          <span
            class="text-muted
                   tabular-nums
                   truncate text-right"
          >
            ${detailEsc}
          </span>
        </div>

        <div
          class="w-full relative
                 group/chart cursor-pointer"
          style="height:${height}px"
          data-latency-chart
          role="button"
          aria-label="${escapeHTML(t("Open full latency chart"))}"
        >
          ${svg}

          <span
            class="pointer-events-none
                   absolute right-0.5 top-0
                   text-caption
                   text-muted
                   group-hover/chart:text-base-content"
          >
            ⤢
          </span>
        </div>
      </div>
    </details>
  `.trim();
}

/**
 * Lightweight host for IntersectionObserver-based paint (P1).
 * Real SVG is built in utils/lazySparkline.js when the host is visible.
 */
export function renderLatencySparklinePlaceholder(opts = {}) {
  const height = Math.max(16, Number(opts.height) || 28);
  const expanded = opts.expanded === true;
  const entityId =
    opts.entityId != null ? String(opts.entityId) : "";
  const entityKey =
    opts.entityKey != null ? String(opts.entityKey) : entityId;
  const timeSpan =
    opts.timeSpan != null ? String(opts.timeSpan) : "";
  const title =
    opts.title != null ? String(opts.title) : "";
  const timespanHours = Number(opts.timespanHours);
  const hoursAttr =
    Number.isFinite(timespanHours) && timespanHours > 0
      ? String(timespanHours)
      : "";

  // Match final <details> footprint so timed refresh does not jump row height:
  // collapsed → summary only (~h-4 / 1rem); expanded → summary + chart + padding.
  const minH = expanded ? height + 24 : 16;

  return `
    <div
      class="latency-sparkline-host min-w-0 w-full"
      data-latency-lazy="1"
      data-latency-entity="${entityId.replace(/"/g, "&quot;")}"
      data-latency-key="${entityKey.replace(/"/g, "&quot;")}"
      data-latency-timespan="${timeSpan.replace(/"/g, "&quot;")}"
      data-latency-timespan-hours="${hoursAttr.replace(/"/g, "&quot;")}"
      data-latency-title="${title.replace(/"/g, "&quot;")}"
      data-latency-height="${height}"
      data-latency-expanded="${expanded ? "1" : "0"}"
      style="min-height:${minH}px;height:${minH}px"
      aria-hidden="true"
    ></div>
  `.trim();
}
