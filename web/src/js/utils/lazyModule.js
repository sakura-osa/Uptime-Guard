/**
 * Memoized dynamic import for code that is not needed for the first paint
 * (modals, charts, editors).
 *
 *   const reports = lazyModule(() => import("../reports/reportsModalShell.js"), { onError });
 *   reports.prefetch();                // warm the cache once the page is idle
 *   const { createReportsModal } = await reports.load();   // on first use
 *
 * - The import runs at most once; every caller shares the same promise.
 * - A failed import is forgotten here, so the next `load()` calls the loader again instead of
 *   replaying a cached rejection. Note that browsers may keep a failed module fetch cached for the
 *   lifetime of the document (Chromium does), in which case that retry fails again until the page is
 *   reloaded - which is why callers' `onError` tells the user to reload. That is also the recovery
 *   when a new release has replaced the hashed chunk this tab still references.
 * - `prefetch()` is silent: it never reports errors and never throws.
 */

/** Delay before a prefetch starts, so it never competes with the boot-time API requests. */
const PREFETCH_DELAY_MS = 3000;

function runWhenIdle(fn) {
  setTimeout(() => {
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(fn, { timeout: 5000 });
    } else {
      fn();
    }
  }, PREFETCH_DELAY_MS);
}

/**
 * @template T
 * @param {() => Promise<T>} loader - must contain a literal `import("...")` so bundlers can split it
 * @param {{ onError?: (error: unknown) => void }} [opts]
 *   onError - called once per failed `load()` (not for prefetch), e.g. to show a toast
 * @returns {{ load: () => Promise<T>, prefetch: () => void }}
 */
export function lazyModule(loader, { onError } = {}) {
  /** @type {Promise<T> | null} */
  let pending = null;

  function start() {
    if (!pending) {
      const attempt = Promise.resolve().then(loader);
      pending = attempt;
      attempt.catch(() => {
        if (pending === attempt) pending = null; // forget the failure: the next call retries
      });
    }
    return pending;
  }

  return {
    load() {
      return start().catch((error) => {
        onError?.(error);
        throw error;
      });
    },
    prefetch() {
      runWhenIdle(() => {
        start().catch(() => {});
      });
    },
  };
}
