/**
 * Requests started by the inline script in index.html while the JS bundle is still downloading.
 *
 * index.html stores them in `window.__ugEarly = { t, p: { <key>: Promise<Response> }, ready }`. A request is
 * consumed once (the first real caller gets it) and only while it is fresh, so periodic refreshes never
 * see an old response. Anything unusual (rejected, non-2xx, expired, missing) returns null and the caller
 * simply issues its normal request.
 */

/** An early response older than this is not used. */
export const EARLY_MAX_AGE_MS = 30_000;

/**
 * @param {string} key  absolute URL for API calls, or "manifest" / "locale:<lng>" for i18n files
 * @param {{ now?: () => number, store?: any }} [deps]
 * @returns {Promise<Response | null>}
 */
export async function takeEarlyResponse(key, { now = Date.now, store } = {}) {
  const early = store ?? (typeof window !== "undefined" ? window.__ugEarly : undefined);
  let pending = early?.p?.[key];
  if (!pending && (key === "manifest" || key.startsWith("locale:")) && early?.ready) {
    // Some entries (locale files) are only started once the manifest arrived; wait for that setup.
    try { await early.ready; } catch { /* ignore */ }
    pending = early.p[key];
  }
  if (!pending) return null;
  delete early.p[key]; // one-shot
  if (now() - (Number(early.t) || 0) > EARLY_MAX_AGE_MS) return null;
  try {
    const resp = await pending;
    return resp && resp.ok ? resp : null;
  } catch {
    return null;
  }
}
