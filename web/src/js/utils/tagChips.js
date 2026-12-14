/**
 * tagChips.js
 */

import { escapeHTML } from "./html.js";

/**
 * Render clickable tag chips from a raw comma/semicolon separated tags
 * string (group.tags or entity.tags).
 *
 * Each chip is a `<button data-action="filter-by-tag" data-tag="...">` —
 * clicking it narrows the dashboard filter to that tag (see
 * events/dashboardFilterBind.js's delegated click handler and
 * state/store.js's setDashboardFilter's `tag` field). Using a `<button>`
 * with `data-action` means it's already excluded from dragDrop.js's
 * drag-start guard and groupExpand.js's row-toggle guard — same
 * convention as the quick-edit buttons, no changes needed there.
 *
 * When there are more tags than `max`, the remaining ones collapse into
 * a "+N" badge. Hovering the badge swaps the collapsed view for ALL
 * tags (visible + hidden) in one row, anchored to the SAME right edge
 * the collapsed content already occupied and growing only leftward —
 * so it never runs off the right edge of the screen regardless of tag
 * count (an earlier version anchored the popout to grow rightward from
 * the badge, which could push it off-screen for rows near the right
 * edge). Moving the mouse away collapses it back. Every chip in the
 * expanded row is a real filter-by-tag button, not tooltip text, and
 * since tag-chip clicks are handled by a delegated listener (see
 * events/dashboardFilterBind.js), these only-shown-on-hover buttons work
 * without any extra JS wiring — the delegation matches by selector at
 * click time, not at render time.
 *
 * @param {string} tags - raw comma/semicolon separated tag string
 * @param {number} [max] - max visible chips before collapsing into "+N"
 * @param {string} [activeTag] - currently active tag filter, for highlighting
 * @returns {string}
 */
export function renderTagChips(tags, max = 2, activeTag = "") {
  if (!tags || !String(tags).trim()) return "";

  const items = String(tags)
    .split(/[,;]/)
    .map((t) => t.trim())
    .filter(Boolean);

  const visible = items.slice(0, max);
  const hidden = items.slice(max);
  const active = String(activeTag || "").trim().toLowerCase();

  const chip = (t) => {
    const isActive = active && t.toLowerCase() === active;
    return `
      <button
        type="button"
        data-action="filter-by-tag"
        data-tag="${escapeHTML(t)}"
        class="badge badge-sm whitespace-nowrap shrink-0 transition-colors ${isActive
        ? "badge-primary"
        : "badge-ghost hover:badge-primary"
      }"
      >${escapeHTML(t)}</button>
    `;
  };

  const badges = visible.map(chip).join(" ");

  if (!hidden.length) return badges;

  // Full list shown on hover — includes the already-visible tags too, so
  // the expanded row reads as one complete, contiguous set rather than
  // "visible tags + a second cluster of new ones".
  const allChips = items.map(chip).join(" ");

  return `
    <span class="group/moretags relative inline-flex items-center">
      <!--
        Collapsed state (default). Uses "invisible" rather than "hidden"
        on hover so this span keeps its layout box/width — the expanded
        overlay below anchors with "right-0" against THIS box, so its
        right edge has to stay put for the anchor to line up correctly.
      -->
      <span class="flex gap-1 items-center group-hover/moretags:invisible">
        ${badges}
        <span
          class="cursor-pointer badge badge-soft badge-info badge-sm cursor-default select-none"
        >+${hidden.length}</span>
      </span>

      <!--
        Expanded state: anchored to the right edge of the collapsed box
        above (same right edge, never moves), growing only leftward via
        normal right-to-left layout of an absolutely positioned block —
        so it can never push past the right edge of the screen no matter
        how many tags there are.
      -->
      <span
        class="cursor-pointer hidden group-hover/moretags:flex absolute right-0 top-1/2 -translate-y-1/2
               gap-1 flex-nowrap items-center
               bg-base-100 shadow-md border border-base-content/10
               rounded-md px-1.5 py-1 z-[95] whitespace-nowrap"
      >${allChips}</span>
    </span>
  `;
}
