/**
 * Lazy latency sparkline painting (P1).
 *
 * Aggregate rows mount a lightweight host; when it enters the viewport
 * we build the real SVG via renderLatencySparkline.
 */

import { renderLatencySparkline } from "../components/LatencySparkline.js";
import { isLatencyExpanded } from "../state/latencyExpandState.js";
import { getAppConfig } from "../config/appConfig.js";

/**
 * @param {object|Map|null} latencyRows
 * @param {string|number|null} entityId
 * @returns {Array}
 */
function rowsForEntity(latencyRows, entityId) {
  if (entityId == null || !latencyRows) return [];
  const id = String(entityId);
  if (latencyRows instanceof Map) {
    const v = latencyRows.get(entityId) ?? latencyRows.get(id);
    return Array.isArray(v) ? v : [];
  }
  if (typeof latencyRows === "object") {
    const v = latencyRows[id];
    return Array.isArray(v) ? v : [];
  }
  return [];
}

/**
 * Observe [data-latency-lazy] hosts under root and replace with full sparkline.
 * Safe to call after every paint; previous observer is disconnected via WeakMap.
 *
 * @param {Element} root
 * @param {object|Map} latencyRows
 */
const observers = new WeakMap();

export function bindLazySparklines(root, latencyRows = {}) {
  if (!root || typeof IntersectionObserver === "undefined") {
    // Fallback: paint everything immediately
    paintAll(root, latencyRows);
    return;
  }

  const prev = observers.get(root);
  if (prev) {
    try {
      prev.disconnect();
    } catch (_) { /* ignore */ }
  }

  const cfg = getAppConfig();
  if (cfg.show_latency_sparkline === false) return;

  const hosts = root.querySelectorAll("[data-latency-lazy='1']");
  if (!hosts.length) return;

  const margin = 120;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  // Paint in-viewport hosts synchronously so timed refresh does not flash
  // placeholder height for a frame before IntersectionObserver fires.
  const deferred = [];
  // Read every position first, then paint: painting replaces nodes, and a read after a write forces a
  // full layout per host (hundreds of ms for a long list).
  const inViewHosts = [];
  hosts.forEach((h) => {
    const r = h.getBoundingClientRect();
    const inView =
      r.bottom >= -margin && r.top <= vh + margin;
    if (inView) inViewHosts.push(h);
    else deferred.push(h);
  });
  inViewHosts.forEach((h) => paintHost(h, latencyRows, cfg));

  if (!deferred.length) {
    observers.delete(root);
    return;
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const host = entry.target;
        io.unobserve(host);
        paintHost(host, latencyRows, cfg);
      }
    },
    {
      root: null,
      rootMargin: `${margin}px 0px`,
      threshold: 0.01,
    },
  );

  deferred.forEach((h) => io.observe(h));
  observers.set(root, io);
}

function paintAll(root, latencyRows) {
  if (!root) return;
  const cfg = getAppConfig();
  root.querySelectorAll("[data-latency-lazy='1']").forEach((host) => {
    paintHost(host, latencyRows, cfg);
  });
}

function paintHost(host, latencyRows, cfg) {
  if (!host || host.dataset.latencyLazy !== "1") return;

  const entityId = host.getAttribute("data-latency-entity");
  const entityKey = host.getAttribute("data-latency-key") || entityId || "";
  const rows = rowsForEntity(latencyRows, entityId);

  // Always resolve from latencyExpandState (honors Charts → Expand/Collapse All).
  // Do NOT trust data-latency-expanded stamped at row-render time — it goes stale
  // after a bulk toggle while the host is still a placeholder.
  const defaultExpanded = cfg.latency_sparkline_default_expanded === true;
  const expanded = isLatencyExpanded(entityKey, defaultExpanded);
  const hoursRaw = Number(host.dataset.latencyTimespanHours);
  const html = renderLatencySparkline([], {
    height: Number(host.dataset.latencyHeight) || 28,
    expanded,
    entityKey,
    timeSpan: host.dataset.latencyTimespan || "",
    showLabel: cfg.latency_sparkline_show_label === true,
    title: host.dataset.latencyTitle || "",
    latencyRows: rows,
    lazy: false,
    timespanHours: Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : undefined,
    windowEndMs: Date.now(),
  });

  const wrap = document.createElement("div");
  wrap.innerHTML = html.trim();
  const next = wrap.firstElementChild;
  if (next) {
    host.replaceWith(next);
  } else {
    delete host.dataset.latencyLazy;
  }
}
