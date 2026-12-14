/**
 * Auto-refresh timer + page-visibility + resize wiring.
 *
 * The poll period is derived from the server's scheduler.interval
 * (store.getGlobalInterval()). Call startAutoRefresh() again whenever
 * that value changes so the running timer picks up the new period —
 * otherwise the first period is locked in for the life of the tab.
 *
 * @param {object} deps
 * @param {object} deps.store
 * @param {(opts?: object) => Promise<void>} deps.load
 * @param {() => void} deps.refreshStatusBars
 */
export function createRefreshLifecycle({ store, load, refreshStatusBars }) {
  /** Last period (seconds) the timer was armed with; null if not running. */
  let armedPeriodSec = null;

  function computeRefreshIntervalSec() {
    const intervalSec = store.getGlobalInterval();
    // Match prior behavior: poll at half the check interval when checks are
    // slow (≥120s), otherwise poll once per check interval (min fallback 60).
    // return intervalSec >= 120 ? intervalSec / 2 : intervalSec || 60;

    // R = I: poll once per check interval (fallback 60 when unset/invalid).
    return intervalSec > 0 ? intervalSec : 60;

  }


  /**
   * (Re)start the dashboard poll timer from the current global interval.
   * Safe to call repeatedly; no-ops when the derived period is unchanged
   * and a timer is already armed (avoids resetting the countdown on every
   * data tick).
   */
  function startAutoRefresh() {
    const refreshInterval = computeRefreshIntervalSec();

    if (
      armedPeriodSec === refreshInterval &&
      store.getRefreshTimer?.()
    ) {
      return;
    }

    store.clearRefreshTimer();
    armedPeriodSec = null;
    if (typeof setInterval === "undefined") return;

    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      load({ showLoading: false, reuseStructure: true });
    }, refreshInterval * 1000);

    store.setRefreshTimer(timer);
    armedPeriodSec = refreshInterval;
  }

  function stopAutoRefresh() {
    store.clearRefreshTimer();
    armedPeriodSec = null;
  }

  /** Pause the timer in background, reload + restart on foreground. */
  function bindVisibility() {
    if (typeof document === "undefined") return () => { };

    function onVisibility() {
      if (document.hidden) {
        stopAutoRefresh();
      } else {
        load({ showLoading: false });
        startAutoRefresh();
      }
    }

    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }

  /** Debounced resize -> refresh status bars only (no repaint/refetch). */
  function bindResize() {
    if (typeof window === "undefined") return () => { };

    let resizeTimer = null;
    function onResize() {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        requestAnimationFrame(() => refreshStatusBars());
      }, 120);
    }

    window.addEventListener("resize", onResize);
    return () => {
      clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
    };
  }

  return { startAutoRefresh, stopAutoRefresh, bindVisibility, bindResize };
}
