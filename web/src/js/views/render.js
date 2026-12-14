/**
 * render.js
 * Top-level view dispatcher.
 * Chooses CardView or AggregateView based on mode.
 */

import { renderCardView } from "./CardView.js";
import { renderAggregateView } from "./AggregateView.js";
import { renderFlatView } from "./FlatView.js";
import { createErrorMessage } from "../components/Loading.js";

/**
 * Apply outer layout class for #app (single column for all modes).
 * DOM side-effect — call once after choosing mode.
 * @param {Element|null} appEl
 */
export function setSingleLayout(appEl) {
  if (!appEl) return;
  appEl.classList.remove(
    "grid-cols-1",
    "md:grid-cols-2",
    "lg:grid-cols-3",
    "xl:grid-cols-4"
  );
  appEl.classList.add("grid-cols-1");
}

/**
 * @param {Array} grouped
 * @param {{
 *   mode: string,
 *   groupingMode?: "grouped"|"flat",
 *   svrConfig: object,
 *   isGroupExpanded: Function,
 *   registerStatusBar: Function,
 * }} ctx
 * @returns {{ html: string, renderedNames: string[] }}
 */
export function renderMainView(grouped, ctx) {
  if (!grouped || !grouped.length) {
    return {
      html: createErrorMessage("Error! No groups to display."),
      renderedNames: [],
    };
  }

  if (ctx.groupingMode === "flat") {
    return renderFlatView(grouped, ctx);
  }

  if (ctx.mode === "aggregate") {
    return renderAggregateView(grouped, ctx);
  }
  return renderCardView(grouped, ctx);
}

export { createErrorMessage };
