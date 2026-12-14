/**
 * reportsTimePicker.js
 *
 * Reusable range + granularity control for Reports. Keeps quick ranges,
 * absolute date inputs and aggregation selection together without coupling
 * the component to report data loading or URL state.
 */

import { t } from "../i18n.js";
import { escapeHTML } from "../utils/html.js";
import {
  CUSTOM_KEY,
  RANGE_PRESETS,
  fromLocalInputValue,
  toLocalInputValue,
  validateCustomRange,
} from "./reportsRange.js";

const rangePresetLabel = (preset) => (
  preset.unit === "h"
    ? t("{{count}} hour", { count: preset.n })
    : preset.unit === "d"
      ? t("{{count}} day", { count: preset.n })
      : t("{{count}} year", { count: preset.n })
);

const lastRangeLabel = (preset) => t("Last {{duration}}", {
  duration: rangePresetLabel(preset),
});

/**
 * Render the time picker and granularity control.
 *
 * @param {{rangeKey:string, activeWindow:object, customStart:string|null,
 *   customEnd:string|null, granularityLabel:(value:string)=>string}} state
 */
export function renderReportsTimePicker({
  rangeKey,
  activeWindow,
  customStart,
  customEnd,
  granularityLabel,
}) {
  const startValue = customStart && rangeKey === CUSTOM_KEY
    ? Date.parse(customStart)
    : activeWindow.startMs;
  const endValue = customEnd && rangeKey === CUSTOM_KEY
    ? Date.parse(customEnd)
    : activeWindow.endMs;
  const selectedPreset = RANGE_PRESETS.find((preset) => preset.key === rangeKey);
  const rangeLabel = selectedPreset ? lastRangeLabel(selectedPreset) : t("Custom");

  return `
    <div class="reports-time-controls flex w-full min-w-0 flex-col gap-2 md:w-auto md:flex-row md:flex-wrap md:items-center md:gap-2">
      <span class="shrink-0 text-caption text-muted">${t("Range")}</span>
      <div class="dropdown dropdown-start w-full min-w-0 md:dropdown-end md:w-auto md:max-w-full">
        <button type="button" tabindex="0" data-reports-time-toggle
          id="reports-time-range-toggle" class="select select-sm w-full min-w-0 justify-between md:w-52 md:max-w-full">
          <span class="truncate font-medium">${escapeHTML(rangeLabel)}</span>
          <!-- span class="shrink-0" aria-hidden="true">⌄</span -->
        </button>
        <div tabindex="0" data-reports-time-popover
          class="dropdown-content z-50 mt-2 max-w-[min(40rem,calc(100%-0px))] max-h-[min(72vh,38rem)] overflow-y-auto rounded-xl border border-base-content/15 bg-base-100 p-3 shadow-xl sm:p-4">
          <div class="grid grid-cols-1 gap-4 md:grid-cols-[1.1fr_0.9fr] md:gap-4">
            <section class="min-w-0">
              <h3 class="mb-2 text-title font-semibold">${t("Absolute time range")}</h3>
              <div class="grid grid-cols-1 gap-2.5">
                <label class="form-control min-w-0 gap-1">
                  <span class="text-caption text-muted">${t("Start")}</span>
                  <input type="datetime-local" data-reports-custom="start"
                    class="input input-bordered input-sm w-full min-w-0"
                    value="${escapeHTML(toLocalInputValue(startValue))}"
                    max="${escapeHTML(toLocalInputValue(Date.now()))}" />
                </label>
                <label class="form-control min-w-0 gap-1">
                  <span class="text-caption text-muted">${t("End")}</span>
                  <input type="datetime-local" data-reports-custom="end"
                    class="input input-bordered input-sm w-full min-w-0"
                    value="${escapeHTML(toLocalInputValue(endValue))}"
                    max="${escapeHTML(toLocalInputValue(Date.now()))}" />
                </label>
              </div>
              <p class="reports-view-custom-range mt-2 text-caption text-warning" role="alert" ${activeWindow.error ? "" : "hidden"}>${activeWindow.error
                ? escapeHTML(activeWindow.error.code === "retention"
                  ? t("Retention covers the last {{days}} days.", { days: activeWindow.error.days })
                  : t("Enter a valid range."))
                : ""}</p>
              <button type="button" data-reports-custom-apply
                class="btn btn-primary btn-sm mt-4 w-full">${t("Apply time range")}</button>
            </section>
            <section class="min-w-0 border-t border-base-content/10 pt-3 md:border-l md:border-t-0 md:pl-4 md:pt-0">
              <h3 class="mb-3 text-title font-semibold">${t("Quick ranges")}</h3>
              <div class="grid max-h-60 grid-cols-2 content-start gap-1 overflow-y-auto">
                ${RANGE_PRESETS.map((preset) => `
                  <button type="button" data-reports-range="${preset.key}"
                    class="btn btn-ghost btn-sm min-h-8 justify-start whitespace-nowrap px-2 ${preset.key === rangeKey ? "btn-active" : ""}"
                    ${preset.key === rangeKey ? 'aria-current="true"' : ""}>
                    ${escapeHTML(lastRangeLabel(preset))}
                  </button>
                `).join("")}
                <button type="button" data-reports-range="${CUSTOM_KEY}"
                  class="btn btn-ghost btn-sm col-span-2 min-h-8 justify-start ${rangeKey === CUSTOM_KEY ? "btn-active" : ""}"
                  ${rangeKey === CUSTOM_KEY ? 'aria-current="true"' : ""}>${t("Custom")}</button>
              </div>
            </section>
          </div>
          <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-base-content/10 pt-2.5 text-caption text-muted">
            <span>${t("Timezone")}: ${t("Asia/Shanghai")}</span>
            <span>UTC+08:00</span>
          </div>
        </div>
      </div>
      <label class="flex w-full min-w-0 items-center justify-between gap-2 md:w-auto md:justify-start">
        <span class="text-caption text-muted">${t("Granularity")}</span>
        <select data-reports-granularity-select class="select select-sm w-36 min-w-0 max-w-36 flex-none"
          aria-label="${escapeHTML(t("Granularity"))}">
          <option value="auto" ${activeWindow.mode === "auto" ? "selected" : ""}>${escapeHTML(`${t("Auto")} · ${granularityLabel(activeWindow.autoGranularity)}`)}</option>
          ${activeWindow.allowed.map((value) => `
            <option value="${value}" ${activeWindow.mode === value ? "selected" : ""}>${escapeHTML(granularityLabel(value))}</option>
          `).join("")}
        </select>
      </label>
    </div>
  `;
}

/**
 * Bind the component's delegated events. The root is the persistent Reports
 * mount, so this can be called after each innerHTML render without stacking
 * listeners.
 */
const boundRoots = new WeakMap();

export function bindReportsTimePicker(root, handlers) {
  const existing = boundRoots.get(root);
  if (existing) {
    existing.handlers = handlers;
    // The view just re-rendered, replacing the popover element: if the
    // picker was open, open the NEW element (a top-layer popover does not
    // survive its element being replaced).
    existing.sync?.();
    return;
  }

  // popoverOpen: the picker is open through the Popover API (page or dialog).
  const binding = { handlers, popoverOpen: false };

  // A dropdown inside overflow-hidden / overflow-y-auto ancestors (the
  // dashboard dialog's .modal-box, or the full-page #reports-drawer /
  // #reports-panel) is clipped. The Popover API promotes the same element
  // to the browser top layer without moving it in the DOM, preserving the
  // root's delegated range/custom-date handlers.
  const POPOVER_STYLE_PROPS = [
    "position", "left", "right", "top", "bottom", "margin", "width", "max-width", "max-height", "z-index",
  ];

  /** Host box the panel must stay inside (modal content or reports panel). */
  const hostBounds = () => {
    const dialog = root.closest("dialog");
    const modalBox = dialog?.open
      ? dialog.querySelector('[data-role="modal-box"]')
      : null;
    const pagePanel =
      root.closest("#reports-panel")
      || root.closest("#reports-panel-mount")
      || root.closest("main");
    const host = modalBox || pagePanel || root;
    const rect = host.getBoundingClientRect();
    // Prefer the content box (exclude border) so we stay inside the visible card.
    const style = host instanceof Element ? getComputedStyle(host) : null;
    const padL = style ? (parseFloat(style.paddingLeft) || 0) : 0;
    const padR = style ? (parseFloat(style.paddingRight) || 0) : 0;
    const padT = style ? (parseFloat(style.paddingTop) || 0) : 0;
    const padB = style ? (parseFloat(style.paddingBottom) || 0) : 0;
    return {
      left: rect.left + padL,
      top: rect.top + padT,
      right: rect.right - padR,
      bottom: rect.bottom - padB,
      width: Math.max(0, rect.width - padL - padR),
      height: Math.max(0, rect.height - padT - padB),
    };
  };

  const positionPopover = () => {
    if (!binding.popoverOpen) return;
    const toggle = root.querySelector("[data-reports-time-toggle]");
    const popover = root.querySelector("[data-reports-time-popover]");
    if (!toggle || !popover || !popover.matches(":popover-open")) return;

    const bounds = hostBounds();
    const triggerRect = toggle.getBoundingClientRect();
    // Keep a small gap from the host edges so borders/shadows stay inside.
    const margin = 8;
    const innerLeft = bounds.left + margin;
    const innerRight = bounds.right - margin;
    const innerWidth = Math.max(120, innerRight - innerLeft);

    const width = Math.max(180, Math.min(640, innerWidth));
    const maxHeight = Math.max(120, Math.min(
      window.innerHeight * 0.72,
      bounds.height - margin * 2,
    ));
    const below = Math.max(0, bounds.bottom - triggerRect.bottom - margin);
    const above = Math.max(0, triggerRect.top - bounds.top - margin);
    const placeBelow = below >= Math.min(280, maxHeight) || below >= above;
    const availableHeight = Math.max(120, Math.min(maxHeight, placeBelow ? below - 8 : above - 8));
    const top = placeBelow
      ? Math.min(triggerRect.bottom + 8, bounds.bottom - availableHeight - margin)
      : Math.max(bounds.top + margin, triggerRect.top - availableHeight - 8);

    // Prefer aligning to the trigger, but always keep [left, left+width] inside
    // the host content box (never clamp only to the viewport — that let the
    // panel sit wider than the modal/main panel).
    let left = triggerRect.left;
    if (left + width > innerRight) left = innerRight - width;
    if (left < innerLeft) left = innerLeft;

    popover.style.setProperty("position", "fixed", "important");
    popover.style.setProperty("left", `${Math.round(left)}px`, "important");
    popover.style.setProperty("right", "auto", "important");
    popover.style.setProperty("top", `${Math.round(top)}px`, "important");
    popover.style.setProperty("bottom", "auto", "important");
    popover.style.setProperty("margin", "0", "important");
    popover.style.setProperty("width", `${Math.round(width)}px`, "important");
    popover.style.setProperty("max-width", `${Math.round(innerWidth)}px`, "important");
    popover.style.setProperty("max-height", `${Math.round(availableHeight)}px`, "important");
    popover.style.setProperty("z-index", "100", "important");
    popover.style.setProperty("box-sizing", "border-box", "important");
  };

  /**
   * Open the panel in the browser top layer. Returns false when the Popover
   * API is unavailable, in which case the CSS-only dropdown keeps working.
   *
   * Soft-close (see closePopover) keeps the element in the top layer while
   * hidden, so we only call showPopover when it is not already open.
   */
  const openPopover = () => {
    const toggle = root.querySelector("[data-reports-time-toggle]");
    const popover = root.querySelector("[data-reports-time-popover]");
    if (!toggle || !popover || typeof popover.showPopover !== "function") return false;

    binding.popoverOpen = true;
    toggle.closest(".dropdown")?.classList.add("dropdown-open");
    toggle.setAttribute("aria-expanded", "true");

    // Invisible until positioned — avoids one frame at absolute top-right.
    popover.style.setProperty("opacity", "0", "important");
    popover.style.setProperty("pointer-events", "none", "important");
    if (!popover.matches(":popover-open")) {
      popover.setAttribute("popover", "manual");
      popover.showPopover();
    }
    positionPopover();
    // Explicit show styles (do not rely on removeProperty alone — jsdom and
    // some engines can leave a prior opacity:0 !important in place).
    popover.style.setProperty("opacity", "1", "important");
    popover.style.setProperty("pointer-events", "auto", "important");
    popover.style.setProperty("visibility", "visible", "important");
    popover.style.removeProperty("display");
    popover.removeAttribute("aria-hidden");
    requestAnimationFrame(positionPopover);
    return true;
  };

  /**
   * Soft-close: stay in the top layer with fixed coordinates, only hide
   * visually. Calling hidePopover() re-inserts the node into its in-tree
   * absolute position for at least one frame (daisyUI default = top-right of
   * the modal/viewport) — that was the persistent flash on second click.
   * Real hidePopover runs only when the host dialog closes (hardClose).
   */
  const closePopover = () => {
    binding.popoverOpen = false;
    const toggle = root.querySelector("[data-reports-time-toggle]");
    const dropdown = toggle?.closest(".dropdown");
    const popover = root.querySelector("[data-reports-time-popover]");
    dropdown?.classList.remove("dropdown-open");
    toggle?.setAttribute("aria-expanded", "false");
    if (popover) {
      popover.style.setProperty("opacity", "0", "important");
      popover.style.setProperty("pointer-events", "none", "important");
      popover.style.setProperty("visibility", "hidden", "important");
      popover.setAttribute("aria-hidden", "true");
    }
    // Defeat daisyUI :focus-within absolute dropdown fallback.
    toggle?.blur();
  };

  /** Fully dismiss the top-layer popover (dialog close / teardown). */
  const hardClosePopover = () => {
    closePopover();
    const popover = root.querySelector("[data-reports-time-popover]");
    if (!popover) return;
    try {
      if (typeof popover.hidePopover === "function" && popover.matches(":popover-open")) {
        popover.hidePopover();
      }
    } catch (_) { /* ignore */ }
    popover.removeAttribute("popover");
    POPOVER_STYLE_PROPS.forEach((prop) => popover.style.removeProperty(prop));
    popover.style.removeProperty("opacity");
    popover.style.removeProperty("pointer-events");
    popover.style.removeProperty("visibility");
    popover.style.removeProperty("display");
    popover.removeAttribute("aria-hidden");
  };

  binding.sync = () => {
    if (binding.popoverOpen && !openPopover()) binding.popoverOpen = false;
  };

  root.addEventListener("click", (event) => {
    const toggle = event.target.closest("[data-reports-time-toggle]");

    if (toggle) {
      // Prefer the top-layer path whenever Popover is available so the panel
      // is never clipped by page or modal overflow containers.
      const popover = root.querySelector("[data-reports-time-popover]");
      if (typeof popover?.showPopover === "function") {
        event.preventDefault();
        event.stopPropagation();
        // Soft-close keeps :popover-open; trust binding.popoverOpen for toggle.
        if (binding.popoverOpen) closePopover();
        else openPopover();
        return;
      }
      // No Popover API: leave the click alone and let daisyUI's CSS dropdown
      // handle it.
      return;
    }

    if (binding.popoverOpen && !event.target.closest("[data-reports-time-popover]")) {
      closePopover();
    }
  });

  // Outside click: dialog host (modal) or document (page). composedPath() is
  // stable even when a handler re-renders and detaches the clicked node.
  const outsideClose = (event) => {
    if (!binding.popoverOpen) return;
    if (!event.composedPath().includes(root)) closePopover();
  };
  const dialogEl = root.closest("dialog");
  if (dialogEl) {
    dialogEl.addEventListener("click", outsideClose);
    // Dialog is going away — fully leave the top layer.
    dialogEl.addEventListener("close", hardClosePopover);
  } else {
    document.addEventListener("click", outsideClose);
  }

  root.addEventListener("click", (event) => {
    const range = event.target.closest("[data-reports-range]");
    if (range && root.contains(range)) {
      const key = range.getAttribute("data-reports-range");
      const unchanged = binding.handlers.isCurrentRange?.(key) === true;
      // A quick range is a final choice: close BEFORE the view re-renders,
      // or the re-render would reopen the panel. "Custom" keeps it open so
      // the dates can be edited.
      if (key !== CUSTOM_KEY) closePopover();
      binding.handlers.onRange?.(key);
      if (unchanged && key !== CUSTOM_KEY) event.target.closest(".dropdown")?.querySelector("[data-reports-time-toggle]")?.blur();
      return;
    }

    if (event.target.closest("[data-reports-custom-apply]")) {
      const start = fromLocalInputValue(root.querySelector('[data-reports-custom="start"]')?.value);
      const end = fromLocalInputValue(root.querySelector('[data-reports-custom="end"]')?.value);
      // The handler returns false when the range was rejected: keep the
      // panel open then, so its message stays visible.
      const applied = binding.handlers.onCustomApply?.(start, end);
      if (applied !== false) closePopover();
    }
  });

  // A manual popover has no light dismiss: Escape closes the panel (not a
  // parent dialog) and hands focus back to the trigger.
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !binding.popoverOpen) return;
    event.preventDefault();
    event.stopPropagation();
    closePopover();
    root.querySelector("[data-reports-time-toggle]")?.focus();
  });

  // Fixed coordinates track the host size (modal or viewport).
  window.addEventListener("resize", () => positionPopover());

  // If the browser closes the popover (light dismiss is off for manual, but
  // other paths exist), keep the in-tree absolute position from flashing.
  root.addEventListener("beforetoggle", (event) => {
    if (event.target?.getAttribute?.("data-reports-time-popover") == null) return;
    if (event.newState === "closed") {
      event.target.style.setProperty("display", "none", "important");
      binding.popoverOpen = false;
    }
  }, true);

  root.addEventListener("change", (event) => {
    if (event.target.matches("[data-reports-granularity-select]")) {
      binding.handlers.onGranularity?.(event.target.value);
      return;
    }

    if (event.target.matches('[data-reports-custom="start"], [data-reports-custom="end"]')) {
      const start = fromLocalInputValue(root.querySelector('[data-reports-custom="start"]')?.value);
      const end = fromLocalInputValue(root.querySelector('[data-reports-custom="end"]')?.value);
      const error = validateCustomRange(start, end, Date.now());
      const message = root.querySelector(".reports-view-custom-range");
      if (!message) return;
      message.textContent = error
        ? error.code === "retention"
          ? t("Retention covers the last {{days}} days.", { days: error.days })
          : t("Enter a valid range.")
        : "";
      message.hidden = !error;
    }
  });

  boundRoots.set(root, binding);
}
