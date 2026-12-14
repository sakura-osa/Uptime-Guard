/**
 * Stale-while-revalidate snapshot cache.
 *
 * Stores the last successfully rendered grouped payload so the app can
 * paint something meaningful on the very next load, before the first
 * network round trip completes. Uses sessionStorage (not localStorage)
 * so data never survives across days-old tabs — it's a perceived-speed
 * aid, not an offline cache.
 */

const CACHE_KEY = "uptime-guard:last-snapshot";

/** Snapshots older than this are treated as too stale to paint. */
const MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

/**
 * @returns {{ grouped: Array, svrConfig: object|null, latencyRows?: object|null } | null}
 */
export function readCachedSnapshot() {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.grouped?.length) return null;
    if (Date.now() - (parsed.savedAt || 0) > MAX_AGE_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Latest requested snapshot; written once the main thread is idle so the
 * JSON.stringify of a large payload never sits on the render path.
 * Later calls before the write runs simply replace it (latest wins).
 * @type {{ grouped: Array, svrConfig: object|null, latencyRows: object|null } | null}
 */
let pending = null;
let scheduled = false;

function scheduleIdle(fn) {
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(fn, { timeout: 2000 });
  } else {
    setTimeout(fn, 0);
  }
}

function persist(snapshot) {
  const base = { grouped: snapshot.grouped, svrConfig: snapshot.svrConfig, savedAt: Date.now() };
  try {
    sessionStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ ...base, latencyRows: snapshot.latencyRows })
    );
    return;
  } catch {
    /* most likely quota: latency series are the bulk of the payload */
  }
  try {
    // Degrade to the status-only snapshot rather than caching nothing.
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(base));
  } catch {
    /* storage full/unavailable - caching is an optimization, not a requirement */
  }
}

/**
 * @param {Array} grouped
 * @param {object} [svrConfig]
 * @param {object} [latencyRows] dedicated latency series, keyed by entity id
 */
export function writeCachedSnapshot(grouped, svrConfig, latencyRows) {
  if (typeof sessionStorage === "undefined") return;
  pending = {
    grouped,
    svrConfig: svrConfig || null,
    latencyRows: latencyRows && typeof latencyRows === "object" ? latencyRows : null,
  };
  if (scheduled) return;
  scheduled = true;
  scheduleIdle(() => {
    scheduled = false;
    const snapshot = pending;
    pending = null;
    if (snapshot) persist(snapshot);
  });
}
