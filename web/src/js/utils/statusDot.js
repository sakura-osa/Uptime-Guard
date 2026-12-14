/**
 * Status dots: static indicators of the CURRENT monitoring state (docs/Status & Color System.md, sections 8-9).
 *
 * - Colour comes from the DaisyUI tokens the status bar already uses (success / error / warning / info), so a
 *   state has one colour everywhere and follows the theme.
 * - Shape is a second channel (readable without colour): circle = normal, triangle = abnormal, diamond = change
 *   detected, square = maintenance, ring = paused / muted / DND / unknown. Control states (paused, muted, DND)
 *   get no glyph of their own: the control icons carry them.
 * - Nothing animates. An infinite CSS animation keeps the browser drawing 60 frames a second for as long as the
 *   page is open (measured: ~11% of a core with 150 targets, ~0.1% without), so the dots are static.
 *
 * The host element keeps its own size classes (w-2 / w-2.5 / w-3); the SVG fills it. Shapes are drawn in an 8 x 8
 * box and states that used to have a halo ring (normal / abnormal / change detected) keep it as a 2 unit outline
 * that extends outside the box, like the old `ring-2`.
 */

import { STATUS, STATUS_LABEL } from "../config/constants.js";
import { t } from "../i18n.js";
import { escapeHTML } from "./html.js";

const SHAPE = Object.freeze({
  circle: '<circle cx="4" cy="4" r="4"/>',
  triangle: '<path d="M4 .5 8 7.5H0z"/>',
  diamond: '<path d="M4 0 8 4 4 8 0 4z"/>',
  square: '<rect width="8" height="8" rx="1.5"/>',
  ring: '<circle cx="4" cy="4" r="3" fill="none" stroke="currentColor" stroke-width="2"/>',
});

const HALO_ATTRS =
  'stroke="currentColor" stroke-opacity=".5" stroke-width="4" stroke-linejoin="round" paint-order="stroke"';

/**
 * status -> { shape, token, opacity?, halo }. `token` / `opacity` match the colour the status bar uses for the
 * same status (StatusBar.js STATUS_CONFIG): a DaisyUI token, and for the neutral control / unknown states the
 * base-content tier (40 paused, 30 muted / DND, 20 unknown).
 */
export const DOT_STYLE = Object.freeze({
  [STATUS.NORMAL]: { shape: "circle", token: "success", halo: true },
  [STATUS.ABNORMAL]: { shape: "triangle", token: "error", halo: true },
  [STATUS.CHANGE_DETECTED]: { shape: "diamond", token: "warning", halo: true },
  [STATUS.MAINTENANCE]: { shape: "square", token: "info", halo: false },
  [STATUS.PAUSED]: { shape: "ring", token: "base-content", opacity: 40, halo: false },
  [STATUS.MUTED]: { shape: "ring", token: "base-content", opacity: 30, halo: false },
  [STATUS.DND]: { shape: "ring", token: "base-content", opacity: 30, halo: false },
  [STATUS.UNKNOWN]: { shape: "ring", token: "base-content", opacity: 20, halo: false },
});

// Literal class names so Tailwind generates them.
const TONE_CLASS = Object.freeze({
  success: "text-success",
  error: "text-error",
  warning: "text-warning",
  info: "text-info",
});

/** Colour of the SVG (it paints with currentColor): a theme class, or a base-content tier for the neutrals. */
function toneAttrs({ token, opacity }) {
  if (opacity) {
    return {
      cls: "",
      style: ` style="color:color-mix(in oklab, var(--color-base-content) ${opacity}%, transparent)"`,
    };
  }

  return { cls: ` ${TONE_CLASS[token]}`, style: "" };
}

/**
 * @param {number|string|null|undefined} status - a STATUS value; anything else renders as UNKNOWN
 * @param {{ group?: boolean }} [opts] - group dots are always squares (a group is not a single target)
 * @returns {string} inline SVG for the host element
 */
export function renderStatusDot(status, { group = false } = {}) {
  const key = Number(status);
  const known = status != null && Object.hasOwn(DOT_STYLE, key);
  const state = known ? key : STATUS.UNKNOWN;
  const style = DOT_STYLE[state];
  const shape = group ? "square" : style.shape;
  const solid = shape !== "ring";
  const attrs = solid
    ? `fill="currentColor"${style.halo ? ` ${HALO_ATTRS}` : ""}`
    : "";
  const label = escapeHTML(t(STATUS_LABEL[state]));
  const tone = toneAttrs(style);

  return (
    `<svg class="block w-full h-full overflow-visible${tone.cls}"${tone.style} viewBox="0 0 8 8" ` +
    `role="img" aria-label="${label}" data-status-dot="${state}"><g ${attrs}>${SHAPE[shape]}</g></svg>`
  );
}
