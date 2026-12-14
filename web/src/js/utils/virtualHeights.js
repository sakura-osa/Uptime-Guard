/**
 * Variable-row-height model for the aggregate virtual list (pure, no DOM).
 *
 * Rows are NOT all the same height (wrapping tag chips, descriptions, an open latency drawer), so the
 * list keeps the measured height of every row it has seen and falls back to a frozen estimate for the
 * rest. Offsets are prefix sums, so a row's position never depends on an average.
 */

export const DEFAULT_ROW_ESTIMATE_PX = 56;
const CHANGE_EPSILON_PX = 0.5;
const MAX_ROW_PX = 4000;

/** @param {unknown} v */
const isUsableHeight = (v) => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_ROW_PX;

/**
 * @param {number} count
 * @param {{ estimate?: number, initial?: (index: number) => number | undefined }} [opts]
 */
export function createHeightModel(count, opts = {}) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  let estimate = isUsableHeight(opts.estimate) ? opts.estimate : DEFAULT_ROW_ESTIMATE_PX;
  const heights = new Float64Array(n).fill(NaN);
  const prefix = new Float64Array(n + 1);
  let validUpTo = 0; // prefix[0..validUpTo] is current

  if (typeof opts.initial === "function") {
    for (let i = 0; i < n; i += 1) {
      const h = opts.initial(i);
      if (isUsableHeight(h)) heights[i] = h;
    }
  }

  const heightOf = (i) => (Number.isNaN(heights[i]) ? estimate : heights[i]);

  function offsetOf(i) {
    const k = Math.max(0, Math.min(n, Math.floor(i)));
    for (let j = validUpTo; j < k; j += 1) prefix[j + 1] = prefix[j] + heightOf(j);
    if (k > validUpTo) validUpTo = k;
    return prefix[k];
  }

  /** Largest index whose top is <= y (clamped to 0..n-1). */
  function indexAt(y) {
    if (n === 0) return 0;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offsetOf(mid) <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  return {
    count: n,
    get estimate() {
      return estimate;
    },
    heightOf,
    isMeasured: (i) => !Number.isNaN(heights[i]),
    offsetOf,
    total: () => offsetOf(n),
    indexAt,

    /** @returns {boolean} true when the stored height changed */
    set(i, h) {
      if (!(i >= 0 && i < n) || !isUsableHeight(h)) return false;
      const prev = heights[i];
      if (!Number.isNaN(prev) && Math.abs(prev - h) <= CHANGE_EPSILON_PX) return false;
      if (Number.isNaN(prev) && Math.abs(estimate - h) <= CHANGE_EPSILON_PX) {
        heights[i] = h; // measured, but equal to the estimate: offsets are unchanged
        return false;
      }
      heights[i] = h;
      if (i < validUpTo) validUpTo = i;
      return true;
    },

    /** Re-bases the estimate used for rows that were never measured. */
    setEstimate(next) {
      if (!isUsableHeight(next) || Math.abs(next - estimate) <= CHANGE_EPSILON_PX) return;
      estimate = next;
      validUpTo = 0;
    },

    /** Forget measurements outside [start, end) and re-base the estimate (width changed). */
    forgetOutside(start, end, nextEstimate) {
      if (isUsableHeight(nextEstimate)) estimate = nextEstimate;
      for (let i = 0; i < n; i += 1) if (i < start || i >= end) heights[i] = NaN;
      validUpTo = 0;
    },

    /**
     * Rows intersecting [topPx, bottomPx) (list-relative), as a half-open index range.
     * Empty when the band misses the list entirely.
     */
    rangeIn(topPx, bottomPx) {
      if (n === 0 || bottomPx <= 0 || topPx >= offsetOf(n)) return { start: 0, end: 0 };
      const start = indexAt(Math.max(0, topPx));
      const end = Math.min(n, indexAt(Math.max(0, bottomPx - 0.01)) + 1);
      return { start, end: Math.max(start, end) };
    },
  };
}

/**
 * Remembers measured row heights across full re-renders (every refresh tick rebuilds the list), so the
 * new spacer is already the right size. Entries are per list and dropped when the list width changes.
 */
export function createHeightStore({ maxLists = 64, maxRowsPerList = 20000 } = {}) {
  /** @type {Map<string, { width: number | null, signature: string, rows: Map<string, number>, sum: number }>} */
  const lists = new Map();

  function rec(listKey) {
    let r = lists.get(listKey);
    if (r) {
      lists.delete(listKey); // refresh LRU order
    } else {
      r = { width: null, signature: "", rows: new Map(), sum: 0 };
      if (lists.size >= maxLists) lists.delete(lists.keys().next().value);
    }
    lists.set(listKey, r);
    return r;
  }

  return {
    read: (listKey, rowKey) => lists.get(listKey)?.rows.get(rowKey),

    write(listKey, rowKey, h) {
      if (!isUsableHeight(h)) return;
      const r = rec(listKey);
      const prev = r.rows.get(rowKey);
      if (prev === undefined && r.rows.size >= maxRowsPerList) return;
      r.sum += h - (prev ?? 0);
      r.rows.set(rowKey, h);
    },

    /** Drops the list's heights when its width or layout signature changed. @returns {boolean} true if dropped */
    validate(listKey, width, signature) {
      const r = rec(listKey);
      const widthChanged = r.width != null && Math.abs(r.width - width) > 1;
      const sigChanged = r.signature !== "" && r.signature !== signature;
      r.width = width;
      r.signature = signature;
      if (widthChanged || sigChanged) {
        r.rows.clear();
        r.sum = 0;
        return true;
      }
      return false;
    },

    mean(listKey) {
      const r = lists.get(listKey);
      return r && r.rows.size ? r.sum / r.rows.size : null;
    },

    meanAll() {
      let sum = 0;
      let count = 0;
      for (const r of lists.values()) {
        sum += r.sum;
        count += r.rows.size;
      }
      return count ? sum / count : null;
    },

    clear: () => lists.clear(),
  };
}
