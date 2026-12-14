/**
 * StatusBarDensityControl.js
 * ------------------------
 *
 * Self-contained UI component for configuring status bar display density.
 *
 * Public config:
 *   {
 *     minBlocks: number,
 *     maxBlocks: number,
 *     footprintPx: number
 *   }
 *
 * The component owns only the configuration UI/state, plus a READ-ONLY
 * preview strip that visualizes the resulting block count. It does NOT:
 *   - perform API requests
 *   - write configuration
 *   - render the real status bar
 *   - measure the real status bar's container width
 *   - decide the real status bar's maxBlocks
 *
 * Preview width:
 *   footprintPx is intentionally never shown to the user. The preview
 *   uses a real width. By default that width is the preview strip's own
 *   measured width. Call setPreviewWidth(px) with the REAL status bar's
 *   width and that external value becomes the permanent source of truth.
 *
 * Preview strip:
 *   Deliberately shows ONLY the resulting block count, visually — no
 *   numeric meta line (width/min/max/blocks) and no drag tooltip. Both
 *   were removed by design: the raw numbers didn't mean much to users
 *   and duplicated what min/max already show above.
 *
 *   Block colors are illustrative status coloring (copied from
 *   StatusBar.js's real color classes, weighted-random since the
 *   preview has no real data to color by), stable per index across
 *   re-renders so dragging the slider doesn't reshuffle colors on
 *   blocks already visible.
 *
 * Slider bounds:
 *   The slider is dynamically limited on BOTH ends so it cannot push
 *   footprintPx past the point where the resulting block count is
 *   already clamped by maxBlocks (right/dense end) or minBlocks
 *   (left/sparse end).
 *
 *   Without this, dragging past either boundary would still move the
 *   thumb and silently change footprintPx internally, but with zero
 *   visible effect on the preview — a "dead zone" that's confusing to
 *   drag through and would save a needlessly extreme footprintPx.
 *
 * Boundary hint:
 *   When the slider sits at one of those dynamic limits, a small text
 *   hint explains why ("Reached max blocks (72)" / "Reached min blocks
 *   (12)") — but ONLY when maxBlocks/minBlocks is actually what's
 *   binding. If the slider is simply at its natural 0/100 end because
 *   the configured footprintPx range itself ends there (maxBlocks/
 *   minBlocks never came into play), no hint is shown — that's just
 *   the ordinary end of the scale, not a surprising dead stop.
 */

import { t } from "../i18n.js";
import {
  DEFAULT_CONFIG,
  LIMITS,
  DEFAULT_DEBOUNCE_MS,
} from "../config/constants.js";


function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}


function toFiniteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}


function debounce(fn, delayMs) {
  let timer = null;

  const wrapped = (...args) => {
    if (timer !== null) {
      clearTimeout(timer);
    }

    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delayMs);
  };

  wrapped.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return wrapped;
}


/**
 * Deep-merge the three numeric limit groups.
 */
function normalizeLimits(input = {}) {
  const source = input || {};

  return {
    ...LIMITS,

    ...(source.minBlocks
      ? {
        minBlocks: {
          ...LIMITS.minBlocks,
          ...source.minBlocks,
        },
      }
      : {}),

    ...(source.maxBlocks
      ? {
        maxBlocks: {
          ...LIMITS.maxBlocks,
          ...source.maxBlocks,
        },
      }
      : {}),

    ...(source.footprintPx
      ? {
        footprintPx: {
          ...LIMITS.footprintPx,
          ...source.footprintPx,
        },
      }
      : {}),
  };
}


/**
 * Ensure the three numeric limits are internally valid.
 */
function validateLimits(limits) {
  const groups = [
    ["minBlocks", limits.minBlocks],
    ["maxBlocks", limits.maxBlocks],
    ["footprintPx", limits.footprintPx],
  ];

  for (const [name, group] of groups) {
    if (
      !group ||
      !Number.isFinite(Number(group.min)) ||
      !Number.isFinite(Number(group.max)) ||
      Number(group.min) > Number(group.max)
    ) {
      throw new Error(
        `Invalid StatusBarDensityControl limits for ${name}.`,
      );
    }
  }

  if (
    limits.minBlocks.min >
    limits.maxBlocks.max
  ) {
    throw new Error(
      "StatusBarDensityControl block limits have no valid overlap.",
    );
  }
}


/**
 * Normalize min/max block configuration.
 */
function normalizeConfig(input, limits) {
  const minLimit = limits.minBlocks;
  const maxLimit = limits.maxBlocks;
  const footprintLimit = limits.footprintPx;

  let minBlocks = Math.round(
    clamp(
      toFiniteNumber(
        input?.minBlocks,
        DEFAULT_CONFIG.minBlocks,
      ),
      minLimit.min,
      minLimit.max,
    ),
  );

  let maxBlocks = Math.round(
    clamp(
      toFiniteNumber(
        input?.maxBlocks,
        DEFAULT_CONFIG.maxBlocks,
      ),
      maxLimit.min,
      maxLimit.max,
    ),
  );

  const footprintPx = Math.round(
    clamp(
      toFiniteNumber(
        input?.footprintPx,
        DEFAULT_CONFIG.footprintPx,
      ),
      footprintLimit.min,
      footprintLimit.max,
    ),
  );

  /*
   * Keep the user's explicitly selected value whenever possible.
   */
  if (minBlocks > maxBlocks) {
    const expandedMax = Math.min(
      maxLimit.max,
      minBlocks,
    );

    if (expandedMax >= minBlocks) {
      maxBlocks = expandedMax;
    } else {
      minBlocks = Math.max(
        minLimit.min,
        maxBlocks,
      );
    }
  }

  if (minBlocks > maxBlocks) {
    throw new Error(
      "StatusBarDensityControl requires minBlocks <= maxBlocks.",
    );
  }

  return {
    minBlocks,
    maxBlocks,
    footprintPx,
  };
}


/**
 * Map slider position to footprint.
 *
 * 0   => larger footprint => fewer blocks
 * 100 => smaller footprint => more blocks
 */
function densityToFootprintPx(
  densityPercent,
  footprintLimits,
) {
  const { min, max } = footprintLimits;

  const ratio =
    clamp(
      Number(densityPercent) || 0,
      0,
      100,
    ) / 100;

  return Math.round(
    max - ratio * (max - min),
  );
}


/**
 * Inverse of densityToFootprintPx().
 */
function footprintPxToDensity(
  footprintPx,
  footprintLimits,
) {
  const { min, max } = footprintLimits;

  if (max === min) {
    return 0;
  }

  const footprint = clamp(
    Number(footprintPx),
    min,
    max,
  );

  const ratio =
    (max - footprint) /
    (max - min);

  return Math.round(
    clamp(ratio, 0, 1) * 100,
  );
}


/**
 * Same formula as the status bar's own width calculation.
 */
function computeBlockCountForWidth(
  width,
  config,
) {
  if (
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return 0;
  }

  const calculated =
    Math.floor(
      width /
      config.footprintPx,
    );

  return clamp(
    calculated,
    config.minBlocks,
    config.maxBlocks,
  );
}


/**
 * Preview block color classes — copied verbatim from StatusBar.js's
 * STATUS_CONFIG colorClass values, so the preview visually matches
 * real rendering exactly instead of guessing at colors. This is
 * deliberately illustrative, not driven by real data: the preview
 * has no actual status history to show, so a weighted random pick
 * stands in for "what a real, mostly-healthy status bar tends to
 * look like." Weights favor NORMAL heavily, matching a realistic
 * uptime-monitoring distribution.
 *
 * NOTE: these are copy-pasted from StatusBar.js's private
 * STATUS_CONFIG map, not imported — that map isn't exported, and
 * importing it would couple this component to StatusBar.js's status
 * enum for a purely cosmetic preview. If STATUS_CONFIG's colorClass
 * values change there, this list needs a manual update to stay in
 * sync. DND and CHANGE_DETECTED share the same visual (bg-warning),
 * so they're combined into a single weighted entry here.
 */
const PREVIEW_STATUS_COLOR_CLASSES = [
  { className: "bg-success/80 hover:bg-success", weight: 80 }, // NORMAL
  { className: "bg-error/80 hover:bg-error", weight: 6 }, // ABNORMAL
  { className: "bg-warning/80 hover:bg-warning", weight: 6 }, // DND / CHANGE_DETECTED
  { className: "bg-info/80 hover:bg-info", weight: 3 }, // MAINTENANCE
  { className: "bg-base-content/40 hover:bg-base-content/50", weight: 2 }, // PAUSED
  { className: "bg-warning/50 hover:bg-warning/70", weight: 2 }, // MUTED
  { className: "bg-base-content/20 hover:bg-base-content/30", weight: 1 }, // UNKNOWN
];

const PREVIEW_STATUS_COLOR_TOTAL_WEIGHT =
  PREVIEW_STATUS_COLOR_CLASSES.reduce(
    (sum, entry) => sum + entry.weight,
    0,
  );

function pickRandomPreviewColorClass() {
  let roll =
    Math.random() *
    PREVIEW_STATUS_COLOR_TOTAL_WEIGHT;

  for (
    const entry of PREVIEW_STATUS_COLOR_CLASSES
  ) {
    if (roll < entry.weight) {
      return entry.className;
    }
    roll -= entry.weight;
  }

  return PREVIEW_STATUS_COLOR_CLASSES[0].className;
}


/**
 * Calculate the smallest footprint that still corresponds to
 * maxBlocks for the current width.
 *
 * Example:
 *
 *   width = 720
 *   maxBlocks = 36
 *
 *   720 / 36 = 20px
 *
 * Therefore the preview should not continue below 20px,
 * otherwise the configured maxBlocks has already been reached.
 *
 * The configured footprint minimum always wins if it is larger.
 */
function getMaxBlocksFootprintPx(
  width,
  maxBlocks,
  footprintLimits,
) {
  if (
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return footprintLimits.min;
  }

  const safeMaxBlocks =
    Math.max(
      1,
      Math.floor(
        Number(maxBlocks) || 1,
      ),
    );

  const footprintForMax =
    width /
    safeMaxBlocks;

  /*
   * Do not allow the slider to go below the configured
   * footprint minimum.
   */
  return Math.max(
    footprintLimits.min,
    footprintForMax,
  );
}


/**
 * Calculate the largest footprint that still corresponds to
 * minBlocks for the current width.
 *
 * Symmetric counterpart to getMaxBlocksFootprintPx(). Example:
 *
 *   width = 720
 *   minBlocks = 12
 *
 *   720 / 12 = 60px
 *
 * Therefore the preview should not continue growing footprint past
 * 60px, otherwise the configured minBlocks has already been reached
 * (the block count is clamped at minBlocks and further "fewer
 * blocks" dragging has no visible effect — a dead zone, same as the
 * one getMaxBlocksFootprintPx prevents on the other end).
 *
 * The configured footprint maximum always wins if it is smaller.
 */
function getMinBlocksFootprintPx(
  width,
  minBlocks,
  footprintLimits,
) {
  if (
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return footprintLimits.max;
  }

  const safeMinBlocks =
    Math.max(
      1,
      Math.floor(
        Number(minBlocks) || 1,
      ),
    );

  const footprintForMin =
    width /
    safeMinBlocks;

  /*
   * BUG FIX: if the natural boundary already falls BELOW the
   * configured footprint minimum, minBlocks can never actually
   * bind anywhere within the valid footprint range — even at the
   * densest allowed footprint (footprintLimits.min), the raw
   * calculated block count would still exceed minBlocks, so the
   * constraint is moot. In that case the lower end must stay fully
   * open (footprintLimits.max => density 0), NOT collapse toward
   * the dense end. Without this check, footprintPxToDensity()'s own
   * internal clamp silently pulls an out-of-range value back up to
   * footprintLimits.min, which reports density=100 — the opposite
   * of "unconstrained" — and can make rangeEl.min end up equal to
   * (or above) rangeEl.max, freezing the whole slider at one point.
   */
  if (
    footprintForMin <
    footprintLimits.min
  ) {
    return footprintLimits.max;
  }

  /*
   * Do not allow the slider to go above the configured
   * footprint maximum.
   */
  return Math.min(
    footprintLimits.max,
    footprintForMin,
  );
}


/**
 * Calculate the maximum usable density for the current width.
 *
 * The returned value is still expressed on the original 0-100
 * density scale, so the rest of the component does not need a
 * different slider model.
 */
function getMaxDensityPercent(
  width,
  state,
  footprintLimits,
) {
  if (
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return 100;
  }

  const minimumAllowedFootprint =
    getMaxBlocksFootprintPx(
      width,
      state.maxBlocks,
      footprintLimits,
    );

  return footprintPxToDensity(
    minimumAllowedFootprint,
    footprintLimits,
  );
}


/**
 * Calculate the minimum usable density for the current width.
 *
 * Symmetric counterpart to getMaxDensityPercent().
 */
function getMinDensityPercent(
  width,
  state,
  footprintLimits,
) {
  if (
    !Number.isFinite(width) ||
    width <= 0
  ) {
    return 0;
  }

  const maximumAllowedFootprint =
    getMinBlocksFootprintPx(
      width,
      state.minBlocks,
      footprintLimits,
    );

  return footprintPxToDensity(
    maximumAllowedFootprint,
    footprintLimits,
  );
}


export function createStatusBarDensityControl(
  options = {},
) {
  const limits =
    normalizeLimits(options.limits);

  validateLimits(limits);

  const state =
    normalizeConfig(
      options,
      limits,
    );

  const debounceMs =
    Number.isFinite(
      Number(options.debounceMs),
    )
      ? Math.max(
        0,
        Number(options.debounceMs),
      )
      : DEFAULT_DEBOUNCE_MS;

  /*
   * Preview width state.
   *
   * Starts unset and falls back to self-measurement.
   * Once setPreviewWidth() is called, external measurement
   * permanently becomes the source of truth.
   */
  let previewWidth = null;
  let usingExternalPreviewWidth = false;
  let previewResizeObserver = null;

  /*
   * Stable per-index color cache for the preview's illustrative
   * status coloring. Colors are assigned once per index and reused
   * across re-renders (dragging the slider, resizing) so blocks
   * already on screen don't reshuffle color every frame — only
   * newly-appearing indices (when blockCount grows) get a fresh
   * random pick. Never truncated, so shrinking then growing again
   * restores the same colors rather than re-rolling.
   */
  let previewBlockColorClasses = [];


  /*
   * DOM
   */
  const root =
    document.createElement("div");

  root.className = "sbdc";
  // Use DaisyUI utility classes so visual appearance (bg, border, radius,
  // padding) follows the app's theme and utility conventions.
  root.classList.add(
    "text-base-content",
    "bg-base-100/30",
    "border",
    "border-base-content/10",
    "rounded-xl",
    "p-4",
    "max-w-[28rem]"
  );

  root.innerHTML = `


    <div class="sbdc-slider-row">
      <span class="sbdc-edge-label sbdc-edge-fewer">
        ${t("Fewer blocks")}
      </span>

      <input
        type="range"
        class="sbdc-range"
        min="0"
        max="100"
        step="1"
        aria-label="${t("Status bar density")}"
      />

      <span class="sbdc-edge-label sbdc-edge-more">
        ${t("More blocks")}
      </span>
    </div>

    <!-- div class="sbdc-range-hint text-info text-body" aria-live="polite">
    </div -->
    <div role="alert" class="sbdc-range-hint alert alert-warning text-body">
      <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6 shrink-0 stroke-current" fill="none" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
      </svg>
      <span></span>
    </div>
    <div class="sbdc-limits-row">
      <label class="sbdc-limit-field">
        <span class="sbdc-limit-label">
          ${t("Min blocks")}
        </span>

          <input
            type="number"
            class="sbdc-min-input input input-bordered input-sm"
            step="1"
            inputmode="numeric"
          />
      </label>

      <label class="sbdc-limit-field">
        <span class="sbdc-limit-label">
          ${t("Max blocks")}
        </span>

        <input
          type="number"
          class="sbdc-max-input input input-bordered input-sm"
          step="1"
          inputmode="numeric"
        />
      </label>
    </div>

    <div class="sbdc-preview">
      <span class="sbdc-preview-label text-caption">${t("Preview")}</span>
      <div class="ops-status-bar-preview sbdc-preview-bar"></div>
    </div>
  `;


  const rangeEl =
    root.querySelector(".sbdc-range");

  // const rangeHintEl =
  //   root.querySelector(".sbdc-range-hint");

  const minInputEl =
    root.querySelector(".sbdc-min-input");

  const maxInputEl =
    root.querySelector(".sbdc-max-input");

  const previewBarEl =
    root.querySelector(".sbdc-preview-bar");


  /*
   * ----------------------------------------------------------
   * Preview width
   * ----------------------------------------------------------
   */

  function effectivePreviewWidth() {
    return previewWidth;
  }


  /*
   * ----------------------------------------------------------
   * Slider range
   * ----------------------------------------------------------
   */

  /**
   * Update the effective upper bound of the density slider.
   *
   * The slider represents density, not footprint directly.
   *
   * Therefore:
   *
   *   higher density
   *       => smaller footprint
   *       => more blocks
   *
   * We stop the slider exactly where maxBlocks becomes reachable.
   */
  function updateRangeLimit() {
    const maxDensity =
      getMaxDensityPercent(
        effectivePreviewWidth(),
        state,
        limits.footprintPx,
      );

    const minDensity =
      getMinDensityPercent(
        effectivePreviewWidth(),
        state,
        limits.footprintPx,
      );

    const safeMaxDensity =
      clamp(
        Math.round(maxDensity),
        0,
        100,
      );

    const safeMinDensity =
      clamp(
        Math.round(minDensity),
        0,
        safeMaxDensity,
      );

    rangeEl.max =
      String(safeMaxDensity);

    rangeEl.min =
      String(safeMinDensity);

    /*
     * If the current value is now outside the valid range,
     * clamp it back immediately.
     *
     * This can happen when:
     *
     *   - maxBlocks is reduced / minBlocks is raised
     *   - the real preview width changes
     *   - setPreviewWidth() is called
     */
    const currentValue =
      Number(rangeEl.value);

    if (
      Number.isFinite(currentValue) &&
      currentValue > safeMaxDensity
    ) {
      rangeEl.value =
        String(safeMaxDensity);

      state.footprintPx =
        densityToFootprintPx(
          safeMaxDensity,
          limits.footprintPx,
        );
    } else if (
      Number.isFinite(currentValue) &&
      currentValue < safeMinDensity
    ) {
      rangeEl.value =
        String(safeMinDensity);

      state.footprintPx =
        densityToFootprintPx(
          safeMinDensity,
          limits.footprintPx,
        );
    }

    return safeMaxDensity;
  }

  const rangeHintEl = root.querySelector(".sbdc-range-hint");
  const rangeHintTextEl = rangeHintEl?.querySelector("span");

  function showRangeHint(message) {
    if (!rangeHintEl || !rangeHintTextEl) return;

    rangeHintTextEl.textContent = message;
    rangeHintEl.hidden = false;
  }

  function hideRangeHint() {
    if (!rangeHintEl) return;

    rangeHintEl.hidden = true;
  }

  /**
   * Update the small text hint that explains WHY the slider can't
   * move further, when it's sitting at one of the dynamic bounds
   * from updateRangeLimit(). Only shown when maxBlocks/minBlocks is
   * actually what's binding — not when the slider is simply at its
   * natural 0/100 end because the footprintPx range itself ends
   * there (that's an ordinary stop, not a surprising one).
   */
  function updateRangeHint() {
    const width =
      effectivePreviewWidth();

    const value =
      Number(rangeEl.value);

    const maxD =
      Number(rangeEl.max);

    const minD =
      Number(rangeEl.min);

    if (
      Number.isFinite(value) &&
      Number.isFinite(maxD) &&
      value >= maxD
    ) {
      const maxBlocksFootprint =
        getMaxBlocksFootprintPx(
          width,
          state.maxBlocks,
          limits.footprintPx,
        );

      const boundByMaxBlocks =
        maxBlocksFootprint >
        limits.footprintPx.min;

      if (boundByMaxBlocks) {
        showRangeHint(t("Reached max blocks ({{n}})", { n: state.maxBlocks }));
        // rangeHintEl.textContent =
        //   t("Reached max blocks ({{n}})", { n: state.maxBlocks });

        return;
      }
    }

    if (
      Number.isFinite(value) &&
      Number.isFinite(minD) &&
      value <= minD
    ) {
      const minBlocksFootprint =
        getMinBlocksFootprintPx(
          width,
          state.minBlocks,
          limits.footprintPx,
        );

      const boundByMinBlocks =
        minBlocksFootprint <
        limits.footprintPx.max;

      if (boundByMinBlocks) {
        showRangeHint(t("Reached min blocks ({{n}})", { n: state.minBlocks }));
        // rangeHintEl.textContent =
        //   t("Reached min blocks ({{n}})", { n: state.minBlocks });

        return;
      }
    }

    // rangeHintEl.textContent = "";
    hideRangeHint();
  }


  /*
   * ----------------------------------------------------------
   * Rendering
   * ----------------------------------------------------------
   */

  function renderPreview() {
    const width =
      effectivePreviewWidth();

    const blockCount =
      computeBlockCountForWidth(
        width,
        state,
      );

    /*
     * When we have a REAL external width (from setPreviewWidth()),
     * try to render the strip at true 1:1 scale so individual block
     * widths are pixel-accurate against the real status bar, not
     * just proportionally correct.
     *
     * max-width: 100% is the graceful-degradation path: if the real
     * width doesn't fit the panel, the strip clamps down instead of
     * overflowing or forcing a scrollbar. Blocks are still divided
     * evenly (flex: 1 1 0 in CSS), so relative density stays correct
     * either way — only absolute px accuracy depends on whether it
     * fit. Self-measured fallback mode never sets this: there, the
     * strip's own width IS the reference width by definition, so
     * there's nothing to reconcile.
     */
    if (
      usingExternalPreviewWidth &&
      Number.isFinite(width)
    ) {
      previewBarEl.style.width =
        `${width}px`;

      previewBarEl.style.maxWidth =
        "100%";

      /*
       * The shared .ops-status-bar-preview class carries a
       * min-width (currently 120px) meant for standalone use.
       * min-width is a separate constraint from width — it wins
       * over an inline width regardless of specificity — so
       * without this override, any real status bar narrower than
       * that floor would get silently widened past its true size.
       * Inline, for the same reason as the block flex fix above:
       * immune to whatever the shared CSS file does or doesn't say.
       */
      previewBarEl.style.minWidth =
        "0";
    }

    previewBarEl.innerHTML = "";

    /*
     * Grow the color cache to cover any new indices, without
     * touching colors already assigned to existing indices.
     */
    while (
      previewBlockColorClasses.length <
      blockCount
    ) {
      previewBlockColorClasses.push(
        pickRandomPreviewColorClass(),
      );
    }

    /*
     * True per-block pixel width, only meaningful in external-width
     * mode (see branch below).
     */
    const trueBlockWidthPx =
      usingExternalPreviewWidth &&
        Number.isFinite(width) &&
        blockCount > 0
        ? width / blockCount
        : null;

    for (
      let i = 0;
      i < blockCount;
      i += 1
    ) {
      const block =
        document.createElement("div");

      block.className =
        `status-block status-bar ${previewBlockColorClasses[i]} rounded-sm transition-colors duration-150`;

      if (
        trueBlockWidthPx !==
        null
      ) {
        /*
         * External-width mode: NEVER compress a block below its
         * true size. blockCount was computed against the real
         * width, but the container's RENDERED width may have been
         * clamped smaller by max-width: 100% (see above) when the
         * real width doesn't fit the panel. Filling evenly across
         * that clamped width (flex: 1 1 0) would silently shrink
         * every block below its real size — exactly the "blocks
         * that couldn't possibly be that thin" symptom.
         *
         * Fixed, non-shrinking basis at the TRUE pixel width
         * instead: `flex: 0 0 Xpx` has shrink=0 baked into the
         * shorthand, so blocks past the visible edge simply
         * overflow and get clipped by the container's existing
         * `overflow: hidden` (from .ops-status-bar-preview) rather
         * than being squeezed to fit. When the true width DOES fit
         * the panel, blockCount × trueBlockWidthPx already equals
         * the container's width exactly, so nothing overflows and
         * every block renders at its full width — no truncation in
         * that case, same as before.
         */
        block.style.flex =
          `0 0 ${trueBlockWidthPx}px`;
      } else {
        /*
         * Self-measured fallback: blockCount was computed FROM this
         * same container's own width, so evenly filling 100% is
         * already exact — there's nothing to reconcile.
         */
        block.style.flex =
          "1 1 0";

        block.style.minWidth =
          "0";
      }

      block.style.height =
        "100%";

      previewBarEl.appendChild(
        block,
      );
    }

    updateRangeHint();

    return blockCount;
  }


  function renderInputs() {
    /*
     * Update the slider's effective range before calculating
     * the current slider value.
     */
    updateRangeLimit();

    rangeEl.value =
      String(
        footprintPxToDensity(
          state.footprintPx,
          limits.footprintPx,
        ),
      );

    /*
     * The calculated density can still exceed the dynamic
     * maximum after a configuration change, so clamp it.
     */
    const rangeMax =
      Number(rangeEl.max);

    const rangeValue =
      Number(rangeEl.value);

    if (
      Number.isFinite(rangeMax) &&
      Number.isFinite(rangeValue) &&
      rangeValue > rangeMax
    ) {
      rangeEl.value =
        String(rangeMax);

      state.footprintPx =
        densityToFootprintPx(
          rangeMax,
          limits.footprintPx,
        );
    }

    minInputEl.value =
      String(state.minBlocks);

    maxInputEl.value =
      String(state.maxBlocks);

    minInputEl.min =
      String(limits.minBlocks.min);

    minInputEl.max =
      String(limits.minBlocks.max);

    maxInputEl.min =
      String(limits.maxBlocks.min);

    maxInputEl.max =
      String(limits.maxBlocks.max);

    renderPreview();
  }


  function currentConfig() {
    return {
      minBlocks:
        state.minBlocks,

      maxBlocks:
        state.maxBlocks,

      footprintPx:
        state.footprintPx,
    };
  }


  /*
   * ----------------------------------------------------------
   * Events
   * ----------------------------------------------------------
   */

  const emitChange =
    debounce(
      (config) => {
        if (
          typeof options.onChange ===
          "function"
        ) {
          options.onChange({
            ...config,
          });
        }
      },
      debounceMs,
    );


  function emitUserChange() {
    const config =
      currentConfig();

    if (
      typeof options.onPreview ===
      "function"
    ) {
      options.onPreview({
        ...config,
      });
    }

    emitChange(config);
  }


  /*
   * ----------------------------------------------------------
   * Validation
   * ----------------------------------------------------------
   */

  function enforceOrdering(
    changedField,
  ) {
    if (
      state.minBlocks <=
      state.maxBlocks
    ) {
      return;
    }

    if (
      changedField ===
      "minBlocks"
    ) {
      const possibleMax =
        Math.min(
          limits.maxBlocks.max,
          state.minBlocks,
        );

      if (
        possibleMax >=
        state.minBlocks
      ) {
        state.maxBlocks =
          possibleMax;

        return;
      }

      state.minBlocks =
        Math.min(
          state.minBlocks,
          state.maxBlocks,
        );
    } else {
      state.minBlocks =
        Math.min(
          state.minBlocks,
          state.maxBlocks,
        );
    }

    if (
      state.minBlocks >
      state.maxBlocks
    ) {
      state.minBlocks =
        state.maxBlocks;
    }
  }


  /*
   * ----------------------------------------------------------
   * Range handlers
   * ----------------------------------------------------------
   */

  function handleRangeInput() {
    /*
     * range.max/range.min are dynamically limited by maxBlocks/
     * minBlocks. Clamp once more defensively in case the browser
     * reports a stale value during the input event.
     */
    const maxDensity =
      Number(rangeEl.max);

    const minDensity =
      Number(rangeEl.min);

    let density =
      Number(rangeEl.value);

    if (
      Number.isFinite(maxDensity) &&
      density > maxDensity
    ) {
      density =
        maxDensity;

      rangeEl.value =
        String(maxDensity);
    } else if (
      Number.isFinite(minDensity) &&
      density < minDensity
    ) {
      density =
        minDensity;

      rangeEl.value =
        String(minDensity);
    }

    state.footprintPx =
      densityToFootprintPx(
        density,
        limits.footprintPx,
      );

    /*
     * Defensive final clamp — footprint never becomes smaller than
     * the maxBlocks-derived limit, nor larger than the
     * minBlocks-derived limit, even if the range value changes
     * programmatically.
     */
    const validWidth =
      Number.isFinite(
        effectivePreviewWidth(),
      ) &&
      effectivePreviewWidth() > 0;

    const maxBlocksFootprint =
      getMaxBlocksFootprintPx(
        effectivePreviewWidth(),
        state.maxBlocks,
        limits.footprintPx,
      );

    const minBlocksFootprint =
      getMinBlocksFootprintPx(
        effectivePreviewWidth(),
        state.minBlocks,
        limits.footprintPx,
      );

    if (
      validWidth &&
      state.footprintPx <
      maxBlocksFootprint
    ) {
      state.footprintPx =
        Math.ceil(
          maxBlocksFootprint,
        );

      rangeEl.value =
        String(
          footprintPxToDensity(
            state.footprintPx,
            limits.footprintPx,
          ),
        );
    } else if (
      validWidth &&
      state.footprintPx >
      minBlocksFootprint
    ) {
      state.footprintPx =
        Math.floor(
          minBlocksFootprint,
        );

      rangeEl.value =
        String(
          footprintPxToDensity(
            state.footprintPx,
            limits.footprintPx,
          ),
        );
    }

    renderPreview();
    emitUserChange();
  }


  function handleRangePointerDown() {
    /*
     * Refresh the slider's effective max right before a drag
     * starts, in case width/maxBlocks changed since the last
     * render.
     */
    updateRangeLimit();
  }


  /*
   * ----------------------------------------------------------
   * Min/max handlers
   * ----------------------------------------------------------
   */

  function handleMinInput() {
    const parsed =
      Math.round(
        toFiniteNumber(
          minInputEl.value,
          state.minBlocks,
        ),
      );

    state.minBlocks =
      clamp(
        parsed,
        limits.minBlocks.min,
        limits.minBlocks.max,
      );

    enforceOrdering(
      "minBlocks",
    );

    renderInputs();
    emitUserChange();
  }


  function handleMaxInput() {
    const parsed =
      Math.round(
        toFiniteNumber(
          maxInputEl.value,
          state.maxBlocks,
        ),
      );

    state.maxBlocks =
      clamp(
        parsed,
        limits.maxBlocks.min,
        limits.maxBlocks.max,
      );

    enforceOrdering(
      "maxBlocks",
    );

    renderInputs();
    emitUserChange();
  }


  /*
   * ----------------------------------------------------------
   * DOM events
   * ----------------------------------------------------------
   */

  rangeEl.addEventListener(
    "input",
    handleRangeInput,
  );

  rangeEl.addEventListener(
    "pointerdown",
    handleRangePointerDown,
  );

  minInputEl.addEventListener(
    "change",
    handleMinInput,
  );

  maxInputEl.addEventListener(
    "change",
    handleMaxInput,
  );


  /*
   * ----------------------------------------------------------
   * Preview self measurement
   * ----------------------------------------------------------
   *
   * This is only the fallback.
   *
   * Once setPreviewWidth() has been called, this observer
   * continues to exist but its measurements are ignored.
   */

  if (
    typeof ResizeObserver !==
    "undefined"
  ) {
    previewResizeObserver =
      new ResizeObserver(
        (entries) => {
          if (
            usingExternalPreviewWidth
          ) {
            return;
          }

          const entry =
            entries[0];

          if (!entry) {
            return;
          }

          previewWidth =
            entry.contentRect.width;

          updateRangeLimit();
          renderPreview();
        },
      );

    previewResizeObserver.observe(
      previewBarEl,
    );
  }


  /*
   * ----------------------------------------------------------
   * Initial render
   * ----------------------------------------------------------
   */

  renderInputs();

  if (options.container) {
    options.container.appendChild(
      root,
    );
  }


  /*
   * ----------------------------------------------------------
   * Public API
   * ----------------------------------------------------------
   */

  function setConfig(
    nextConfig = {},
  ) {
    const normalized =
      normalizeConfig(
        {
          ...state,
          ...nextConfig,
        },
        limits,
      );

    state.minBlocks =
      normalized.minBlocks;

    state.maxBlocks =
      normalized.maxBlocks;

    state.footprintPx =
      normalized.footprintPx;

    renderInputs();
  }


  /**
   * Feed the real status bar's measured width into the preview.
   *
   * Once called, self-measurement is ignored permanently.
   */
  function setPreviewWidth(
    width,
  ) {
    if (
      !Number.isFinite(width) ||
      width <= 0
    ) {
      return;
    }

    usingExternalPreviewWidth =
      true;

    previewWidth =
      width;

    /*
     * Recalculate the slider's actual maximum immediately.
     */
    updateRangeLimit();

    /*
     * If the current footprint is now too small for the
     * configured maxBlocks at this width, move it back to
     * the maximum-block boundary. Symmetrically, if it's now
     * too large for the configured minBlocks at this width,
     * move it back to the minimum-block boundary.
     */
    const maxBlocksFootprint =
      getMaxBlocksFootprintPx(
        previewWidth,
        state.maxBlocks,
        limits.footprintPx,
      );

    const minBlocksFootprint =
      getMinBlocksFootprintPx(
        previewWidth,
        state.minBlocks,
        limits.footprintPx,
      );

    if (
      state.footprintPx <
      maxBlocksFootprint
    ) {
      state.footprintPx =
        Math.ceil(
          maxBlocksFootprint,
        );
    } else if (
      state.footprintPx >
      minBlocksFootprint
    ) {
      state.footprintPx =
        Math.floor(
          minBlocksFootprint,
        );
    }

    /*
     * renderInputs() also synchronizes the slider value,
     * range limit and preview.
     */
    renderInputs();
  }


  function destroy() {
    rangeEl.removeEventListener(
      "input",
      handleRangeInput,
    );

    rangeEl.removeEventListener(
      "pointerdown",
      handleRangePointerDown,
    );

    minInputEl.removeEventListener(
      "change",
      handleMinInput,
    );

    maxInputEl.removeEventListener(
      "change",
      handleMaxInput,
    );

    if (
      previewResizeObserver
    ) {
      previewResizeObserver.disconnect();
    }

    emitChange.cancel();

    root.remove();
  }


  
  function refreshI18nLabels() {
    const fewer = root.querySelector(".sbdc-edge-fewer");
    const more = root.querySelector(".sbdc-edge-more");
    const minL = root.querySelector(".sbdc-limits-row .sbdc-limit-field:first-child .sbdc-limit-label");
    const maxL = root.querySelector(".sbdc-limits-row .sbdc-limit-field:last-child .sbdc-limit-label");
    const prev = root.querySelector(".sbdc-preview-label");
    const range = root.querySelector(".sbdc-range");
    if (fewer) fewer.textContent = t("Fewer blocks");
    if (more) more.textContent = t("More blocks");
    if (minL) minL.textContent = t("Min blocks");
    if (maxL) maxL.textContent = t("Max blocks");
    if (prev) prev.textContent = t("Preview");
    if (range) range.setAttribute("aria-label", t("Status bar density"));
  }
  if (typeof window !== "undefined") {
    window.addEventListener("ug:languagechange", refreshI18nLabels);
  }

return {
    element: root,
    getConfig: currentConfig,
    setConfig,
    setPreviewWidth,
    destroy,
  };
}


export default createStatusBarDensityControl;