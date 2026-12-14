/**
 * floatingTooltip.js
 *
 * One tooltip element, shared by every caller in the app, shown with the
 * Popover API (`popover="manual"` + `.showPopover()`).
 *
 * Why Popover, not just `position: fixed` + a high z-index (what this file
 * used to do): z-index only orders elements WITHIN a stacking layer. A
 * `<dialog>` shown via `.showModal()` (see reportsModalShell.js) is
 * promoted to the browser's top layer — a compositing layer that paints
 * above the entire normal document — and no z-index value on a normal-layer
 * element beats that; the tooltip rendered above the page but still behind
 * the dialog's own box no matter how high z-index went, because "behind
 * the modal" and "above the page" describes a normal-layer element sitting
 * below one specific top-layer element, which z-index cannot change.
 *
 * `popover="manual"` promotes THIS element to the top layer too, and the
 * browser stacks top-layer elements by show order (most-recently-shown on
 * top) — independent of where the element lives in the DOM. That sidesteps
 * needing to know whether the current hover happened inside a <dialog> at
 * all, which the previous DOM-reparenting approach got wrong in practice
 * because it depended on correctly threading a "what element is this
 * hover on" argument through every call site.
 *
 * Popover is Baseline-widely-available (Chrome/Edge 114+, Firefox 125+,
 * Safari 17+, all 2023-2024) — reasonable to require unconditionally for a
 * self-hosted tool, but `supportsPopover` still gates it so a very old
 * browser gets a merely-not-perfectly-stacked tooltip instead of a crash.
 *
 * Also fixes long-unbroken-token overflow (an env var name, a URL) via
 * `overflow-wrap: anywhere` rather than `break-word`, which only breaks at
 * otherwise-unbreakable points as a last resort and can still overflow a
 * fixed-width box for one very long token.
 */

const supportsPopover =
  typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

let tooltipEl = null;
let hideTimer = null;

/**
 * @param {Element|null} [sourceEl] - the element the pointer is currently
 *   over; only used by the no-Popover-support fallback, to find its
 *   nearest open <dialog> ancestor
 * @returns {HTMLElement}
 */
function ensureEl(sourceEl) {
  if (!tooltipEl) {
    const el = document.createElement("div");
    el.setAttribute("role", "tooltip");
    if (supportsPopover) {
      el.setAttribute("popover", "manual");
    }
    el.className =
      "fixed max-w-[280px] rounded-md bg-neutral text-neutral-content " +
      "text-caption leading-snug px-2.5 py-1.5 shadow-lg pointer-events-none " +
      "font-sans" +
      (supportsPopover ? "" : " hidden");
    el.style.zIndex = "2147483647"; // belt-and-suspenders even with popover
    el.style.whiteSpace = "pre-line"; // preserve intentional \n line breaks
    el.style.overflowWrap = "anywhere"; // force-wrap long unbroken tokens
    el.style.wordBreak = "break-word";
    el.style.margin = "0"; // neutralize the UA popover stylesheet's centering
    el.style.inset = "auto"; // so explicit left/top below are the only say
    document.body.appendChild(el);
    tooltipEl = el;
  }

  if (!supportsPopover) {
    // Fallback for browsers without the Popover API: best-effort — move
    // the tooltip inside whichever open <dialog> contains the current
    // hover target, since a <dialog> shown via showModal() is promoted to
    // the top layer and a body-level sibling can never paint above that
    // regardless of z-index. Moving an already-attached node only
    // relocates it (no recreation), so this is cheap on every show.
    const desiredParent = sourceEl?.closest?.("dialog[open]") || document.body;
    if (tooltipEl.parentElement !== desiredParent) {
      desiredParent.appendChild(tooltipEl);
    }
  }

  return tooltipEl;
}

/**
 * @param {number} clientX
 * @param {number} clientY
 * @param {number} width
 * @param {number} height
 * @returns {{left:number, top:number}}
 */
function clampToViewport(clientX, clientY, width, height) {
  const margin = 8;
  const gap = 12; // clearance from the cursor itself
  let left = clientX + gap;
  let top = clientY + gap;

  if (left + width > window.innerWidth - margin) {
    left = clientX - gap - width;
  }
  if (top + height > window.innerHeight - margin) {
    top = clientY - gap - height;
  }
  left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
  top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));
  return { left, top };
}

/**
 * @param {number} clientX
 * @param {number} clientY
 * @param {string} text - plain text; \n renders as a line break
 * @param {Element|null} [sourceEl] - the hovered element; only consulted by
 *   the no-Popover-support fallback (see ensureEl)
 */
export function showFloatingTooltip(clientX, clientY, text, sourceEl) {
  if (!text) return;
  clearTimeout(hideTimer);
  const el = ensureEl(sourceEl);
  el.textContent = text;
  if (supportsPopover) {
    // showPopover() throws if already open (e.g. moving from one snap
    // target straight to another fires show again before a leave/hide);
    // harmless to ignore since it's already exactly what we want.
    try { el.showPopover(); } catch { /* already open */ }
  } else {
    el.classList.remove("hidden");
  }
  // Measure after making it visible-but-unpositioned so getBoundingClientRect
  // reflects the real wrapped size for this specific text, not stale
  // dimensions from whatever was shown before it.
  const { width, height } = el.getBoundingClientRect();
  const { left, top } = clampToViewport(clientX, clientY, width, height);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

/** Reposition the already-visible tooltip without changing its text. */
export function moveFloatingTooltip(clientX, clientY) {
  if (!tooltipEl) return;
  if (supportsPopover ? !tooltipEl.matches(":popover-open") : tooltipEl.classList.contains("hidden")) {
    return;
  }
  const { width, height } = tooltipEl.getBoundingClientRect();
  const { left, top } = clampToViewport(clientX, clientY, width, height);
  tooltipEl.style.left = `${left}px`;
  tooltipEl.style.top = `${top}px`;
}

/**
 * @param {number} [delay] - small grace period so moving the pointer across
 *   a 1px gap between two adjacent hover targets (e.g. two chart bars)
 *   doesn't produce a visible flicker-off-then-on
 */
export function hideFloatingTooltip(delay = 60) {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!tooltipEl) return;
    if (supportsPopover) {
      try { tooltipEl.hidePopover(); } catch { /* already closed */ }
    } else {
      tooltipEl.classList.add("hidden");
    }
  }, delay);
}