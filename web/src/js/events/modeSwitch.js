/**
 * View mode + layout toggles on the dashboard list toolbar
 * (#dash-expand-bar in index.html).
 *
 * Collapsible panel (#dash-view-controls):
 * - Default collapsed: header shows "View" + summary (layout · mode)
 * - Expand reveals Segmented Controls (join buttons)
 * - Switching options does NOT auto-collapse the panel
 *
 * - Target mode: relaxed / compact / aggregate  (#menu-view-mode)
 * - Layout: grouped / flat                     (#menu-view-layout)
 * - Groups / Charts: action-only segmented controls (no persistent state)
 *
 * Existing behaviours kept:
 * - Flat layout hides #menu-groups
 * - Charts menu only when Aggregate + show_latency_sparkline
 * - enable_multi_mode / enable_*_mode / default_view_mode from settings
 */

import {
  getAppConfig,
  getEnabledViewModes,
  resolveDefaultViewMode,
} from "../config/appConfig.js";
import { GROUPING_MODES } from "../config/constants.js";
import { t } from "../i18n.js";
import { mountIcons } from "../utils/toolbarIcons.js";
import { syncPinButton as setPinButtonState } from "../utils/pinButton.js";
import {
  iconRelaxed,
  iconCompact,
  iconAggregated,
  iconGrouped,
  iconFlat,
} from "../utils/icons.js";

const MODE_ICONS = Object.freeze({
  relaxed: () => iconRelaxed(16),
  compact: () => iconCompact(16),
  aggregate: () => iconAggregated(16),
});

const LAYOUT_ICONS = Object.freeze({
  grouped: () => iconGrouped(16),
  flat: () => iconFlat(16),
});

function setToolbarIcon(el, html) {
  if (!el) return;
  el.innerHTML = html;
  el.dataset.ugIconReady = "1";
}

const MODE_LABELS = Object.freeze({
  relaxed: "Relaxed",
  compact: "Compact",
  aggregate: "Aggregate",
});

const LAYOUT_LABELS = Object.freeze({
  grouped: "Grouped",
  flat: "Flat",
});

const MODE_BUTTON_IDS = Object.freeze({
  relaxed: "btn-relaxed",
  compact: "btn-compact",
  aggregate: "btn-aggregate",
});

const LAYOUT_BUTTON_IDS = Object.freeze({
  grouped: "btn-grouping-grouped",
  flat: "btn-grouping-flat",
});

function syncChartsMenuVisibility(mode) {
  const wrap =
    typeof document !== "undefined"
      ? document.getElementById("menu-charts-wrap")
      : null;
  if (!wrap) return;
  const sparklineEnabled = getAppConfig().show_latency_sparkline !== false;
  wrap.classList.toggle("hidden", !(sparklineEnabled && mode === "aggregate"));
}

function syncGroupsMenuVisibility(groupingMode) {
  const wrap =
    typeof document !== "undefined"
      ? document.getElementById("menu-groups")
      : null;
  if (!wrap) return;
  wrap.classList.toggle(
    "hidden",
    groupingMode === GROUPING_MODES[1] /* "flat" */,
  );
}

/**
 * Update the collapsed-header summary: "Layout · Mode"
 * e.g. "Grouped · Aggregate"
 */
function updateViewSummary(store) {
  const el =
    typeof document !== "undefined"
      ? document.getElementById("dash-view-summary")
      : null;
  if (!el) return;
  const layoutKey = LAYOUT_LABELS[store.getGroupingMode()] || store.getGroupingMode();
  const modeKey = MODE_LABELS[store.getMode()] || store.getMode();
  const layoutLabel = t(layoutKey);
  const modeLabel = t(modeKey);
  el.textContent = `${layoutLabel} · ${modeLabel}`;
  el.setAttribute("data-i18n-summary-layout", layoutKey);
  el.setAttribute("data-i18n-summary-mode", modeKey);
}

/* -------------------------------------------------------------------------- */
/* Collapsible panel open / close                                             */
/* -------------------------------------------------------------------------- */

function isPanelOpen() {
  const panel =
    typeof document !== "undefined"
      ? document.getElementById("dash-view-panel")
      : null;
  return panel?.dataset.open === "1";
}

function setPanelOpen(open) {
  const panel =
    typeof document !== "undefined"
      ? document.getElementById("dash-view-panel")
      : null;
  const toggle =
    typeof document !== "undefined"
      ? document.getElementById("dash-view-toggle")
      : null;
  if (!panel || !toggle) return;

  panel.dataset.open = open ? "1" : "0";
  if (open) {
    panel.classList.remove("grid-rows-[0fr]");
    panel.classList.add("grid-rows-[1fr]");
  } else {
    panel.classList.remove("grid-rows-[1fr]");
    panel.classList.add("grid-rows-[0fr]");
  }
  toggle.setAttribute("aria-expanded", open ? "true" : "false");

  const chevron = toggle.querySelector(".dash-view-chevron");
  if (chevron) {
    chevron.style.transform = open ? "rotate(180deg)" : "rotate(0deg)";
  }
}

function syncPinButton(store) {
  const btn =
    typeof document !== "undefined"
      ? document.getElementById("dash-view-pin")
      : null;
  if (!btn || !store?.getViewPanelPinned) return;
  setPinButtonState(btn, !!store.getViewPanelPinned(false));
}

function isViewPanelPinned(store) {
  return !!(store && store.getViewPanelPinned && store.getViewPanelPinned(false));
}

let dashViewPanelBound = false;

/**
 * Collapsible View segment panel + pin.
 * - Unpinned: toggle via title; outside click / Escape closes.
 * - Pinned: stays open (persisted); outside click ignored; title still toggles open only if closed.
 */
function bindDashViewPanel(store) {
  if (typeof document === "undefined" || dashViewPanelBound) return;
  dashViewPanelBound = true;

  const toggle = document.getElementById("dash-view-toggle");
  const pinBtn = document.getElementById("dash-view-pin");
  const panel = document.getElementById("dash-view-panel");
  const controls = document.getElementById("dash-view-controls");

  /** @type {ReturnType<typeof setTimeout>|null} */
  let hoverCloseTimer = null;
  const HOVER_CLOSE_MS = 200;

  /**
   * After clicking mode/layout (or any chrome control), Groups/Charts rows may
   * show/hide and the panel height changes under a stationary cursor. Without a
   * grace period that looks like "pointer left" and auto-hides the panel.
   */
  let suppressHoverCloseUntil = 0;
  const INTERACT_GRACE_MS = 750;
  /** Pixel movement required after a chrome interaction before leave-close runs. */
  const MOVE_AWAY_PX = 12;
  let anchorX = 0;
  let anchorY = 0;

  let lastClientX = 0;
  let lastClientY = 0;

  function supportsHoverAutoClose() {
    try {
      return (
        typeof window !== "undefined" &&
        window.matchMedia &&
        window.matchMedia("(hover: hover) and (pointer: fine)").matches
      );
    } catch (_) {
      return false;
    }
  }

  function isOverViewChrome(node) {
    if (!(node instanceof Node)) return false;
    const panelEl = document.getElementById("dash-view-panel");
    const toggleEl = document.getElementById("dash-view-toggle");
    const controlsEl = document.getElementById("dash-view-controls");
    const pinEl = document.getElementById("dash-view-pin");
    if (panelEl?.contains(node)) return true;
    if (toggleEl?.contains(node)) return true;
    if (controlsEl?.contains(node)) return true;
    if (pinEl?.contains(node)) return true;
    return false;
  }

  function isPointerOverViewChrome() {
    try {
      const el = document.elementFromPoint(lastClientX, lastClientY);
      if (el && isOverViewChrome(el)) return true;
    } catch (_) { /* ignore */ }
    return false;
  }

  function cancelHoverClose() {
    if (hoverCloseTimer != null) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
  }

  function markChromeInteraction(clientX, clientY) {
    cancelHoverClose();
    suppressHoverCloseUntil = Date.now() + INTERACT_GRACE_MS;
    if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
      anchorX = clientX;
      anchorY = clientY;
      lastClientX = clientX;
      lastClientY = clientY;
    }
  }

  function scheduleHoverClose() {
    if (isViewPanelPinned(store)) return;
    if (!isPanelOpen()) return;
    if (!supportsHoverAutoClose()) return;
    if (Date.now() < suppressHoverCloseUntil) return;
    cancelHoverClose();
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = null;
      if (isViewPanelPinned(store)) return;
      if (!isPanelOpen()) return;
      if (Date.now() < suppressHoverCloseUntil) return;
      // Focus must not keep the panel open (segment buttons retain focus after click).
      if (isPointerOverViewChrome()) return;
      setPanelOpen(false);
    }, HOVER_CLOSE_MS);
  }

  // Restore pinned open state
  if (isViewPanelPinned(store)) {
    setPanelOpen(true);
  }
  syncPinButton(store);

  if (toggle) {
    toggle.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      markChromeInteraction(e.clientX, e.clientY);
      // Pin only blocks auto-hide (hover / outside click). Title always
      // toggles open/closed and never changes pin state.
      setPanelOpen(!isPanelOpen());
    });
  }

  if (pinBtn) {
    pinBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      markChromeInteraction(e.clientX, e.clientY);
      if (!store?.setViewPanelPinned) return;
      const next = !isViewPanelPinned(store);
      store.setViewPanelPinned(next);
      syncPinButton(store);
      if (next) {
        setPanelOpen(true);
      }
    });
  }

  // Any pointerdown inside chrome (mode / layout / expand segments): grace period
  // so layout shifts from showing/hiding Groups·Charts rows do not auto-dismiss.
  document.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;

      if (isOverViewChrome(target)) {
        markChromeInteraction(event.clientX, event.clientY);
        return;
      }

      if (!isPanelOpen()) return;
      if (isViewPanelPinned(store)) return;

      // Outside chrome: close (desktop + touch)
      cancelHoverClose();
      setPanelOpen(false);
    },
    true,
  );

  document.addEventListener(
    "pointermove",
    (event) => {
      lastClientX = event.clientX;
      lastClientY = event.clientY;
      if (!supportsHoverAutoClose()) return;
      if (isViewPanelPinned(store)) return;
      if (!isPanelOpen()) return;

      if (isOverViewChrome(event.target) || isPointerOverViewChrome()) {
        cancelHoverClose();
        return;
      }

      // Still inside grace after a control click: only close once the pointer
      // has clearly moved away from the click anchor (user intent to leave).
      if (Date.now() < suppressHoverCloseUntil) {
        const dx = event.clientX - anchorX;
        const dy = event.clientY - anchorY;
        if (dx * dx + dy * dy < MOVE_AWAY_PX * MOVE_AWAY_PX) {
          cancelHoverClose();
          return;
        }
      }

      scheduleHoverClose();
    },
    { passive: true },
  );

  const hoverTargets = [toggle, panel, controls, pinBtn].filter(Boolean);
  for (const el of hoverTargets) {
    el.addEventListener("pointerenter", () => {
      cancelHoverClose();
    });
    el.addEventListener("pointerleave", (event) => {
      lastClientX = event.clientX;
      lastClientY = event.clientY;
      const related = event.relatedTarget;
      if (related instanceof Node && isOverViewChrome(related)) {
        cancelHoverClose();
        return;
      }
      scheduleHoverClose();
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!isPanelOpen()) return;
    if (isViewPanelPinned(store)) return;
    cancelHoverClose();
    setPanelOpen(false);
    event.preventDefault();
  });
}


function applyModeMenuVisibility() {
  const cfg = getAppConfig();
  const enabled = getEnabledViewModes(cfg);
  const multi = cfg.enable_multi_mode !== false && enabled.length > 1;

  for (const [mode, btnId] of Object.entries(MODE_BUTTON_IDS)) {
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    const show = multi && enabled.includes(mode);
    btn.classList.toggle("hidden", !show);
  }

  const modeMenu = document.getElementById("menu-view-mode");
  if (modeMenu) {
    modeMenu.classList.toggle("hidden", !multi);
  }

  return { cfg, enabled, multi };
}

function updateModeUi(store) {
  const current = store.getMode();
  for (const [mode, btnId] of Object.entries(MODE_BUTTON_IDS)) {
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    const active = mode === current;
    btn.classList.toggle("btn-active", active);
    btn.classList.toggle("btn-primary", active);
    btn.classList.toggle("btn-ghost", !active);
    btn.classList.toggle("font-semibold", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  syncChartsMenuVisibility(current);
  updateViewSummary(store);
}

function updateLayoutUi(store) {
  const current = store.getGroupingMode();
  syncGroupsMenuVisibility(current);

  for (const [mode, btnId] of Object.entries(LAYOUT_BUTTON_IDS)) {
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    const active = mode === current;
    btn.classList.toggle("btn-active", active);
    btn.classList.toggle("btn-primary", active);
    btn.classList.toggle("btn-ghost", !active);
    btn.classList.toggle("font-semibold", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  updateViewSummary(store);
}

/**
 * @param {object} opts
 * @param {ReturnType<import('../state/store.js').createStore>} opts.store
 * @param {(opts?: object) => Promise<void>} opts.reload
 */
export function bindModeSwitch({ store, reload }) {
  if (typeof document === "undefined") return () => {};

  bindDashViewPanel(store);
  mountIcons(typeof document !== "undefined" ? document.getElementById("dash-expand-bar") : null);

  const { cfg, enabled } = applyModeMenuVisibility();

  if (!enabled.includes(store.getMode())) {
    store.setMode(resolveDefaultViewMode(cfg));
  }

  updateModeUi(store);
  updateLayoutUi(store);

  const onLanguageChange = () => {
    applyModeMenuVisibility();
    updateModeUi(store);
    updateLayoutUi(store);
  };
  window.addEventListener("ug:languagechange", onLanguageChange);

  const onClick = async (event) => {
    const btn = event.target.closest?.(
      "#btn-relaxed, #btn-compact, #btn-aggregate",
    );
    if (!btn) return;

    const mode = modeFromButtonId(btn.id);
    if (!mode) return;

    const enabledNow = getEnabledViewModes(getAppConfig());
    if (!enabledNow.includes(mode)) return;

    event.preventDefault();
    event.stopPropagation();

    store.setMode(mode);
    updateModeUi(store);
    // Do NOT collapse the panel — user may continue adjusting layout / groups

    await reload({
      showLoading: false,
      light: true,
      forceRender: true,
    });
  };

  document.addEventListener("click", onClick);

  return function unbind() {
    document.removeEventListener("click", onClick);
    window.removeEventListener("ug:languagechange", onLanguageChange);
  };
}

function modeFromButtonId(id) {
  for (const [mode, btnId] of Object.entries(MODE_BUTTON_IDS)) {
    if (btnId === id) return mode;
  }
  return null;
}

function layoutFromButtonId(id) {
  for (const [mode, btnId] of Object.entries(LAYOUT_BUTTON_IDS)) {
    if (btnId === id) return mode;
  }
  return null;
}

/**
 * Grouped / Flat layout toggle.
 *
 * @param {object} opts
 * @param {ReturnType<import('../state/store.js').createStore>} opts.store
 * @param {(opts?: object) => Promise<void>} opts.reload
 */
export function bindGroupingModeSwitch({ store, reload }) {
  if (typeof document === "undefined") return () => {};

  updateLayoutUi(store);

  const onLanguageChange = () => {
    updateLayoutUi(store);
  };
  window.addEventListener("ug:languagechange", onLanguageChange);

  const onClick = async (event) => {
    const btn = event.target.closest?.(
      "#btn-grouping-grouped, #btn-grouping-flat",
    );
    if (!btn) return;

    const mode = layoutFromButtonId(btn.id);
    if (!mode) return;

    event.preventDefault();
    event.stopPropagation();

    store.setGroupingMode(mode);
    updateLayoutUi(store);
    // Do NOT collapse the panel

    await reload({
      showLoading: false,
      light: true,
      forceRender: true,
    });
  };

  document.addEventListener("click", onClick);

  return function unbind() {
    document.removeEventListener("click", onClick);
    window.removeEventListener("ug:languagechange", onLanguageChange);
  };
}
