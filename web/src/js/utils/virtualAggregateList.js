/**
 * Row-window virtual list for Aggregate dense rows (Flat + Grouped body).
 *
 * L2 in the lazy stack:
 *   L1 data-group-lazy — whether a group body is mountable at all
 *   L2 this module   — which rows inside a mountable body are in the DOM
 *
 * Performance notes:
 * - Small lists (≤ threshold) render static HTML (cheaper than windowing).
 * - Status-bar refresh is SCOPED to the window root (not whole document)
 *   so Expand All does not re-paint every bar O(n²) times.
 * - Mounts are flushed a few lists per frame to keep INP sane.
 */

import { renderAggregateRow } from "../components/AggregateRow.js";
import { bindLazySparklines } from "./lazySparkline.js";
import { getGlobalLatencyExpanded } from "../state/latencyExpandState.js";
import { morphInto } from "./domMorph.js";
import { createHeightModel, createHeightStore, DEFAULT_ROW_ESTIMATE_PX } from "./virtualHeights.js";

/** @type {Map<string, VirtualSpec>} */
const specs = new Map();

let seq = 0;

/** Estimated dense row height (min-h-[3.25rem] + border ≈ 52–56px); only used for rows never measured. */
export const VIRTUAL_ROW_ESTIMATE_PX = DEFAULT_ROW_ESTIMATE_PX;

/** Measured row heights survive full re-renders (every refresh tick rebuilds the list). */
const heightStore = createHeightStore();

/** Per list: the row at the top of the screen and its screen position, as of the last update (survives re-renders). */
const lastAnchors = new Map();

/** Estimate bounds for rows that were never measured. */
const MIN_ESTIMATE_PX = 32;
const MAX_ESTIMATE_PX = 400;

/**
 * Below this size, emit static rows (no spacer). Was 16 — lists of ~20 targets
 * then used a fixed-rowH spacer that often disagreed with real row height and
 * left a large empty band at the bottom of the panel. Static DOM is cheaper
 * than a wrong spacer for typical dashboard sizes.
 */
const VIRTUAL_THRESHOLD = 64;

/** Rows above/below the viewport kept mounted while idle (cheap timed refreshes). */
const OVERSCAN = 4;

/**
 * While the user scrolls, overscan grows to about one viewport on each side, so a quick flick on a slow
 * machine does not outrun the rows (the browser scrolls on the compositor thread; rows can only be
 * rendered on the main thread, and any gap shows the bare page background as a black/white flash).
 */
const MAX_OVERSCAN = 14;

/** Measure-and-recheck rounds per update (estimated heights -> real heights). */
const MAX_LAYOUT_PASSES = 3;

/** Safety cap on rows mounted at once (a wrong height estimate must not mount thousands). */
const MAX_ROWS_HARD_CAP = 80;

/**
 * Overscan (rows per side) for the current viewport: about one viewport, within [OVERSCAN, MAX_OVERSCAN].
 *
 * @param {number} viewportPx
 * @param {number} rowH
 * @returns {number}
 */
export function adaptiveOverscan(viewportPx, rowH) {
  if (!(viewportPx > 0) || !(rowH > 0)) return OVERSCAN;
  return Math.min(MAX_OVERSCAN, Math.max(OVERSCAN, Math.ceil(viewportPx / rowH)));
}

/**
 * How to get from the mounted window `prev` to `next` (half-open item index ranges) by touching as few rows
 * as possible. Rows that stay in range keep their DOM (and their already painted status bars and sparklines).
 *
 * @param {{ start: number, end: number } | null} prev
 * @param {{ start: number, end: number }} next
 * @returns {{
 *   mode: "same" | "rebuild" | "incremental",
 *   removeBefore: [number, number], removeAfter: [number, number],
 *   addBefore: [number, number], addAfter: [number, number]
 * }}
 */
export function planWindowUpdate(prev, next) {
  const none = /** @type {[number, number]} */ ([0, 0]);
  const plan = (mode, extra = {}) => ({
    mode, removeBefore: none, removeAfter: none, addBefore: none, addAfter: none, ...extra,
  });

  if (!prev || prev.end <= prev.start) return plan("rebuild");
  if (prev.start === next.start && prev.end === next.end) return plan("same");
  // No overlap: nothing to keep, a rebuild is the cheaper and simpler path.
  if (next.start >= prev.end || next.end <= prev.start) return plan("rebuild");

  return plan("incremental", {
    removeBefore: [prev.start, Math.min(next.start, prev.end)],
    removeAfter: [Math.max(next.end, prev.start), prev.end],
    addBefore: [next.start, Math.min(prev.start, next.end)],
    addAfter: [Math.max(prev.end, next.start), next.end],
  });
}

/** Estimate for unmeasured rows: caller hint, else the mean of rows measured so far, else a default. */
function initialEstimate(hint) {
  let guess = Number(hint) > 0 ? Number(hint) : heightStore.meanAll();
  if (!(guess > 0)) {
    let expanded = false;
    try { expanded = getGlobalLatencyExpanded() === true; } catch (_) { /* ignore */ }
    guess = expanded ? 96 : VIRTUAL_ROW_ESTIMATE_PX;
  }
  return Math.min(MAX_ESTIMATE_PX, Math.max(MIN_ESTIMATE_PX, guess));
}

function clampEstimate(v) {
  return v > 0 ? Math.min(MAX_ESTIMATE_PX, Math.max(MIN_ESTIMATE_PX, v)) : undefined;
}

/** Things besides width that change row geometry; a change drops the remembered heights. */
function layoutSignature() {
  try {
    return getGlobalLatencyExpanded() === true ? "latency-open" : "latency-default";
  } catch (_) {
    return "latency-default";
  }
}


/**
 * @typedef {object} VirtualSpec
 * @property {Array} items
 * @property {object} rowCtx
 * @property {(entry: object, index: number) => object} buildRowCtx
 * @property {string[]} keys
 * @property {string} listKey
 * @property {ReturnType<typeof createHeightModel>} model
 */

/**
 * @param {Array} items
 * @param {object} opts
 * @param {object} opts.rowCtx
 * @param {(entry: object, index: number) => object} [opts.buildRowCtx]
 * @param {number} [opts.rowH] estimate for rows never measured
 * @param {string} [opts.listKey] stable list identity (group id) for the persisted height store
 * @returns {{ html: string, keys: string[], virtualId: string|null }}
 */
export function createVirtualAggregateList(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const rowCtx = opts.rowCtx || {};
  const buildRowCtx =
    typeof opts.buildRowCtx === "function" ? opts.buildRowCtx : () => ({});

  const keys = [];
  for (const entry of list) {
    const item = entry?.item ?? entry;
    const entityId =
      item?.id ?? entry?.d?.entity_id ?? entry?.d?.id ?? null;
    const name = item?.name || entry?.d?.name || item?.url || "";
    keys.push(entityId != null ? `entity-${entityId}` : name);
  }

  // Static HTML for small lists (windowing not worth it). Phone-sized cards are windowed too now: row
  // heights are measured, so the spacer no longer underestimates them.
  if (list.length <= VIRTUAL_THRESHOLD) {
    let html = "";
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      try {
        const extra = buildRowCtx(entry, i) || {};
        const { html: rowHtml } = renderAggregateRow(entry, {
          ...rowCtx,
          ...extra,
          expanded: true,
        });
        html += rowHtml;
      } catch (err) {
        console.error("[virtualAggregateList] static row failed", err);
      }
    }
    return { html, keys, virtualId: null };
  }

  const virtualId = `vl-${++seq}`;
  const listKey = String(opts.listKey ?? rowCtx.groupId ?? "list");
  const model = createHeightModel(list.length, {
    estimate: initialEstimate(opts.rowH),
    initial: (i) => heightStore.read(listKey, keys[i]),
  });
  specs.set(virtualId, { items: list, rowCtx, buildRowCtx, keys, listKey, model });

  const totalH = Math.round(model.total());
  // overflow-x-clip only (see input.css): do not clip Y — expanded latency
  // drawers on the last rows were cut off when rowH lagged real height.
  // bg-inherit fills gaps during scroll/rebuild so the page background never
  // flashes through (black/white on slow machines).
  const html = `
    <div
      class="ug-virtual-list relative w-full min-w-0 overflow-x-clip bg-inherit"
      data-ug-virtual="${escapeAttr(virtualId)}"
      data-ug-virtual-count="${list.length}"
    >
      <div
        class="ug-virtual-space w-full pointer-events-none bg-inherit"
        data-ug-virtual-space
        style="height:${totalH}px"
        aria-hidden="true"
      ></div>
      <div
        class="ug-virtual-window absolute left-0 right-0 top-0 will-change-transform bg-inherit"
        data-ug-virtual-window
      ></div>
    </div>
  `;

  return { html, keys, virtualId };
}

/** @type {{ el: HTMLElement, id: string, hooks: object }[]} */
let mountQueue = [];
let mountFlushScheduled = false;

/**
 * Mount / remount all virtual lists under root (call after innerHTML paint).
 * Work is spread across frames when many lists appear at once (Expand All).
 *
 * @param {ParentNode} root
 * @param {{
 *   resolveLatencyRows?: () => object|Map,
 *   refreshStatusBars?: (scope?: ParentNode) => void,
 * }} [hooks]
 */
export function bindVirtualAggregateLists(root, hooks = {}) {
  if (!root || !root.querySelectorAll) return;

  root.querySelectorAll("[data-ug-virtual]").forEach((node) => {
    if (!(node instanceof HTMLElement)) return;
    const id = node.getAttribute("data-ug-virtual");
    if (!id || !specs.has(id)) return;
    // Avoid double-queue if already bound and still connected
    if (node.dataset.ugVirtualBound === "1" && controllers.has(node)) {
      return;
    }
    mountQueue.push({ el: node, id, hooks });
  });

  scheduleMountFlush();
}

function scheduleMountFlush() {
  if (mountFlushScheduled) return;
  if (!mountQueue.length) return;
  mountFlushScheduled = true;
  const run = () => {
    mountFlushScheduled = false;
    // A few lists per frame keeps Expand All INP under control
    const budget = 2;
    let n = 0;
    while (mountQueue.length && n < budget) {
      const job = mountQueue.shift();
      if (!job) break;
      if (!job.el.isConnected) continue;
      try {
        mountVirtualList(job.el, job.id, job.hooks);
        n += 1;
      } catch (err) {
        console.error("[virtualAggregateList] mount failed", err);
      }
    }
    if (mountQueue.length) scheduleMountFlush();
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    setTimeout(run, 0);
  }
}

/**
 * Drop specs that are no longer in the document (full re-render).
 */
export function pruneVirtualAggregateSpecs() {
  mountQueue = [];
  for (const id of [...specs.keys()]) {
    if (typeof document === "undefined") {
      specs.delete(id);
      continue;
    }
    if (!document.querySelector(`[data-ug-virtual="${cssEscape(id)}"]`)) {
      specs.delete(id);
    }
  }
}

/** @type {WeakMap<HTMLElement, { destroy: () => void }>} */
const controllers = new WeakMap();

/**
 * @param {HTMLElement} el
 * @param {string} id
 * @param {object} hooks
 */
function mountVirtualList(el, id, hooks) {
  const prev = controllers.get(el);
  if (prev) {
    try {
      prev.destroy();
    } catch (_) { /* ignore */ }
  }

  const spec = specs.get(id);
  if (!spec) return;

  const space = el.querySelector("[data-ug-virtual-space]");
  const win = el.querySelector("[data-ug-virtual-window]");
  if (!space || !win) return;

  el.dataset.ugVirtualBound = "1";

  const { model, listKey } = spec;
  const widthNow = () => Math.round(el.getBoundingClientRect().width);

  // Nothing measured yet for this list: re-base the estimate once from the first rows that are measured.
  let calibrateEstimate = heightStore.mean(listKey) === null;

  // Heights remembered from an earlier render are only valid for the same width / layout.
  let lastWidth = widthNow();
  if (heightStore.validate(listKey, lastWidth, layoutSignature())) {
    model.forgetOutside(0, 0, clampEstimate(heightStore.meanAll()));
  }
  space.style.height = `${model.total()}px`;
  const keyIndex = new Map(spec.keys.map((k, i) => [k, i]));

  let raf = 0;
  let lastStart = -1;
  let lastEnd = -1;
  let destroyed = false;
  /** Index of the first row that reaches into the viewport; rows above it are "off-screen above". */
  let anchorIdx = -1;

  const scrollRoot = getScrollParent(el);

  /** Rows currently in the window, by item index, and the reverse lookup. */
  const mounted = new Map();
  const rowIndex = new WeakMap();
  let overscan = OVERSCAN;

  const viewport = () => {
    if (scrollRoot instanceof Element) {
      const r = scrollRoot.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    }
    return { top: 0, bottom: document.documentElement.clientHeight || window.innerHeight || 800 };
  };

  /** Moves the scroll position by d px without smooth-scroll animation. */
  const adjustScroll = (d) => {
    if (!d) return;
    if (scrollRoot instanceof Element) {
      scrollRoot.scrollTop += d;
      return;
    }
    try {
      window.scrollBy({ top: d, behavior: "instant" });
    } catch (_) {
      window.scrollBy(0, d);
    }
  };

  /** @returns {{ key: string, top: number } | null} first row of the previous render that reaches into the viewport */
  function readCarriedAnchor() {
    const viewTop = viewport().top;
    for (const row of win.children) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > viewTop) {
        const key = row.getAttribute("data-key");
        return key ? { key, top: rect.top } : null;
      }
    }
    return null;
  }

  const track = (idx, row) => {
    mounted.set(idx, row);
    rowIndex.set(row, idx);
    rowObserver?.observe(row, { box: "border-box" }); // rows are measured by their border box
  };
  const untrack = (idx) => {
    const row = mounted.get(idx);
    if (!row) return;
    rowObserver?.unobserve(row);
    rowIndex.delete(row);
    row.remove();
    mounted.delete(idx);
  };

  /** Reads the real height of rows into the model and the store. @returns true if any height changed */
  const measureRows = (rows) => {
    let changed = false;
    for (const row of rows) {
      const idx = rowIndex.get(row);
      if (idx === undefined) continue;
      const h = row.getBoundingClientRect().height;
      heightStore.write(listKey, spec.keys[idx], h);
      if (model.set(idx, h)) changed = true;
    }
    return changed;
  };

  /** First mounted row whose bottom edge is below the viewport top, with its viewport position. */
  const pickAnchor = (viewTop) => {
    for (const row of win.children) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > viewTop) {
        const idx = rowIndex.get(row);
        return idx === undefined ? null : { row, idx, top: rect.top };
      }
    }
    return null;
  };

  // Rows can change height after they are mounted (latency drawer, web fonts, a language switch).
  // A row above the anchor growing would push the visible rows down: scroll by the same amount.
  const rowObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          if (destroyed) return;
          let aboveAnchor = 0;
          let changed = false;
          for (const entry of entries) {
            const idx = rowIndex.get(entry.target);
            if (idx === undefined) continue;
            const before = model.heightOf(idx);
            const h = entry.target.getBoundingClientRect().height;
            if (!model.set(idx, h)) continue;
            heightStore.write(listKey, spec.keys[idx], h);
            changed = true;
            if (idx < anchorIdx) aboveAnchor += h - before;
          }
          if (!changed) return;
          space.style.height = `${model.total()}px`;
          adjustScroll(aboveAnchor);
        })
      : null;

  /**
   * @param {ParentNode} [statusScope] where to repaint status bars (default: the whole window)
   */
  const paintStatusAndSparklines = (statusScope = win) => {
    try {
      const latency =
        typeof hooks.resolveLatencyRows === "function"
          ? hooks.resolveLatencyRows()
          : {};
      bindLazySparklines(win, latency);
    } catch (_) { /* non-fatal */ }

    // SCOPED: only bars inside this scope — critical for Expand All INP and for fast scrolling
    try {
      hooks.refreshStatusBars?.(statusScope);
    } catch (_) { /* non-fatal */ }
  };

  /** A scope that exposes only the given rows to refreshStatusBars() (it only needs querySelectorAll). */
  const scopeOf = (elements) => ({
    querySelectorAll: (selector) => elements.flatMap((row) => [...row.querySelectorAll(selector)]),
  });

  /** HTML for items [from, to) plus the item index of each row that rendered. */
  const renderRows = (from, to) => {
    const indexes = [];
    let html = "";
    for (let i = from; i < to; i += 1) {
      const entry = spec.items[i];
      if (!entry) continue;
      const extra = spec.buildRowCtx(entry, i) || {};
      try {
        const { html: rowHtml } = renderAggregateRow(entry, {
          ...spec.rowCtx,
          ...extra,
          expanded: true,
        });
        html += rowHtml;
        indexes.push(i);
      } catch (err) {
        console.error("[virtualAggregateList] row render failed", err);
      }
    }
    return { indexes, html };
  };

  /**
   * Parses rows [from, to) into elements, one per rendered item.
   * @returns {{ indexes: number[], fragment: DocumentFragment, elements: Element[] } | null}
   *   null if the markup did not produce exactly one root element per row
   */
  const buildRows = (from, to) => {
    const { indexes, html } = renderRows(from, to);
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const elements = [...tpl.content.children];
    if (elements.length !== indexes.length) return null;
    return { indexes, fragment: tpl.content, elements };
  };

  let adoptExistingRows = win.children.length > 0;
  const rebuild = (range) => {
    for (const idx of [...mounted.keys()]) untrack(idx);
    const { indexes, html } = renderRows(range.start, range.end);
    if (adoptExistingRows) {
      adoptExistingRows = false;
      morphInto(win, html, { isOpaque: (el) => el.classList.contains("status-container") });
    } else {
      win.innerHTML = html;
    }
    // Only track the rows if the markup is one root per row; otherwise the next update rebuilds again.
    if (win.children.length === indexes.length) {
      indexes.forEach((idx, k) => track(idx, win.children[k]));
    }
    return [...win.children];
  };

  /** Keeps the rows that stay in range; renders only the rows that enter. @returns added rows, or null */
  const applyPlan = (plan) => {
    for (const [from, to] of [plan.removeBefore, plan.removeAfter]) {
      for (let i = from; i < to; i += 1) untrack(i);
    }

    const added = [];
    const insert = ([from, to], place) => {
      if (to <= from) return true;
      const built = buildRows(from, to);
      if (!built) return false;
      place(built.fragment);
      built.indexes.forEach((idx, k) => track(idx, built.elements[k]));
      added.push(...built.elements);
      return true;
    };

    const ok =
      insert(plan.addBefore, (fragment) => win.insertBefore(fragment, win.firstElementChild)) &&
      insert(plan.addAfter, (fragment) => win.appendChild(fragment));

    return ok ? added : null;
  };

  const update = () => {
    raf = 0;
    if (destroyed || !el.isConnected) return;
    // Collapsed group (display:none): there is nothing to measure and every row would read as 0px.
    if (el.getClientRects().length === 0) return;

    const view = viewport();
    const listTop = el.getBoundingClientRect().top;
    const anchor = pickAnchor(view.top);
    anchorIdx = anchor?.idx ?? -1; // kept current on every update, not only when the window changes
    if (anchor) lastAnchors.set(listKey, { key: spec.keys[anchor.idx], top: anchor.top });

    let added = [];
    let moved = false;

    // Pass 1 picks rows from estimated heights; once they are measured the range can shift, so run again
    // (usually a no-op) to make sure the window really covers the viewport.
    for (let pass = 0; pass < MAX_LAYOUT_PASSES; pass += 1) {
      const pad = overscan * model.estimate;
      let range = model.rangeIn(view.top - listTop - pad, view.bottom - listTop + pad);
      if (range.end - range.start > MAX_ROWS_HARD_CAP) {
        range = { start: range.start, end: range.start + MAX_ROWS_HARD_CAP };
      }
      // Nothing to show (list far off-screen) and nothing mounted: do not rebuild an empty window.
      if (range.end <= range.start && mounted.size === 0 && lastStart >= 0) break;

      const plan = planWindowUpdate(lastStart >= 0 ? { start: lastStart, end: lastEnd } : null, range);
      if (plan.mode === "same") break;

      let batch = plan.mode === "incremental" ? applyPlan(plan) : null;
      const rebuiltNow = batch === null;
      if (rebuiltNow) {
        batch = rebuild(range);
        added = [];
      }
      added = added.concat(batch);
      lastStart = range.start;
      lastEnd = range.end;
      moved = true;

      // Position the window, paint the new rows (status bars change a row's height: a phone card is 154px
      // empty and 158px painted), and only then measure, so the model sees the final heights.
      win.style.transform = `translateY(${model.offsetOf(Math.max(0, lastStart))}px)`;
      paintStatusAndSparklines(rebuiltNow ? win : scopeOf(batch));

      const changed = measureRows(batch);
      if (calibrateEstimate && batch.length) {
        calibrateEstimate = false;
        const mean = batch.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0) / batch.length;
        if (Math.abs(mean - model.estimate) / model.estimate > 0.08) {
          model.setEstimate(mean);
          continue; // the range was picked from the old estimate: pick again
        }
      }
      if (!changed) break;
    }

    if (!moved) {
      if (win.querySelector(".status-container:empty")) paintStatusAndSparklines();
      return;
    }

    // Position the window from real heights, size the spacer from the same model, then undo any
    // shift of the row the user was looking at (rows above it were measured for the first time).
    win.style.transform = `translateY(${model.offsetOf(Math.max(0, lastStart))}px)`;
    space.style.height = `${model.total()}px`;
    if (carriedPending) {
      // Rows between the window start and the carried row were measured just now: remove what is left.
      const key = carriedPending.key;
      const row = [...win.children].find((r) => r.getAttribute("data-key") === key);
      if (row) adjustScroll(row.getBoundingClientRect().top - carriedPending.top);
      carriedPending = null;
    }
    if (anchor?.row.isConnected) {
      adjustScroll(anchor.row.getBoundingClientRect().top - anchor.top);
    }
    const settled = pickAnchor(view.top);
    anchorIdx = settled?.idx ?? -1;
    if (settled) lastAnchors.set(listKey, { key: spec.keys[settled.idx], top: settled.top });

  };

  const schedule = () => {
    if (destroyed) return;
    if (raf) return;
    raf = requestAnimationFrame(update);
  };

  const onScroll = () => {
    const viewportPx = scrollRoot instanceof Element ? scrollRoot.clientHeight : window.innerHeight;
    overscan = adaptiveOverscan(viewportPx, model.estimate);
    schedule();
  };
  const onResize = () => {
    const w = widthNow();
    if (Math.abs(w - lastWidth) > 1) {
      // Heights outside the window are stale now; mounted rows re-report through the ResizeObserver.
      lastWidth = w;
      heightStore.validate(listKey, w, layoutSignature());
      model.forgetOutside(Math.max(0, lastStart), Math.max(0, lastEnd), clampEstimate(heightStore.meanAll()));
      for (const [idx, row] of mounted) heightStore.write(listKey, spec.keys[idx], row.getBoundingClientRect().height);
    }
    schedule();
  };

  const target = scrollRoot === window ? window : scrollRoot;
  target.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onResize, { passive: true });

  controllers.set(el, {
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      rowObserver?.disconnect();
      target.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      delete el.dataset.ugVirtualBound;
    },
  });

  // A refresh re-binds an element that still shows the previous render's rows: put the row the user was
  // looking at (found by its data-key) back at the same screen position; its offset in the new model may differ.
  const carried = readCarriedAnchor() ?? lastAnchors.get(listKey) ?? null;
  let carriedPending = carried;
  if (carried) {
    const idx = keyIndex.get(carried.key);
    if (idx !== undefined) adjustScroll(el.getBoundingClientRect().top + model.offsetOf(idx) - carried.top);
  }

  // Synchronous first paint — avoids one blank frame after timed refresh
  // (innerHTML shells → rAF rows was visible as a black/empty flash).
  try {
    update();
  } catch (err) {
    console.error("[virtualAggregateList] first paint failed", err);
    schedule();
  }
}

function getScrollParent(el) {
  let p = el.parentElement;
  while (p) {
    const style = window.getComputedStyle(p);
    const oy = style.overflowY;
    if (
      (oy === "auto" || oy === "scroll" || oy === "overlay") &&
      p.scrollHeight > p.clientHeight + 1
    ) {
      return p;
    }
    p = p.parentElement;
  }
  return window;
}

function escapeAttr(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function cssEscape(id) {
  if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(String(id));
  return String(id).replace(/"/g, '\\"');
}
