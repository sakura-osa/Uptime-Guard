/**
 * Remember which latency sparkline drawers the user opened/closed.
 * Survives soft re-renders (auto-refresh). In-memory only for the session.
 */

/** @type {Map<string, boolean>} */
const overrides = new Map();

/** @type {boolean|null} null = per-key / default; true|false = bulk toggle */
let globalOpen = null;

/**
 * @param {string|number} key
 * @param {boolean} [defaultExpanded=false]
 * @returns {boolean}
 */
export function isLatencyExpanded(key, defaultExpanded = false) {
  if (key == null || key === "") {
    return globalOpen != null ? globalOpen : !!defaultExpanded;
  }
  const k = String(key);
  if (overrides.has(k)) return overrides.get(k);
  if (globalOpen != null) return globalOpen;
  return !!defaultExpanded;
}

/**
 * @param {string|number} key
 * @param {boolean} open
 */
export function setLatencyExpanded(key, open) {
  if (key == null || key === "") return;
  overrides.set(String(key), !!open);
}

/**
 * Bulk expand/collapse every latency chart.
 * @param {boolean} open
 */
export function setAllLatencyExpanded(open) {
  globalOpen = !!open;
  overrides.clear();
}

/**
 * @returns {boolean|null}
 */
export function getGlobalLatencyExpanded() {
  return globalOpen;
}

/**
 * Apply open state to all latency <details> currently in the DOM.
 * @param {boolean} open
 * @param {ParentNode} [root]
 */
export function applyLatencyOpenToDom(open, root) {
  const scope =
    root && root.querySelectorAll
      ? root
      : typeof document !== "undefined"
        ? document
        : null;
  if (!scope) return;

  // Already-mounted charts
  scope.querySelectorAll("details.latency-sparkline").forEach((el) => {
    el.open = !!open;
  });

  // Lazy hosts not yet painted — stamp state + reserve height so scroll-in
  // paint matches Expand/Collapse All (same footprint as placeholder helper).
  scope.querySelectorAll("[data-latency-lazy='1']").forEach((host) => {
    host.dataset.latencyExpanded = open ? "1" : "0";
    const chartH = Number(host.dataset.latencyHeight) || 28;
    const minH = open ? chartH + 24 : 16;
    host.style.minHeight = `${minH}px`;
    host.style.height = `${minH}px`;
  });
}

/**
 * Delegate toggle events so open state is recorded before the next re-render.
 * @param {ParentNode|null|undefined} root
 * @returns {() => void} unbind
 */
export function bindLatencyExpandPersistence(root) {
  if (!root || typeof root.addEventListener !== "function") {
    return () => {};
  }

  const onToggle = (e) => {
    const t = e.target;
    if (!t || t.tagName !== "DETAILS") return;
    if (!t.classList || !t.classList.contains("latency-sparkline")) return;
    const key = t.getAttribute("data-latency-key");
    if (!key) return;
    setLatencyExpanded(key, !!t.open);
  };

  root.addEventListener("toggle", onToggle, true);
  return () => root.removeEventListener("toggle", onToggle, true);
}
