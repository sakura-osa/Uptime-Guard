/**
 * reportsCharts.js
 *
 * Reports module — chart layer. Pure: normalized series → SVG string.
 * Visual language deliberately matches components/LatencyChartModal.js's
 * buildDetailChartSvg (same axis/grid colors, same dot+title tooltip
 * pattern, same daisyUI semantic color tokens) so the Reports page reads
 * as the same product, not a bolted-on second style.
 *
 * NOT a thin wrapper around buildDetailChartSvg itself, though — that
 * function's x-axis label formatter (fmtTime) is hardcoded to "MM-DD
 * HH:MM", which is wrong for month/year buckets (a monthly aggregate
 * showing "01-01 00:00" reads as a specific day, not "the whole month").
 * This file re-implements the same drawing approach with a granularity-
 * aware label formatter instead of forking/parametrizing that file and
 * risking the live recent-window chart.
 */

import { escapeHTML } from "../utils/html.js";
import { t, N_, getLanguage } from "../i18n.js";
import { uptimeLevel } from "../utils/uptimeLevel.js";
import { STATUS } from "../config/constants.js";
import { persistence } from "../state/persistence.js";
import { decodeLegendMask, encodeLegendMask } from "./reportsLegendMask.js";
import {
  showFloatingTooltip,
  moveFloatingTooltip,
  hideFloatingTooltip,
} from "../utils/floatingTooltip.js";

/** BCP-47 tag for Intl date formatting — follows the in-app language, not the browser UI locale. */
function appLocale() {
  return getLanguage() || "en";
}

function formatDate(d, options) {
  return d.toLocaleDateString(appLocale(), { timeZone: "Asia/Shanghai", ...options });
}

function formatDateTime(d, options) {
  return d.toLocaleString(appLocale(), { timeZone: "Asia/Shanghai", ...options });
}

const PAD_L = 60;   // room for 12px y-axis labels up to "100.00s" (typography scale)
const PAD_R = 16;
const PAD_T = 16;
const PAD_B = 36;

// Below this pixel gap, two change events on the time axis are visually
// indistinguishable (and unclickable as separate targets) regardless of
// granularity, so buildChangeHistoryChartSvg merges them into one cluster
// marker instead of drawing overlapping dots. See clusterizeEvents.
const MIN_EVENT_CLUSTER_GAP_PX = 14;

// How close (in SVG units, ~px) the pointer must be to a change mark before
// the chart snaps to it and focuses its list rows. Without a limit the
// nearest mark wins from anywhere in the SVG, so merely crossing the chart
// on the way to the list re-targets (and scrolls) the list.
const CHANGE_SNAP_MAX_DX = 20;
const CHANGE_SNAP_MAX_DY = 24;

// buildChangeHistoryChartSvg's own compact vertical rhythm. Unlike the
// availability/latency charts below (which fill PAD_T..height-PAD_B with
// bars/lines and genuinely need that room), this chart is a single row of
// point/cluster marks — centering that row in the same tall canvas the
// other two use just leaves a big empty gap between the marks and the
// date-label row underneath them. These fixed, small offsets replace that
// full-height centering for this chart only; the shared PAD_* constants
// above are untouched so availability/latency layouts don't shift.
const CHANGE_CHART_SEQ_Y = 18; // baseline of the #N sequence-number row
const CHANGE_CHART_SEQ_GAP = 10; // seq-label baseline → tick top
const CHANGE_CHART_TICK_HALF = 16; // half-length of the vertical guide line
const CHANGE_CHART_DATE_GAP = 16; // tick bottom → date-label baseline
const CHANGE_CHART_BOTTOM_PAD = 10; // room below the date-label row
const CHANGE_CHART_CENTER_Y = CHANGE_CHART_SEQ_Y + CHANGE_CHART_SEQ_GAP + CHANGE_CHART_TICK_HALF;
const CHANGE_CHART_DATE_Y = CHANGE_CHART_CENTER_Y + CHANGE_CHART_TICK_HALF + CHANGE_CHART_DATE_GAP;
const CHANGE_CHART_HEIGHT = CHANGE_CHART_DATE_Y + CHANGE_CHART_BOTTOM_PAD;
const CHANGE_CHART_CROSSHAIR_INSET = 1; // crosshair gap from the SVG's top/bottom edge
const CHANGE_CHART_FOCUS_BAND_W = 24; // focus column behind the crosshair (< 2 × min cluster gap)

const STATUS_SEGMENT_CONFIG = {
  [STATUS.ABNORMAL]: {
    label: N_("Abnormal"),
    // Same translucent-on-top treatment as the two below, for the same
    // reason (see the long note on Maintenance). What it adds that the
    // bars can't: the bars only say a bucket CONTAINED failures, while
    // this says exactly when, and — crucially at day/month/year
    // granularity, where one bar can span a whole month — how long. A
    // single 4-hour outage and forty scattered one-off failures produce
    // a similarly-dented bar but very different bands.
    //
    // Kept lighter than the other two on purpose: abnormal spans are the
    // most numerous of the three and often short, so a heavier tint turns
    // a busy month into a solid wash.
    colorClass: "fill-error/25",
    legendClass: "bg-error/70",
  },
  [STATUS.MAINTENANCE]: {
    label: N_("Maintenance"),
    // Drawn ON TOP of the bars/line as a full-height, translucent tint
    // (see buildStatusSegmentsSvg's call sites) — NOT behind them. A
    // behind-the-data band only shows through where the data itself is
    // empty, which is true for an all-maintenance hour/day bucket (bar
    // collapses to a "no data" stub) but false for a mixed day/month/year
    // bucket that has real samples AND a slice of maintenance time — there
    // the bar is tall and solid, and would fully hide (and steal hover
    // from) a band drawn underneath it. Translucent-on-top tints the bar
    // wherever it applies, at every granularity, without fully masking
    // the bar's own color/height. The legend swatch stays vivid since
    // it's a small isolated chip, not a large wash over other ink.
    colorClass: "fill-info/30",
    legendClass: "bg-info/80",
  },
  [STATUS.PAUSED]: {
    label: N_("Paused"),
    colorClass: "fill-base-content/25",
    legendClass: "bg-base-content/40",
  },
};

/**
 * The backend's `message` field on a change event is the generic
 * history-row message shared by every status type, always prefixed with
 * an emoji status tag (e.g. "[ 🟣 Change Detected ] - "). On this specific
 * row that tag is pure noise — the row is already inside a change-events
 * list, so "this is a change event" is established three times over
 * before you even get to the message (the tab you're on, the method
 * badge, the transition line). Worse, the part AFTER the tag is very
 * often just the transition itself in a different arrow style
 * ("3.8.0->3.8.5" vs the "3.8.0 → 3.8.5" already shown above it) — same
 * two version strings, spelled a third time.
 *
 * This strips the bracketed tag, and then drops the message entirely if
 * what's left is that same transition under a different separator.
 * Returns "" when there's nothing left worth showing — the caller should
 * render no message line at all in that case, not an empty one.
 *
 * @param {string|null|undefined} message
 * @param {string} transitionText - the already-rendered "A → B" (or bare
 *   "B" with no previous key) line this message is being compared against
 * @returns {string}
 */
function dedupeChangeMessage(message, transitionText) {
  if (!message) return "";
  const stripped = message.replace(/^\s*\[[^\]]*\]\s*-\s*/, "").trim();
  if (!stripped) return "";
  const normalize = (s) => s.replace(/\s*(->|→)\s*/g, "->").trim();
  if (normalize(stripped) === normalize(transitionText)) return "";
  return stripped;
}

const SEQ_HIGHLIGHT_CLASS = "bg-warning/15";

/**
 * Which legend-toggleable series/bands start VISIBLE (true) vs HIDDEN
 * (false) on first paint. This is the one place to edit to change a
 * default — both the legend swatch's initial on/off look (legendRow) and
 * the chart elements' initial hidden/visible state (buildStatusSegmentsSvg,
 * the latency series <g> wrappers) read from here, so the two can never
 * render out of sync with each other.
 *
 * Status keys are built from STATUS (config/constants.js) rather than
 * bare 0/2/5, so this can never drift from the app's canonical status
 * codes the way a hand-typed "status-0" could.
 *
 * Keys are shared across chart types on purpose: `status-${STATUS.ABNORMAL}`
 * means Abnormal everywhere it appears (availability's bands AND
 * latency's), so setting it here controls both at once. This is
 * deliberately flat, not per-chart-type ({availability: {...}, latency:
 * {...}}) — nothing currently needs Abnormal to default differently on
 * the two charts, and that nesting would have to be threaded through
 * buildStatusSegmentsSvg (shared by both) and every legendRow() call site
 * for a distinction nothing uses yet. If that need shows up, the cheap
 * migration is namespacing a key as e.g. "latency:status-0" and having
 * legendKeyVisibleByDefault check that before falling back to the
 * unprefixed key — not restructuring this into nested objects.
 *
 * A key with no entry here defaults to visible — see
 * legendKeyVisibleByDefault — so adding a new legend item without
 * touching this object is safe and simply starts shown.
 *
 * These are only the DEFAULTS. The user's own toggles are remembered per
 * chart as a bitmask string (reportsLegendMask.js; stored through the
 * persistence layer) and override them at render time.
 */
const LEGEND_DEFAULTS = {
  [`status-${STATUS.ABNORMAL}`]: true, // Abnormal
  [`status-${STATUS.MAINTENANCE}`]: true, // Maintenance
  [`status-${STATUS.PAUSED}`]: true, // Paused
  "series-avg": true,
  "series-min": true,
  "series-peak": true,
};

/** @param {string} key @returns {boolean} */
function legendKeyVisibleByDefault(key) {
  return LEGEND_DEFAULTS[key] !== false;
}

/**
 * Where the remembered legend toggles live. Defaults to localStorage through
 * the app's persistence layer; tests (or a host without storage) can swap it.
 * A "mask" is the per-chart "0"/"1" string described in reportsLegendMask.js.
 */
const DEFAULT_LEGEND_STORE = Object.freeze({
  load: (kind) => persistence.loadReportsLegendMask(kind),
  save: (kind, mask) => persistence.saveReportsLegendMask(kind, mask),
});
let legendStore = DEFAULT_LEGEND_STORE;

/** @param {{load: (kind: string) => string|null, save: (kind: string, mask: string) => void}|null} next */
export function setLegendStore(next) {
  legendStore = next || DEFAULT_LEGEND_STORE;
}

/**
 * Visibility per legend key for a chart kind ("latency" | "availability"),
 * from the remembered mask over the defaults. Read ONCE per render (not per
 * element): a long range can draw hundreds of status bands.
 *
 * @param {string|null} kind - null: no remembering, defaults only
 * @returns {Record<string, boolean>}
 */
function legendVisibility(kind) {
  if (!kind) return {};
  let mask = null;
  try { mask = legendStore.load(kind); } catch (_) { /* unreadable storage: defaults */ }
  return decodeLegendMask(kind, mask, legendKeyVisibleByDefault);
}

/** @param {Record<string, boolean>} visibility @param {string} key */
function keyShown(visibility, key) {
  return key in visibility ? visibility[key] : legendKeyVisibleByDefault(key);
}

/** Remember one toggle: read the stored mask, flip the key, write it back. */
function rememberLegendToggle(kind, key, shown) {
  const visibility = legendVisibility(kind);
  visibility[key] = shown;
  try { legendStore.save(kind, encodeLegendMask(kind, visibility)); } catch (_) { /* best effort */ }
}

/**
 * The class(es) toggled on an OFF legend/chart element — opacity + a
 * "hidden" class for the actual chart elements (see attachChartInteractions
 * and computeSnapTargets, which key off ".hidden" specifically to exclude
 * hidden elements from crosshair snapping and hover).
 */
const LEGEND_OFF_SWATCH_CLASSES = ["opacity-30", "grayscale"];

/**
 * Clear whatever [data-seq] row is currently highlighted in `container`.
 * Safe to call even when nothing is highlighted (no-op) or on a chart
 * with no [data-seq] rows at all (availability/latency — this whole
 * mechanism only exists for the Changes tab's event list).
 */
function clearSeqHighlight(container) {
  container.querySelectorAll("[data-seq]").forEach((el) => {
    el.classList.remove(SEQ_HIGHLIGHT_CLASS);
  });
}

/**
 * Scroll the event list (the rows' own scrolling parent) just enough to
 * reveal rows [firstRow … lastRow], and touch nothing else. Deliberately NOT
 * Element.scrollIntoView(): that scrolls EVERY scrollable ancestor, and the
 * Reports modal is itself a full-height overflow-y-auto box, so the whole
 * modal would move under the pointer and re-target the chart hover.
 *
 * Rows are in DOM (newest-first) order, so firstRow is the cluster's top row.
 * - already fully visible: no scroll
 * - taller than the box and partly visible: no scroll, so a long cluster is
 *   never yanked back to its top row while the pointer works down it
 * - taller than the box and fully off-screen: align its top row
 * - otherwise: minimal scroll to reveal it
 * Instant, not smooth: overlapping smooth scrolls keep restarting.
 *
 * @param {HTMLElement|null} list
 * @param {HTMLElement|null} firstRow
 * @param {HTMLElement|null} lastRow
 * @returns {boolean} true when scrollTop changed
 */
export function revealRowsInList(list, firstRow, lastRow) {
  if (!list || !firstRow || !lastRow) return false;
  const base = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
  const top = firstRow.getBoundingClientRect().top - base;
  const bottom = lastRow.getBoundingClientRect().bottom - base;
  const viewTop = list.scrollTop;
  const viewBottom = viewTop + list.clientHeight;
  if (top >= viewTop && bottom <= viewBottom) return false;

  let next;
  if (bottom - top > list.clientHeight) {
    if (top < viewBottom && bottom > viewTop) return false;
    next = top;
  } else {
    next = top < viewTop ? top : bottom - list.clientHeight;
  }
  const before = list.scrollTop;
  list.scrollTop = Math.max(0, next);
  return list.scrollTop !== before;
}

/**
 * Highlight the [data-seq] row(s) in [startSeq, endSeq]; optionally reveal
 * them inside the list's own scroll box (see revealRowsInList).
 *
 * `scroll` is true only for chart-originated focus. List-originated focus
 * must never scroll: the pointer is already on the row, and moving the list
 * under it fires a new hover on another row (feedback loop).
 *
 * No-ops when startSeq/endSeq are absent (the hovered mark carries no
 * data-seq-start/-end — true for every availability/latency chart mark,
 * so this function does nothing there without needing to know it's not
 * the Changes chart).
 *
 * @returns {boolean} true when the list was scrolled
 */
function highlightSeqRange(container, startSeq, endSeq, { scroll = false } = {}) {
  // getAttribute() returns null when the attribute is absent (true for
  // every availability/latency mark, which never carries data-seq-*), and
  // Number(null) is 0 — a finite number, not "missing" — so this has to
  // check for null explicitly rather than let Number() eat the
  // distinction, the same trap fixed in latencySeries.js's apiRowsToLatencySeries.
  if (startSeq == null || endSeq == null) return false;
  const start = Number(startSeq);
  const end = Number(endSeq);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;

  let firstEl = null;
  let lastEl = null;
  container.querySelectorAll("[data-seq]").forEach((el) => {
    const seq = Number(el.getAttribute("data-seq"));
    if (seq >= start && seq <= end) {
      el.classList.add(SEQ_HIGHLIGHT_CLASS);
      if (!firstEl) firstEl = el;
      lastEl = el;
    } else {
      el.classList.remove(SEQ_HIGHLIGHT_CLASS);
    }
  });
  if (!scroll || !firstEl) return false;
  return revealRowsInList(firstEl.parentElement, firstEl, lastEl);
}

/**
 * Wire up fast hover feedback for a chart just inserted into `container`
 * (an element whose innerHTML is the string one of the build*ChartSvg
 * functions below returned). Replaces the native SVG <title> tooltip,
 * which is a real OS/browser tooltip — never clipped, but gated behind
 * the browser's own hover delay (why chart tooltips felt "slow": every
 * hover paid that delay again, every time).
 *
 * Two interaction patterns, matching how the two kinds of hoverable chart
 * elements are shaped:
 *
 * 1. SNAP targets — `[data-tip-snap][data-cx]` (availability bars, latency
 *    avg dots): points along a single time axis, meant to be swept through
 *    with a crosshair the way a real chart-library hover mode works. One
 *    SVG-level mousemove finds whichever target's data-cx is nearest the
 *    cursor's x, moves the (already-present, initially hidden)
 *    [data-reports-crosshair] line to that x, and shows that target's tip.
 *
 * 2. DIRECT targets — plain `[data-tip]` without data-cx (status-segment
 *    bands, change-event marks/clusters): irregular width/position, so
 *    "nearest data-cx" doesn't mean anything for them — ordinary
 *    mouseenter/mouseleave hit-testing on their own geometry is both
 *    correct and simpler. Their own mousemove handler calls
 *    stopPropagation so hovering one doesn't also fight the SVG-level
 *    snap handler above for the tooltip.
 *
 * Nothing here needs to be torn down on the next render: every build*Svg
 * call replaces the container's whole innerHTML, which discards these
 * DOM nodes (and their listeners) along with everything else.
 *
 * @param {HTMLElement} container
 */
export function bindLegendToggles(root, targetRoot = root) {
  if (!root || !(root instanceof Element)) return;

  const legendToggles = [...root.querySelectorAll("[data-legend-toggle]")];
  legendToggles.forEach((toggle) => {
    if (toggle.dataset.legendBound === "true") return;
    toggle.dataset.legendBound = "true";

    const key = toggle.getAttribute("data-legend-toggle");
    toggle.addEventListener("click", () => {
      const wasOn = toggle.getAttribute("aria-pressed") !== "false";
      const turningOff = wasOn;
      toggle.setAttribute("aria-pressed", turningOff ? "false" : "true");
      for (const cls of LEGEND_OFF_SWATCH_CLASSES) toggle.classList.toggle(cls, turningOff);
      const targetScope = targetRoot && targetRoot instanceof Element ? targetRoot : root;
      targetScope.querySelectorAll(`[data-legend-key="${key}"]`).forEach((el) => {
        el.classList.toggle("hidden", turningOff);
      });
      // Remember the choice per chart kind (see reportsLegendMask.js), so
      // the next chart, tab, target or visit starts the way it was left.
      const kind = toggle.getAttribute("data-legend-kind");
      if (kind) rememberLegendToggle(kind, key, !turningOff);
    });

    toggle.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle.click();
      }
    });
  });
}

export function attachChartInteractions(container) {
  const svg = container?.querySelector("svg");
  if (!svg) return;

  bindLegendToggles(container, container);

  // --- DIRECT targets: precise own-geometry hover ---
  svg.querySelectorAll("[data-tip]:not([data-cx])").forEach((el) => {
    const text = el.getAttribute("data-tip");
    el.addEventListener("mouseenter", (e) => {
      e.stopPropagation();
      showFloatingTooltip(e.clientX, e.clientY, text, el);
    });
    el.addEventListener("mousemove", (e) => {
      e.stopPropagation();
      moveFloatingTooltip(e.clientX, e.clientY);
    });
    el.addEventListener("mouseleave", (e) => {
      e.stopPropagation();
      hideFloatingTooltip();
    });
  });

  // --- SNAP targets: crosshair sweep ---
  const crosshair = svg.querySelector("[data-reports-crosshair]");
  // Optional focus column behind the line (Change Detection chart only).
  const crosshairBand = svg.querySelector("[data-reports-crosshair-band]");

  function computeSnapTargets() {
    return [...svg.querySelectorAll("[data-tip-snap][data-cx]")]
      // Skip anything a legend toggle (or any hidden ancestor) has hidden —
      // display:none elements shouldn't be hoverable via the crosshair any
      // more than they're hoverable directly.
      .filter((el) => !el.closest(".hidden"))
      .map((el) => ({ el, x: Number(el.getAttribute("data-cx")), tip: el.getAttribute("data-tip") }))
      .filter((t) => Number.isFinite(t.x))
      .sort((a, b) => a.x - b.x);
  }

  let targets = computeSnapTargets();

  function nearestTarget(svgX) {
    // Linear scan: point counts here top out in the low hundreds (a year
    // of daily buckets), well under where a binary search would matter.
    if (!targets.length) return null;
    let best = targets[0];
    let bestDist = Math.abs(targets[0].x - svgX);
    for (let i = 1; i < targets.length; i++) {
      const d = Math.abs(targets[i].x - svgX);
      if (d < bestDist) { bestDist = d; best = targets[i]; }
    }
    return best;
  }

  function svgPointFromClient(clientX, clientY) {
    const rect = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    const scale = vb.width / (rect.width || 1);
    return {
      x: (clientX - rect.left) * scale + vb.x,
      y: (clientY - rect.top) * scale + vb.y,
    };
  }

  // Shared focus state for chart ↔ list association. Highlight is sticky
  // until focus moves to a different cluster (from either side).
  // focusedKey makes re-focusing the same cluster a no-op, so neither side
  // can re-trigger the other; tipEl tracks which mark the tooltip shows.
  let lastSnapEl = null;
  let focusedKey = null;
  let tipEl = null;

  function placeCrosshairAt(x) {
    if (!crosshair || !Number.isFinite(Number(x))) return;
    const cx = Number(x);
    crosshair.setAttribute("x1", cx.toFixed(1));
    crosshair.setAttribute("x2", cx.toFixed(1));
    crosshair.setAttribute("opacity", "1");
    if (crosshairBand) {
      const w = Number(crosshairBand.getAttribute("width")) || 0;
      crosshairBand.setAttribute("x", (cx - w / 2).toFixed(1));
      crosshairBand.setAttribute("opacity", "1");
    }
  }

  function restoreStickyCrosshair() {
    // Tooltip is transient; the vertical line is sticky on the last focused
    // cluster so it still marks the active group while the pointer is in the
    // detail list (and is not wiped by SVG mouseleave racing list mouseenter).
    hideFloatingTooltip();
    if (lastSnapEl) {
      placeCrosshairAt(lastSnapEl.getAttribute("data-cx"));
      return;
    }
    if (crosshair) crosshair.setAttribute("opacity", "0");
    if (crosshairBand) crosshairBand.setAttribute("opacity", "0");
  }

  function findMarkForSeqRange(startSeq, endSeq) {
    const start = Number(startSeq);
    const end = Number(endSeq);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    for (const el of svg.querySelectorAll("[data-tip-snap][data-seq-start][data-seq-end]")) {
      const a = Number(el.getAttribute("data-seq-start"));
      const b = Number(el.getAttribute("data-seq-end"));
      if (a === start && b === end) return el;
    }
    return null;
  }

  /**
   * @param {"chart"|"list"} source - only chart-originated focus may scroll
   *   the list (see highlightSeqRange).
   */
  function focusCluster(startSeq, endSeq, markEl, source) {
    const key = `${startSeq}-${endSeq}`;
    if (key === focusedKey) return;
    focusedKey = key;
    const mark = markEl || findMarkForSeqRange(startSeq, endSeq);
    if (mark) {
      lastSnapEl = mark;
      // Ties list-row focus back to a position on the chart.
      placeCrosshairAt(mark.getAttribute("data-cx"));
    }
    highlightSeqRange(container, startSeq, endSeq, { scroll: source === "chart" });
  }

  // Change marks only snap when the pointer is actually near them; other
  // charts keep "nearest point along the time axis" from anywhere.
  function isWithinReach(t, p) {
    if (!t.el.hasAttribute("data-seq-start")) return true;
    const cy = Number(t.el.getAttribute("cy"));
    return (
      Math.abs(t.x - p.x) <= CHANGE_SNAP_MAX_DX &&
      (!Number.isFinite(cy) || Math.abs(cy - p.y) <= CHANGE_SNAP_MAX_DY)
    );
  }

  function onMove(e) {
    // Every series/band legend-toggled off leaves nothing to snap to (or the
    // pointer is out of reach of every change mark) — a legitimate state,
    // not an error, so fall back to the sticky mark.
    const p = svgPointFromClient(e.clientX, e.clientY);
    const t = nearestTarget(p.x);
    if (!t || !isWithinReach(t, p)) {
      tipEl = null;
      restoreStickyCrosshair();
      return;
    }
    placeCrosshairAt(t.x);
    if (t.el !== tipEl) {
      tipEl = t.el;
      showFloatingTooltip(e.clientX, e.clientY, t.tip, svg);
    } else {
      moveFloatingTooltip(e.clientX, e.clientY);
    }
    lastSnapEl = t.el;
    // Chart → list: focus the cluster under the cursor.
    if (t.el.hasAttribute("data-seq-start")) {
      focusCluster(
        t.el.getAttribute("data-seq-start"),
        t.el.getAttribute("data-seq-end"),
        t.el,
        "chart",
      );
    }
  }

  if (crosshair) {
    // Re-entering the chart re-evaluates focus once, so a list the user
    // scrolled away meanwhile is brought back to the hovered cluster.
    svg.addEventListener("mouseenter", () => { focusedKey = null; });
    svg.addEventListener("mousemove", onMove);
    svg.addEventListener("mouseleave", () => {
      tipEl = null;
      restoreStickyCrosshair();
    });
    // Touch: a tap sweeps the crosshair to that point and shows its tip;
    // the line stays on that cluster afterward (sticky).
    svg.addEventListener(
      "touchstart",
      (e) => { if (e.touches[0]) onMove(e.touches[0]); },
      { passive: true },
    );
  }

  // Listeners live on the svg / list elements (not `container`), which are
  // discarded with the container's innerHTML on every render, so repeated
  // renders into the same container never stack duplicate handlers.
  const list = container.querySelector("[data-change-list]");
  const rowSelector = "[data-seq][data-seq-start][data-seq-end]";
  const rangeOf = (el) => [el.getAttribute("data-seq-start"), el.getAttribute("data-seq-end")];

  if (list) {
    // List → chart: hovering a detail row focuses that row's cluster
    // (vertical line + highlight for the whole group). Delegated mousemove
    // instead of per-row mouseenter: after a scroll or re-layout the browser
    // re-dispatches hover events at an UNCHANGED pointer position, which
    // must not count as the user moving to another row.
    let lastX = NaN;
    let lastY = NaN;
    list.addEventListener("mousemove", (e) => {
      if (e.clientX === lastX && e.clientY === lastY) return;
      lastX = e.clientX;
      lastY = e.clientY;
      const row = e.target.closest?.(rowSelector);
      if (row) focusCluster(...rangeOf(row), null, "list");
    });

    // Keyboard / click parity: focusing a row focuses its cluster. The
    // browser already scrolls a focused row into view, so no list scroll.
    list.addEventListener("focusin", (e) => {
      const row = e.target.closest?.(rowSelector);
      if (row) focusCluster(...rangeOf(row), null, "list");
    });
  }

  // Keyboard: focusing a cluster marker (role=button) focuses its list rows.
  svg.addEventListener("focusin", (e) => {
    const mark = e.target.closest?.("[data-change-cluster]")?.querySelector("[data-seq-start]");
    if (mark) focusCluster(...rangeOf(mark), mark, "chart");
  });
}

/**
 * How many x-axis labels fit, and which data indices to label — spread
 * evenly across the series so wider charts (or charts with fewer points)
 * get more labels instead of always showing just first/middle/last
 * regardless of how much room is actually available.
 *
 * @param {number} n - number of data points
 * @param {number} innerW - plot area width in px
 * @param {number} [minGapPx] - minimum horizontal space to reserve per label
 * @returns {number[]} sorted, de-duplicated indices into the series
 */
function computeLabelIndices(n, innerW, minGapPx = 70) {
  if (n <= 1) return [0].filter((i) => i < n);

  const maxLabels = Math.max(2, Math.floor(innerW / minGapPx) + 1);
  const count = Math.min(n, maxLabels);

  const indices = new Set();
  for (let i = 0; i < count; i++) {
    indices.add(Math.round((i * (n - 1)) / (count - 1)));
  }
  return [...indices].sort((a, b) => a - b);
}

/**
 * Group time-sorted events into clusters wherever their x-pixel positions
 * (already computed by the caller's xAt) fall within minGapPx of each
 * other. A run of events that are each within minGapPx of the previous
 * one collapses into a single cluster, even if the first and last event
 * in that run are farther apart than minGapPx — the alternative (only
 * merging direct neighbors under the threshold) still leaves adjacent
 * clusters visually touching.
 *
 * Re-running this against a narrower [domainStart, domainEnd] (see
 * reportsView.js's cluster click handling, which re-renders the chart
 * with startTime/endTime narrowed to a clicked cluster's own span) is
 * how a cluster "expands": the same events get bigger x-gaps once the
 * domain shrinks, so many of them naturally separate into their own
 * clusters or single points without any special-case expand logic here.
 *
 * @param {{_ms:number}[]} data - time-sorted event objects
 * @param {(ms:number)=>number} xAt
 * @param {number} minGapPx
 * @returns {{x:number, items:object[]}[]}
 */
function clusterizeEvents(data, xAt, minGapPx) {
  const clusters = [];
  for (const p of data) {
    const x = xAt(p._ms);
    const last = clusters[clusters.length - 1];
    if (last && x - last.x < minGapPx) {
      const n = last.items.length;
      last.x = (last.x * n + x) / (n + 1);
      last.items.push(p);
    } else {
      clusters.push({ x, items: [p] });
    }
  }
  return clusters;
}

/**
 * Greedily choose which of a set of left-to-right-ordered candidate labels
 * to actually render so no two rendered labels overlap — measuring each
 * candidate's real pixel footprint (from its own text length) rather than
 * assuming marks are evenly spaced. computeLabelIndices (used by the
 * availability/latency charts above) picks evenly-spaced indices, which is
 * fine when the underlying buckets themselves are evenly spaced in time —
 * but change events plotted on a real time axis aren't: a burst can leave
 * several clusters just a few px apart even after clustering merges the
 * closest ones, so an index-based pick can still land two labels on top of
 * each other. Scanning left to right and only keeping a label once it
 * clears the previous kept label's actual width closes that gap.
 *
 * @param {{x:number, text:string}[]} candidates - in left-to-right x order
 * @param {number} [minGapPx] - minimum clear space required between labels
 * @param {number} [charWidthPx] - estimated glyph width for the label font
 * @returns {number[]} indices into candidates to render
 */
function selectNonOverlappingLabels(candidates, minGapPx = 8, charWidthPx = 7.2) {
  const chosen = [];
  let lastRight = -Infinity;
  candidates.forEach((c, i) => {
    const halfWidth = (c.text.length * charWidthPx) / 2;
    const left = c.x - halfWidth;
    if (left >= lastRight + minGapPx) {
      chosen.push(i);
      lastRight = c.x + halfWidth;
    }
  });
  return chosen;
}

/**
 * @param {"minute"|"hour"|"day"|"month"|"year"} granularity
 * @param {string|null} isoTime
 * @returns {string}
 */
export function formatBucketLabel(granularity, isoTime) {
  if (!isoTime) return "";
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return "";

  switch (granularity) {
    case "minute":
    case "hour":
      return formatDateTime(d, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    case "day":
      return formatDate(d, {
        month: "2-digit",
        day: "2-digit",
      });
    case "month":
      return formatDate(d, {
        year: "numeric",
        month: "short",
      });
    case "year":
      return String(d.getFullYear());
    default:
      return formatDate(d);
  }
}

/**
 * Date label precision for the change-history chart's x axis, chosen from
 * how wide the *currently visible* window is rather than from the
 * granularity tab. formatBucketLabel's precision is tied to granularity
 * because each of its buckets genuinely spans an hour/day/month/year — but
 * a change event has a single real timestamp, and once a cluster is zoomed
 * into (see reportsView.js), the visible window can be far narrower than
 * the granularity tab suggests. Labeling a zoomed-in Month view with
 * month-level "Sept 2026" text is uninformative once every visible point
 * already falls in that same month — the axis needs to earn its precision
 * from what's actually on screen, not from the tab the user clicked.
 *
 * @param {number} spanMs - width of the visible window in milliseconds
 * @param {string} isoTime
 * @returns {string}
 */
function formatEventLabel(spanMs, isoTime) {
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return "";

  const DAY = 24 * 60 * 60 * 1000;
  if (spanMs > 90 * DAY) {
    return formatDate(d, { year: "numeric", month: "short" });
  }
  if (spanMs > 6 * DAY) {
    return formatDate(d, { month: "2-digit", day: "2-digit" });
  }
  return formatDateTime(d, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function fmtMs(ms) {
  if (!Number.isFinite(ms)) return "—";
  if (ms >= 1000) return t("{{n}}s", { n: (ms / 1000).toFixed(2) });
  return t("{{n}}ms", { n: Math.round(ms) });
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return t("<1m");
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return t("{{n}}m", { n: minutes });
  const hours = minutes / 60;
  if (hours < 24) return t("{{n}}h", { n: hours % 1 === 0 ? hours : hours.toFixed(1) });
  const days = hours / 24;
  return t("{{n}}d", { n: days % 1 === 0 ? days : days.toFixed(1) });
}

/** @returns {{swatch:string, label:string}[]} */
export function statusLegendItems() {
  return [STATUS.ABNORMAL, STATUS.MAINTENANCE, STATUS.PAUSED].map((status) => {
    const cfg = STATUS_SEGMENT_CONFIG[status];
    return {
      key: `status-${status}`,
      swatch: `<span class="inline-block w-2.5 h-2.5 rounded-[2px] ${cfg.legendClass}"></span>`,
      label: t(cfg.label),
    };
  });
}

/**
 * A short line-style swatch for a plotted series, as opposed to the filled
 * squares statusLegendItems() uses for status bands — the shape difference
 * itself signals "this is a line on the chart" vs "this is a background
 * tint", on top of color.
 */
function lineSwatch(strokeClass, dashArray = "") {
  return `<svg width="14" height="10" viewBox="0 0 14 10" class="shrink-0 overflow-visible">
    <line x1="1" y1="5" x2="13" y2="5" class="${strokeClass}" stroke-width="2"
      stroke-linecap="round" ${dashArray ? `stroke-dasharray="${dashArray}"` : ""} />
  </svg>`;
}

/** @returns {{key:string, swatch:string, label:string}[]} */
export function latencySeriesLegendItems() {
  return [
    { key: "series-avg", swatch: lineSwatch("stroke-info"), label: t("Avg") },
    { key: "series-min", swatch: lineSwatch("stroke-success/70", "2 2"), label: t("Min") },
    { key: "series-peak", swatch: lineSwatch("stroke-warning/70", "3 2"), label: t("Peak") },
  ];
}

/**
 * Legend entries double as toggles: clicking one hides/shows every chart
 * element carrying the matching `data-legend-key` (wired up by
 * attachChartInteractions below). All series start visible — this only
 * renders the clickable markup; nothing is toggled off by default.
 *
 * @param {{key:string, swatch:string, label:string}[]} items
 * @returns {string}
 */
export function legendRow(items, kind = null) {
  const visibility = legendVisibility(kind);
  return `
    <div class="w-full flex items-center justify-end gap-3 px-1 pt-1 text-caption flex-wrap" style="justify-content:flex-end;">
      ${items
      .map((it) => {
        const on = keyShown(visibility, it.key);
        return `
            <span
              data-legend-toggle="${escapeHTML(it.key)}"
              ${kind ? `data-legend-kind="${escapeHTML(kind)}"` : ""}
              role="button" tabindex="0"
              aria-pressed="${on}"
              class="inline-flex items-center gap-1 whitespace-nowrap cursor-pointer select-none
                     transition-all ${on ? "" : LEGEND_OFF_SWATCH_CLASSES.join(" ")}"
              title="${escapeHTML(t("Click to hide/show"))}"
            >
              ${it.swatch}
              ${it.label}
            </span>
          `;
      })
      .join("")}
    </div>
  `.trim();
}

/**
 * The moving vertical guide line attachChartInteractions() repositions on
 * hover. Starts hidden (opacity 0, not display:none — setAttribute on a
 * non-rendered element still works either way, but opacity avoids any
 * layout recalculation cost on every mousemove).
 */
/**
 * The real end-of-bucket instant for a bucket starting at `startMs`,
 * calendar-aware (variable month lengths, leap years) rather than a fixed
 * millisecond constant per granularity.
 *
 * Was a local closure inside buildLatencyHistoryChartSvg only — bars in
 * buildAvailabilityChartSvg were positioned by plain array index instead
 * (`x = PAD_L + (innerW/n)*i`), which only agrees with a real time axis
 * when every bucket has identical, exact duration. It doesn't: month
 * buckets are 28-31 days, year buckets are 365-366, and any gap in the
 * returned points (a bucket with no data) shifts every later bar's index
 * away from its true calendar position. The status-segment bands drawn
 * over those bars use real timestamps via xAtTime regardless, so the two
 * silently disagreed — a Maintenance band drawn at its correct calendar
 * position, sitting over an availability bar that had drifted left or
 * right of where it actually belongs. Extracted here so both charts
 * share one implementation and can't drift apart like this again.
 *
 * @param {number} startMs
 * @param {"hour"|"day"|"month"|"year"|string} granularity
 * @returns {number} NaN if startMs isn't finite
 */
function bucketEndMs(startMs, granularity) {
  if (!Number.isFinite(startMs)) return NaN;

  const d = new Date(startMs);
  switch (granularity) {
    case "minute":
      d.setUTCSeconds(0, 0);
      d.setUTCMinutes(d.getUTCMinutes() + 1);
      return d.getTime();
    case "hour":
      d.setUTCMinutes(0, 0, 0);
      d.setUTCHours(d.getUTCHours() + 1);
      return d.getTime();
    case "day":
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() + 1);
      return d.getTime();
    case "month":
      d.setUTCDate(1);
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCMonth(d.getUTCMonth() + 1);
      return d.getTime();
    case "year":
      d.setUTCMonth(0, 1);
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCFullYear(d.getUTCFullYear() + 1);
      return d.getTime();
    default:
      return startMs + 60 * 60 * 1000;
  }
}

function crosshairLineSvg(y1, y2) {
  return `<line data-reports-crosshair x1="0" y1="${y1.toFixed(1)}" x2="0" y2="${y2.toFixed(1)}"
    class="stroke-base-content/40" stroke-width="1" stroke-dasharray="3 3"
    opacity="0" style="pointer-events:none" />`;
}

/**
 * Crosshair for the Change Detection chart. Same dashed base-content line as
 * the other reports charts, but it has to stand out against the dense mark /
 * label rows, so it is: full chart height (not just the tick span), heavier
 * (stronger opacity, 1.5px), spans (almost) the whole SVG height, and is backed
 * by a faint full-height focus column in the same warning tint as the
 * highlighted list rows, which ties the chart position to those rows.
 *
 * Returns two fragments because they need different paint layers: the column
 * goes BEHIND the marks, but the line goes on top of them — the marks are solid
 * circles up to 30px tall, so a line drawn behind would be hidden across the
 * middle of the chart and look short. Both are positioned by
 * placeCrosshairAt() via their data-* hooks.
 */
function changeCrosshairSvg(height) {
  return {
    band: `<rect data-reports-crosshair-band x="0" y="0" width="${CHANGE_CHART_FOCUS_BAND_W}" height="${height.toFixed(1)}"
    rx="3" class="fill-warning/15" opacity="0" style="pointer-events:none" />`,
    line: `<line data-reports-crosshair x1="0" y1="${CHANGE_CHART_CROSSHAIR_INSET}" x2="0" y2="${(height - CHANGE_CHART_CROSSHAIR_INSET).toFixed(1)}"
    class="stroke-base-content/70" stroke-width="1.5" stroke-dasharray="3 3"
    opacity="0" style="pointer-events:none" />`,
  };
}

/** Status-band legend alone — used by the Availability chart and reused by the latency modal. */
export function statusLegend(kind = null) {
  return legendRow(statusLegendItems(), kind);
}

/**
 * Map precise status intervals onto the chart's actual time axis as a
 * full-height translucent band, so a Maintenance/Paused window is visible
 * at a glance instead of requiring a hover over a thin strip — this
 * matters because at hour/day granularity there's usually no real data
 * during that window anyway (bar collapses to a "no data" stub, latency
 * line has a gap), while at day/month/year granularity the same window
 * may be only a slice of an otherwise-normal bucket, so the band has to
 * stay visible even where the bar/line is solid. The interval source is
 * entity_status_segment, so a bucket can show precisely where the status
 * occurred within it, not just that the bucket contains it.
 *
 * Order relative to the data matters only where the data is a solid fill:
 * the availability chart's bars are opaque, so this must render AFTER
 * them (see STATUS_SEGMENT_CONFIG's translucent-on-top opacity) or a tall
 * bar would fully hide (and steal hover from) a band drawn underneath it.
 * The latency chart's lines/dots are thin strokes with nothing to occlude,
 * so it renders this BEFORE them instead, purely so the dots stay the
 * topmost, most hoverable thing on the canvas.
 */
function buildStatusSegmentsSvg(segments, domainStart, domainEnd, xAtTime, y, height, legendKind = null) {
  if (!Array.isArray(segments) || !segments.length || domainEnd <= domainStart) {
    return "";
  }
  const visibility = legendVisibility(legendKind);

  return segments
    .map((segment) => {
      const cfg = STATUS_SEGMENT_CONFIG[segment.status];
      if (!cfg) return "";

      const startMs = new Date(segment.startTime).getTime();
      const endMs = new Date(segment.endTime).getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "";

      const clippedStart = Math.max(startMs, domainStart);
      const clippedEnd = Math.min(Math.max(endMs, clippedStart), domainEnd);
      if (clippedEnd <= clippedStart) return "";

      const x1 = xAtTime(clippedStart);
      const x2 = xAtTime(clippedEnd);
      const width = Math.max(1, x2 - x1);
      const startLabel = formatDateTime(new Date(clippedStart));
      const endLabel = formatDateTime(new Date(clippedEnd));
      const tip = `${t(cfg.label)}\n${startLabel} → ${endLabel} (${fmtDuration(clippedEnd - clippedStart)})${segment.message ? `\n${segment.message}` : ""}`;

      const legendKey = `status-${segment.status}`;

      return `
        <rect
          x="${x1.toFixed(1)}"
          y="${y.toFixed(1)}"
          width="${width.toFixed(1)}"
          height="${height.toFixed(1)}"
          rx="1.5"
          class="${cfg.colorClass} cursor-help${keyShown(visibility, legendKey) ? "" : " hidden"}"
          data-tip="${escapeHTML(tip)}"
          data-legend-key="${legendKey}"
        ></rect>
      `;
    })
    .join("");
}

/**
 * Uptime % → daisyUI semantic color, sharing the same 95/80 thresholds
 * as components/AggregateRow.js's uptime badge (see utils/uptimeLevel.js)
 * so the two never silently drift apart on what counts as good/ok/bad.
 * Full literal class strings on purpose — Tailwind's JIT scanner needs
 * them written out, not template-interpolated (see AggregateRow.js's
 * uptimeBadgeClass for the same note).
 */
function uptimeColorClass(pct) {
  if (pct == null) return "fill-base-content/10";
  const level = uptimeLevel(pct);
  if (level === "success") return "fill-success";
  if (level === "warning") return "fill-warning";
  return "fill-error";
}

/**
 * @param {import('./reportsData.js').AvailabilityPoint[]} points
 * @param {import('./reportsData.js').StatusSegment[]} [segments]
 * @param {"minute"|"hour"|"day"|"month"|"year"} granularity
 * @param {number} [width]
 * @param {number} [height]
 * @returns {string}
 */
export function buildAvailabilityChartSvg(
  points,
  segments,
  granularity,
  width = 720,
  height = 280,
) {
  const data = (points || []).filter(Boolean);

  if (!data.length) {
    return `<div class="text-body p-4 text-muted">${t("No availability data in this window.")}</div>`;
  }

  const innerW = width - PAD_L - PAD_R;
  const innerH = height - PAD_T - PAD_B;

  const n = data.length;

  function yAt(pct) {
    const t = Math.max(0, Math.min(100, pct)) / 100;
    return PAD_T + innerH * (1 - t);
  }

  // Real per-bucket [start, end) times, calendar-aware (see bucketEndMs's
  // own comment) — bars and the status-segment bands drawn over them
  // (buildStatusSegmentsSvg, via xAtTime below) must share exactly this
  // time axis. Positioning bars by plain array index instead (as this
  // function used to) only agrees with that axis when every bucket has
  // identical, exact duration — false for month (28-31 days) and year
  // (365-366 days), and false for ANY granularity the moment one bucket
  // is missing from `data` (every later bar's index then no longer
  // matches its true calendar position). buildLatencyHistoryChartSvg
  // already got this fix; this port closes the gap between the two.
  const bucketTimes = data.map((p) => {
    const startMs = new Date(p.time).getTime();
    return { startMs, endMs: bucketEndMs(startMs, granularity) };
  });

  const firstMs = bucketTimes[0].startMs;
  const lastEndMs = bucketTimes[bucketTimes.length - 1].endMs;
  const domainStart = Number.isFinite(firstMs) ? firstMs : 0;
  const domainEnd = Number.isFinite(lastEndMs) ? lastEndMs : domainStart + 60 * 60 * 1000;
  const xAtTime = (ms) =>
    PAD_L + (innerW * Math.max(0, Math.min(domainEnd, ms) - domainStart)) / (domainEnd - domainStart || 1);

  const gapPx = Math.min(4, innerW / n / 4);

  const bars = data
    .map((p, i) => {
      const { startMs, endMs } = bucketTimes[i];
      const xStart = xAtTime(startMs);
      const xEnd = xAtTime(Number.isFinite(endMs) ? endMs : startMs);
      const barW = Math.max(1, xEnd - xStart - gapPx);
      const x = xStart + gapPx / 2;
      const hasData = p.uptimePct != null;
      const y = hasData ? yAt(p.uptimePct) : PAD_T + innerH * 0.98;
      const h = hasData ? PAD_T + innerH - y : innerH * 0.02;
      const label = formatBucketLabel(granularity, p.time);

      const tip = hasData
        ? t("{{label}}\n{{pct}}% uptime ({{normal}}/{{total}} included checks normal)\nmaintenance {{maint}} · paused {{paused}}", {
            label,
            pct: p.uptimePct.toFixed(1),
            normal: p.normalCount,
            total: p.normalCount + p.abnormalCount,
            maint: p.maintenanceCount,
            paused: p.pausedCount,
          })
        : t("{{label}}\nno data\nmaintenance {{maint}} · paused {{paused}}", {
            label,
            maint: p.maintenanceCount,
            paused: p.pausedCount,
          });

      return `
        <rect
          x="${x.toFixed(1)}"
          y="${y.toFixed(1)}"
          width="${barW.toFixed(1)}"
          height="${Math.max(1, h).toFixed(1)}"
          rx="1.5"
          class="${uptimeColorClass(p.uptimePct)}"
          data-tip-snap data-cx="${(x + barW / 2).toFixed(1)}"
          data-tip="${escapeHTML(tip)}"
        ></rect>
      `;
    })
    .join("");

  const statusSegments = buildStatusSegmentsSvg(
    segments,
    domainStart,
    domainEnd,
    xAtTime,
    PAD_T,
    innerH,
    "availability",
  );

  const yTicks = [0, 50, 80, 95, 100];
  const yGrid = yTicks
    .map((pct) => {
      const y = yAt(pct);
      return `
        <line x1="${PAD_L}" y1="${y.toFixed(1)}" x2="${(PAD_L + innerW).toFixed(1)}" y2="${y.toFixed(1)}"
          class="stroke-base-content/15" stroke-width="1" />
        <text x="${PAD_L - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end"
          class="fill-current text-muted text-caption" font-family="var(--font-mono)"
        >${pct}%</text>
      `;
    })
    .join("");

  const xLabelIdx = computeLabelIndices(
    n,
    innerW,
    granularity === "minute" || granularity === "hour" ? 110 : 70,
  );
  const xLabels = xLabelIdx
    .map((i) => {
      const { startMs, endMs } = bucketTimes[i];
      const x = (xAtTime(startMs) + xAtTime(Number.isFinite(endMs) ? endMs : startMs)) / 2;
      return `
        <text x="${x.toFixed(1)}" y="${(height - 10).toFixed(1)}" text-anchor="middle"
          class="fill-current text-muted text-caption" font-family="var(--font-mono)"
        >${escapeHTML(formatBucketLabel(granularity, data[i].time))}</text>
      `;
    })
    .join("");

  return `
    <div class="w-full">
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="${escapeHTML(t("Availability chart"))}">
        ${yGrid}
        ${bars}
        ${statusSegments}
        ${crosshairLineSvg(PAD_T, PAD_T + innerH)}
        ${xLabels}
      </svg>
      ${statusLegend("availability")}
    </div>
  `.trim();
}

let latencyClipSeq = 0;

/**
 * Time spans during which no probe ran (Maintenance / Paused), merged and
 * sorted. Latency lines and dots must not be drawn across them: those
 * periods have no avg/min/peak, and a line connecting the samples on either
 * side would invent values for them.
 *
 * @param {import('./reportsData.js').StatusSegment[]} [segments]
 * @returns {Array<[number, number]>}
 */
function noProbeSpans(segments) {
  const spans = (segments || [])
    .filter((s) => Number(s.status) === STATUS.MAINTENANCE || Number(s.status) === STATUS.PAUSED)
    .map((s) => [new Date(s.startTime).getTime(), new Date(s.endTime).getTime()])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);

  const merged = [];
  for (const [a, b] of spans) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/**
 * @param {import('../utils/latencySeries.js').LatencyPoint[]} points
 * @param {import('./reportsData.js').StatusSegment[]} [segments]
 * @param {"minute"|"hour"|"day"|"month"|"year"} granularity
 * @param {number} [width]
 * @param {number} [height]
 * @returns {string}
 */
export function buildLatencyHistoryChartSvg(
  points,
  segments,
  granularity,
  width = 720,
  height = 280,
  options = {},
) {
  const includeLegend = options.includeLegend !== false;
  // Optional real bucket duration. Callers whose buckets are finer than the
  // label granularity (e.g. 5-20 min blocks under "hour") pass it so bucket
  // ends match the real data instead of the calendar-hour boundary.
  const bucketMs = Number(options.bucketMs);
  const endOf = (startMs) =>
    Number.isFinite(startMs) && Number.isFinite(bucketMs) && bucketMs > 0
      ? startMs + bucketMs
      : bucketEndMs(startMs, granularity);
  const data = (points || []).filter(Boolean);

  if (!data.length) {
    const hasStatus = (segments || []).length > 0;
    if (!hasStatus) {
      return `<div class="text-body p-4 text-muted">${t("No latency samples in this window.")}</div>`;
    }
  }

  const innerW = width - PAD_L - PAD_R;
  const innerH = height - PAD_T - PAD_B;

  const latencyData = data.filter((p) => Number.isFinite(p.avg) && p.avg >= 0);
  let min = latencyData.length ? latencyData[0].avg : 0;
  let max = latencyData.length ? latencyData[0].avg : 1;
  for (const p of latencyData) {
    if (p.avg < min) min = p.avg;
    if (p.avg > max) max = p.avg;
    if (p.max > max) max = p.max;
    // Min is the one field that can sit BELOW avg, so it's the one field
    // that needs its own lower-bound check here -- max/avg only ever
    // raise the y-axis ceiling, never lower the floor.
    if (Number.isFinite(p.min) && p.min < min) min = p.min;
  }
  const yMin = Math.max(0, min * 0.95);
  const yMax = max * 1.05 || 1;

  // Report latency rows are bucket aggregates and `time` is the bucket start.
  // The chart must nevertheless use the real time axis, not array indexes.
  // In particular, when the next bucket is Maintenance/Paused (and therefore
  // has no latency value), the last valid bucket runs right up to that bucket
  // boundary. Without this boundary extension, a 23:00 aggregate is drawn at
  // 23:00 and the 00:00 Maintenance band starts an hour later on screen, which
  // looks like a false gap. See bucketEndMs's own comment for why this is a
  // shared, module-level helper rather than a local one.
  const pointTimes = data.map((p) => {
    const startMs = new Date(p.time).getTime();
    return {
      startMs,
      endMs: endOf(startMs),
    };
  });

  const finiteStarts = pointTimes
    .map((t) => t.startMs)
    .filter(Number.isFinite);
  const finiteEnds = pointTimes
    .map((t) => t.endMs)
    .filter(Number.isFinite);

  const segmentTimes = (segments || [])
    .flatMap((s) => [
      new Date(s.startTime).getTime(),
      new Date(s.endTime).getTime(),
    ])
    .filter(Number.isFinite);

  // Optional explicit x-domain. Callers that must show exactly the window
  // their data was fetched for (the dashboard latency modal, which has to
  // match the sparkline it was opened from) pass it; otherwise the domain
  // is derived from the points and segments as before.
  const forcedStart = Number(options.domain?.startMs);
  const forcedEnd = Number(options.domain?.endMs);
  const hasForcedDomain =
    Number.isFinite(forcedStart) && Number.isFinite(forcedEnd) && forcedEnd > forcedStart;

  const domainStart = hasForcedDomain
    ? forcedStart
    : finiteStarts.length
      ? Math.min(...finiteStarts)
      : segmentTimes.length
        ? Math.min(...segmentTimes)
        : 0;
  const domainEnd = hasForcedDomain
    ? forcedEnd
    : finiteEnds.length
      ? Math.max(...finiteEnds, ...(segmentTimes.length ? [Math.max(...segmentTimes)] : []))
      : segmentTimes.length
        ? Math.max(...segmentTimes)
        : domainStart + 60 * 60 * 1000;

  function xAtTime(ms) {
    return PAD_L +
      (innerW * Math.max(0, Math.min(domainEnd, ms) - domainStart)) /
      (domainEnd - domainStart || 1);
  }

  function xAt(i) {
    const startMs = pointTimes[i]?.startMs;
    if (Number.isFinite(startMs)) return xAtTime(startMs);
    return data.length <= 1
      ? PAD_L + innerW / 2
      : PAD_L + (innerW * i) / (data.length - 1);
  }
  function yAt(ms) {
    const t = (ms - yMin) / (yMax - yMin || 1);
    return PAD_T + innerH * (1 - t);
  }

  const placed = data.map((p, i) => ({
    x: xAt(i),
    yAvg: Number.isFinite(p.avg) ? yAt(p.avg) : null,
    yMax: Number.isFinite(p.max) ? yAt(p.max) : null,
    yMin: Number.isFinite(p.min) ? yAt(p.min) : null,
    p,
  }));

  function lineSegments(key) {
    const segmentsOut = [];
    let current = [];
    for (const pt of placed) {
      if (pt[key] == null) {
        if (current.length >= 2) segmentsOut.push(current);
        current = [];
        continue;
      }
      current.push(pt);
    }
    if (current.length >= 2) segmentsOut.push(current);
    return segmentsOut;
  }

  const avgSegments = lineSegments("yAvg");
  const maxSegments = lineSegments("yMax");
  const minSegments = lineSegments("yMin");

  // A valid bucket whose following bucket has no latency value (typically
  // Maintenance/Paused) still covers the whole bucket interval. Extend the
  // plotted line horizontally to that interval's end, but only when the next
  // data point is missing. This keeps the dot at the bucket's timestamp and
  // preserves the existing axis/tooltip semantics while making the line meet
  // the exact Maintenance boundary.
  function addBucketBoundaryTail(segmentsIn, key) {
    return segmentsIn.map((segment) => {
      if (!segment.length) return segment;
      const last = segment[segment.length - 1];
      const lastIndex = placed.indexOf(last);
      const next = placed[lastIndex + 1];
      const endMs = pointTimes[lastIndex]?.endMs;
      const nextIsMissing = next && next[key] == null;

      // Some API responses omit buckets that contain only Maintenance/Paused
      // rather than returning an explicit null latency row. In that case the
      // next data point is absent too, so use the status segment itself to
      // prove that this bucket really ends at a status boundary before adding
      // the tail. This prevents us from inventing a tail across an unrelated
      // data gap.
      const hasStatusBoundary = Number.isFinite(endMs) && (segments || []).some((status) => {
        const statusStart = new Date(status.startTime).getTime();
        return Number.isFinite(statusStart) && Math.abs(statusStart - endMs) < 1000;
      });

      if (Number.isFinite(endMs) && (nextIsMissing || (!next && hasStatusBoundary))) {
        return [
          ...segment,
          { ...last, x: xAtTime(endMs) },
        ];
      }
      return segment;
    });
  }

  const blankSpans = noProbeSpans(segments);
  const inBlankSpan = (ms) => blankSpans.some(([a, b]) => ms >= a && ms < b);

  // clipPath = the plot area minus every no-probe span, so lines are cut
  // exactly at the span boundaries (not at the nearest sample).
  let lineClipAttr = "";
  let lineClipDefs = "";
  if (blankSpans.length) {
    const clipId = `latency-clip-${++latencyClipSeq}`;
    const allowed = [];
    let cursor = domainStart;
    for (const [a, b] of blankSpans) {
      const from = Math.max(a, domainStart);
      const to = Math.min(b, domainEnd);
      if (to <= from) continue;
      if (from > cursor) allowed.push([cursor, from]);
      cursor = Math.max(cursor, to);
    }
    if (cursor < domainEnd) allowed.push([cursor, domainEnd]);

    const rects = allowed
      .map(([a, b]) => {
        const x1 = xAtTime(a);
        const x2 = xAtTime(b);
        return `<rect x="${x1.toFixed(1)}" y="0" width="${Math.max(0, x2 - x1).toFixed(1)}" height="${height}" />`;
      })
      .join("");
    lineClipDefs = `<defs><clipPath id="${clipId}">${rects || '<rect x="0" y="0" width="0" height="0" />'}</clipPath></defs>`;
    lineClipAttr = ` clip-path="url(#${clipId})"`;
  }

  const avgPlotSegments = addBucketBoundaryTail(avgSegments, "yAvg");
  const maxPlotSegments = addBucketBoundaryTail(maxSegments, "yMax");
  const minPlotSegments = addBucketBoundaryTail(minSegments, "yMin");

  // Avg markers: filled dots were r=3 on every bucket so dense ranges
  // (hour/day over a long window) read as a solid pile of circles on top
  // of the line. Keep crosshair/tooltip snap targets always; only paint
  // visible dots when neighbours are far enough apart that marks help
  // rather than obscure the polyline.
  const AVG_DOT_MIN_GAP_PX = 8;
  const avgMarkPts = placed.filter(
    (pt) =>
      pt.yAvg != null &&
      !inBlankSpan(new Date(pt.p.time).getTime()),
  );
  let avgMinGap = Infinity;
  for (let i = 1; i < avgMarkPts.length; i += 1) {
    const gap = Math.abs(avgMarkPts[i].x - avgMarkPts[i - 1].x);
    if (gap < avgMinGap) avgMinGap = gap;
  }
  const showAvgDots =
    avgMarkPts.length <= 1 || avgMinGap >= AVG_DOT_MIN_GAP_PX;

  const dots = avgMarkPts
    .map((pt) => {
      const label = formatBucketLabel(granularity, pt.p.time);
      const tip = t("{{label}}\navg {{avg}} · min {{min}} · max {{max}} · last {{last}}\nmaintenance {{maint}} · paused {{paused}}", {
        label,
        avg: fmtMs(pt.p.avg),
        min: fmtMs(pt.p.min),
        max: fmtMs(pt.p.max),
        last: fmtMs(pt.p.last),
        maint: pt.p.maintenanceCount || 0,
        paused: pt.p.pausedCount || 0,
      });
      // Visible: small filled mark. Dense: larger transparent hit target only.
      if (showAvgDots) {
        return `
        <circle cx="${pt.x.toFixed(1)}" cy="${pt.yAvg.toFixed(1)}" r="2.5" class="fill-info stroke-base-100" stroke-width="1"
          data-tip-snap data-cx="${pt.x.toFixed(1)}" data-tip="${escapeHTML(tip)}"
        ></circle>
      `;
      }
      return `
        <circle cx="${pt.x.toFixed(1)}" cy="${pt.yAvg.toFixed(1)}" r="5" class="fill-transparent"
          data-tip-snap data-cx="${pt.x.toFixed(1)}" data-tip="${escapeHTML(tip)}"
        ></circle>
      `;
    })
    .join("");

  const statusStrip = buildStatusSegmentsSvg(
    segments,
    domainStart,
    domainEnd,
    xAtTime,
    PAD_T,
    innerH,
    "latency",
  );

  const yTicks = Math.max(3, Math.min(8, Math.round(innerH / 45)));
  let yGrid = "";
  for (let t = 0; t <= yTicks; t++) {
    const ms = yMin + ((yMax - yMin) * t) / yTicks;
    const y = yAt(ms);
    yGrid += `
      <line x1="${PAD_L}" y1="${y.toFixed(1)}" x2="${(PAD_L + innerW).toFixed(1)}" y2="${y.toFixed(1)}"
        class="stroke-base-content/15" stroke-width="1" />
      <text x="${PAD_L - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end"
        class="fill-current text-muted text-caption" font-family="var(--font-mono)"
      >${escapeHTML(fmtMs(ms))}</text>
    `;
  }

  const xLabelIdx = computeLabelIndices(
    data.length,
    innerW,
    granularity === "minute" || granularity === "hour" ? 110 : 70,
  );

  // On an explicit window the axis must show the WINDOW's own start and end,
  // not wherever the first/last sample happens to fall (a 12h window whose
  // samples only begin 5h in would otherwise be labelled as if it were 7h).
  // So: evenly spaced time ticks across the domain, edge labels anchored
  // inwards so they don't run out of the plot.
  const xLabels = hasForcedDomain
    ? (() => {
      const minGap = granularity === "hour" ? 100 : 70;
      const count = Math.max(2, Math.floor(innerW / minGap) + 1);
      return Array.from({ length: count }, (_, i) => {
        const ms = domainStart + ((domainEnd - domainStart) * i) / (count - 1);
        const anchor = i === 0 ? "start" : i === count - 1 ? "end" : "middle";
        return `
      <text x="${xAtTime(ms).toFixed(1)}" y="${(height - 10).toFixed(1)}" text-anchor="${anchor}"
        class="fill-current text-muted text-caption" font-family="var(--font-mono)"
      >${escapeHTML(formatBucketLabel(granularity, new Date(ms).toISOString()))}</text>
    `;
      }).join("");
    })()
    : xLabelIdx
      .map((i) => `
      <text x="${placed[i].x.toFixed(1)}" y="${(height - 10).toFixed(1)}" text-anchor="middle"
        class="fill-current text-muted text-caption" font-family="var(--font-mono)"
      >${escapeHTML(formatBucketLabel(granularity, data[i].time))}</text>
    `)
      .join("");

  // Remembered legend toggles decide which series start hidden (read once).
  const seriesVisibility = legendVisibility("latency");
  const legendMarkup = includeLegend
    ? legendRow([...latencySeriesLegendItems(), ...statusLegendItems()], "latency")
    : "";

  return `
    <div class="w-full">
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="${escapeHTML(t("Latency history chart"))}">
        ${lineClipDefs}
        ${yGrid}
        ${statusStrip}
        <g data-legend-key="series-peak" class="${keyShown(seriesVisibility, "series-peak") ? "" : "hidden"}">
          <g${lineClipAttr}>${maxPlotSegments
      .map((segment) => `<polyline points="${segment.map((pt) => `${pt.x.toFixed(1)},${pt.yMax.toFixed(1)}`).join(" ")}" fill="none" class="stroke-warning/70" stroke-width="1.25" stroke-dasharray="4 3" stroke-linejoin="round" />`)
      .join("")}</g>
        </g>
        <g data-legend-key="series-min" class="${keyShown(seriesVisibility, "series-min") ? "" : "hidden"}">
          <g${lineClipAttr}>${minPlotSegments
      .map((segment) => `<polyline points="${segment.map((pt) => `${pt.x.toFixed(1)},${pt.yMin.toFixed(1)}`).join(" ")}" fill="none" class="stroke-success/70" stroke-width="1.25" stroke-dasharray="2 2" stroke-linejoin="round" />`)
      .join("")}</g>
        </g>
        <g data-legend-key="series-avg" class="${keyShown(seriesVisibility, "series-avg") ? "" : "hidden"}">
          <g${lineClipAttr}>${avgPlotSegments
      .map((segment) => `<polyline points="${segment.map((pt) => `${pt.x.toFixed(1)},${pt.yAvg.toFixed(1)}`).join(" ")}" fill="none" class="stroke-info" stroke-width="1.75" stroke-linejoin="round" />`)
      .join("")}</g>
          ${dots}
        </g>
        ${crosshairLineSvg(PAD_T, PAD_T + innerH)}
        ${xLabels}
      </svg>
      ${legendMarkup}
    </div>
  `.trim();
}

/**
 * Render the Change Detection history as a chronological event chart.
 * Each point is an actual recorded CHANGE_DETECTED event — never bucketed
 * or averaged. Events whose x-positions would overlap (see
 * MIN_EVENT_CLUSTER_GAP_PX) are grouped into a single clickable cluster
 * marker instead of stacking indistinguishable dots; reportsView.js wires
 * cluster clicks to re-call this same function with startTime/endTime
 * narrowed to the cluster's own span, which is what "expands" it. The
 * event list below always remains the exact one-to-one representation of
 * every event, independent of how the chart above groups them.
 *
 * @param {import('./reportsData.js').ChangeHistoryPoint[]} points
 * @param {"hour"|"day"|"month"|"year"} [granularity] - only affects which
 *   points reportsView.js fetches for; axis label precision here is now
 *   driven by the actual visible window width (see formatEventLabel), not
 *   by this tab, so a zoomed-in view doesn't show 8 identical "Sept 2026"
 *   labels just because the outer tab was "Month".
 * @param {string|null} [startTime]
 * @param {string|null} [endTime]
 * @param {number} [width]
 * @param {number} [height]
 * @returns {string}
 */
export function buildChangeHistoryChartSvg(
  points,
  granularity = "day",
  startTime = null,
  endTime = null,
  width = 720,
  height = CHANGE_CHART_HEIGHT,
) {
  const rangeStart = new Date(startTime || 0).getTime();
  const rangeEnd = new Date(endTime || 0).getTime();
  const hasRange = Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart;

  // The selected Reports range is authoritative. Keep the filter here as a
  // final guard so both the chart and the event list only show events inside
  // the currently selected granularity window.
  const data = (points || [])
    .filter((p) => p?.time && p?.changeKey)
    .map((p) => ({ ...p, _ms: new Date(p.time).getTime() }))
    .filter((p) => Number.isFinite(p._ms))
    .filter((p) => !hasRange || (p._ms >= rangeStart && p._ms <= rangeEnd))
    .sort((a, b) => a._ms - b._ms);

  if (!data.length) {
    return `<div class="text-body p-4 text-muted">${t("No change history in this window.")}</div>`;
  }

  const innerW = width - PAD_L - PAD_R;
  const domainStart = hasRange ? rangeStart : data[0]._ms;
  const dataLast = data[data.length - 1]._ms;
  const domainEnd = hasRange
    ? rangeEnd
    : (dataLast > domainStart ? dataLast : domainStart + 60 * 60 * 1000);
  const domainSpan = Math.max(1, domainEnd - domainStart);
  const xAt = (ms) =>
    PAD_L + (innerW * Math.max(0, Math.min(domainSpan, ms - domainStart))) / domainSpan;
  const centerY = CHANGE_CHART_CENTER_Y;

  const clusters = clusterizeEvents(data, xAt, MIN_EVENT_CLUSTER_GAP_PX);

  // Sequence numbers (#1, #2, …) match the list below 1:1 — the list is
  // just `data` in order, and clusterizeEvents only ever appends to the
  // last cluster while walking `data` in order, so each cluster's items
  // are exactly one contiguous run of `data` indices. Tracking a running
  // counter here is enough to recover that range without re-searching.
  let seq = 0;
  const seqLabelCandidates = [];
  const events = clusters.map((cluster, clusterIdx) => {
    const x = cluster.x;
    const firstSeq = seq + 1;
    seq += cluster.items.length;
    const lastSeq = seq;
    const seqText = firstSeq === lastSeq ? `#${firstSeq}` : `#${firstSeq}-${lastSeq}`;
    seqLabelCandidates.push({ x, text: seqText });

    if (cluster.items.length === 1) {
      const p = cluster.items[0];
      const timeLabel = formatDateTime(new Date(p._ms));
      const previous = p.previousKey ? `${p.previousKey} → ` : "";
      const transition = `${previous}${p.changeKey}`;
      const extraMessage = dedupeChangeMessage(p.message, transition);
      const tip = `${seqText} · ${timeLabel}\n${transition}${p.changeMethod ? `\n${t("Method")}: ${p.changeMethod}` : ""}${extraMessage ? `\n${extraMessage}` : ""}`;

      return `
        <line x1="${x.toFixed(1)}" y1="${(centerY - CHANGE_CHART_TICK_HALF).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(centerY + CHANGE_CHART_TICK_HALF).toFixed(1)}"
          class="stroke-warning/30" stroke-width="1" />
        <circle cx="${x.toFixed(1)}" cy="${centerY.toFixed(1)}" r="4" class="fill-warning stroke-base-100" stroke-width="1.5"
          data-tip-snap data-cx="${x.toFixed(1)}" data-tip="${escapeHTML(tip)}"
          data-seq-start="${firstSeq}" data-seq-end="${lastSeq}"
        ></circle>
      `;
    }

    // Multi-event cluster: a bigger, count-labeled marker plus the same
    // vertical guide line as a singleton, so the #range label above it
    // reads the same way. data-cluster-start/-end carry the cluster's own
    // real time span so reportsView.js can zoom the chart into exactly
    // that window on click, with no knowledge of how clustering works.
    const startMs = cluster.items[0]._ms;
    const endMs = cluster.items[cluster.items.length - 1]._ms;
    const rangeLabel = `${formatDateTime(new Date(startMs))} → ${formatDateTime(new Date(endMs))}`;
    const tip = `${seqText} · ${t("{{n}} changes", { n: cluster.items.length })}\n${rangeLabel}`;
    // 12px digits: two fit the 20px marker, a longer label gets a bigger one
    const markerLabel = cluster.items.length > 99 ? "99+" : String(cluster.items.length);
    const markerR = markerLabel.length >= 3 ? 15 : 10;

    return `
      <g data-change-cluster="${clusterIdx}"
         data-cluster-start="${new Date(startMs).toISOString()}"
         data-cluster-end="${new Date(endMs).toISOString()}"
         class="cursor-pointer" role="button" tabindex="0"
         aria-label="${escapeHTML(t("{{seq}}, {{n}} changes, {{range}}. Activate to zoom in.", { seq: seqText, n: cluster.items.length, range: rangeLabel }))}">
        <line x1="${x.toFixed(1)}" y1="${(centerY - CHANGE_CHART_TICK_HALF).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(centerY + CHANGE_CHART_TICK_HALF).toFixed(1)}"
          class="stroke-warning/30" stroke-width="1" />
        <circle cx="${x.toFixed(1)}" cy="${centerY.toFixed(1)}" r="${markerR}" class="fill-warning stroke-base-100" stroke-width="1.5"
          data-tip-snap data-cx="${x.toFixed(1)}" data-tip="${escapeHTML(tip)}"
          data-seq-start="${firstSeq}" data-seq-end="${lastSeq}"
        ></circle>
        <text x="${x.toFixed(1)}" y="${(centerY + 4).toFixed(1)}" text-anchor="middle"
          font-weight="600" class="fill-base-100 text-caption" style="pointer-events:none">${markerLabel}</text>
      </g>
    `;
  }).join("");

  // Sequence-number labels sit in their own row above the marks and use
  // the same collision-avoidance pass as the date labels below — kept
  // separate because the two rows can thin out independently (a stretch
  // of numbers might fit while dates there would collide, or vice versa).
  // A number suppressed for lack of room is still in each mark's tooltip
  // and, unambiguously, in the list below.
  const seqLabelIdx = selectNonOverlappingLabels(seqLabelCandidates, 6, 7.2);
  const seqLabels = seqLabelIdx.map((i) => {
    const c = seqLabelCandidates[i];
    return `
      <text x="${c.x.toFixed(1)}" y="${CHANGE_CHART_SEQ_Y.toFixed(1)}" text-anchor="middle"
        class="fill-current text-muted text-caption" font-family="var(--font-mono)"
      >${escapeHTML(c.text)}</text>
    `;
  }).join("");

  // Date labels are anchored to the same marks (clusters/points) drawn
  // above, never computed as an independent subdivision of the time range
  // — that decoupling was the original bug (a label could describe a
  // moment with no mark anywhere near it). Selection itself is pixel-based
  // (see selectNonOverlappingLabels) rather than evenly-spaced-by-index,
  // since change-event clusters aren't evenly spaced in x.
  const dateLabelCandidates = clusters.map((cluster) => ({
    x: cluster.x,
    text: formatEventLabel(domainSpan, new Date(cluster.items[0]._ms).toISOString()),
  }));
  const dateLabelIdx = selectNonOverlappingLabels(dateLabelCandidates, 12);
  const xLabels = dateLabelIdx.map((i) => {
    const c = dateLabelCandidates[i];
    return `
      <text x="${c.x.toFixed(1)}" y="${CHANGE_CHART_DATE_Y.toFixed(1)}" text-anchor="middle"
        class="fill-current text-muted text-caption" font-family="var(--font-mono)"
      >${escapeHTML(c.text)}</text>
    `;
  }).join("");

  // The one place every change event's full detail (method, message, full
  // from→to) is readable as text rather than requiring a hover — the chart
  // marks above are for spotting WHEN something changed; this list is for
  // reading WHAT changed. Newest first, matching how a report is actually
  // read ("what happened lately"); #N still refers to chronological order
  // (oldest = #1), so numbering here counts down while listing top-to-bottom.
  // Map each chronological seq to its cluster's [start, end] so list-row
  // hover can highlight the same group the chart mark represents.
  const seqClusterRange = new Map();
  {
    let running = 0;
    for (const cluster of clusters) {
      const firstSeq = running + 1;
      running += cluster.items.length;
      const lastSeq = running;
      for (let n = firstSeq; n <= lastSeq; n++) {
        seqClusterRange.set(n, { firstSeq, lastSeq });
      }
    }
  }

  const versionList = data
    .map((p, index) => {
      const seq = index + 1;
      const range = seqClusterRange.get(seq) || { firstSeq: seq, lastSeq: seq };
      const timeLabel = formatDateTime(new Date(p._ms), {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const previous = p.previousKey ? `${p.previousKey} → ` : "";
      const transition = `${previous}${p.changeKey}`;
      const extraMessage = dedupeChangeMessage(p.message, transition);
      return {
        seq,
        html: `
          <div class="min-w-0 px-1.5 py-1 text-caption border-b border-base-content/5 last:border-b-0 transition-colors duration-150 cursor-pointer"
               tabindex="0"
               data-seq="${seq}"
               data-seq-start="${range.firstSeq}"
               data-seq-end="${range.lastSeq}">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="shrink-0 font-mono w-7 text-right text-muted">#${seq}</span>
              <span class="shrink-0 font-mono text-muted">${escapeHTML(timeLabel)}</span>
              ${p.changeMethod ? `<span class="badge badge-outline badge-sm">${escapeHTML(p.changeMethod)}</span>` : ""}
            </div>
            <div class="mt-0.5 pl-9 font-mono text-muted truncate" title="${escapeHTML(transition)}">${escapeHTML(transition)}</div>
            ${extraMessage ? `<div class="pl-9 truncate text-muted" title="${escapeHTML(extraMessage)}">${escapeHTML(extraMessage)}</div>` : ""}
          </div>
        `,
      };
    })
    .reverse()
    .map((row) => row.html)
    .join("");

  const crosshair = changeCrosshairSvg(height);

  return `
    <div class="w-full">
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="${escapeHTML(t("Change Detection history chart"))}">
        <line x1="${PAD_L}" y1="${centerY.toFixed(1)}" x2="${(PAD_L + innerW).toFixed(1)}" y2="${centerY.toFixed(1)}"
          class="stroke-base-content/20" stroke-width="1" />
        ${crosshair.band}
        ${events}
        ${crosshair.line}
        ${seqLabels}
        ${xLabels}
      </svg>
      <div data-change-list class="mt-1 max-h-56 overflow-y-auto border border-base-content/10 rounded-box divide-y divide-base-content/5">
        ${versionList}
      </div>
    </div>
  `.trim();
}