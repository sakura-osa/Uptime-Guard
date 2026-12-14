/**
 * Icons for toolbar buttons. A button holds <span data-ug-icon="pin"></span>; mountIcons() fills it from icons.js,
 * so a page never carries its own copy of an icon's SVG. Shared by every page that has toolbar icons.
 */
import {
  iconAggregated,
  iconChevronDown,
  iconCollapseAll,
  iconCompact,
  iconExpandAll,
  iconFlat,
  iconGrouped,
  iconPin,
  iconRelaxed,
} from "./icons.js";

export const TOOLBAR_ICONS = Object.freeze({
  "mode-relaxed": () => iconRelaxed(16),
  "mode-compact": () => iconCompact(16),
  "mode-aggregate": () => iconAggregated(16),
  "layout-grouped": () => iconGrouped(16),
  "layout-flat": () => iconFlat(16),
  "expand-all": () => iconExpandAll(16),
  "collapse-all": () => iconCollapseAll(16),
  "chevron-down": () => iconChevronDown(12),
  pin: () => iconPin(14),
});

/** Fill the [data-ug-icon] placeholders below `root` (default: the document). Idempotent. */
export function mountIcons(root = typeof document !== "undefined" ? document : null) {
  if (!root) return;
  root.querySelectorAll("[data-ug-icon]").forEach((el) => {
    const render = TOOLBAR_ICONS[el.getAttribute("data-ug-icon")];
    if (!render || el.dataset.ugIconReady === "1") return;
    el.innerHTML = render();
    el.dataset.ugIconReady = "1";
  });
}
