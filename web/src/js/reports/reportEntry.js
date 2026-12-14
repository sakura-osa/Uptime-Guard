/**
 * Delegated click handling for the report icons rendered in
 * AggregateRow.js / EntityCard.js (target name corner cluster).
 *
 * Uses `data-action` so it's already excluded from dragDrop.js's
 * drag-start guard and groupExpand.js's row-toggle guard — same
 * convention as the quick-edit buttons, no changes needed there.
 */

import { createReportsModal } from "../reports/reportsModalShell.js";

/**
 * @param {object} opts
 * @param {Element} opts.root
 * @param {ReturnType<import('../reports/reportsData.js').createReportsData>} opts.reportsData
 * @param {() => string[]} opts.getEntityOrder - e.g. () => store.getCardOrder()
 * @param {(entityId: number) => string} [opts.buildFullReportUrl]
 * @param {(entityId: number) => string} [opts.getEntityName] - for the modal header;
 *   optional, falls back to "Target #<id>" if omitted
 * @param {(entityId: number) => string} [opts.getEntityUrl] - shown under the
 *   name in the modal header; omitted just hides that row
 * @param {(entityId: number) => string} [opts.getEntityTags] - raw tag string,
 *   rendered as chips; omitted just hides them
 */
export function bindReportEntry({
  root,
  reportsData,
  getEntityOrder,
  buildFullReportUrl,
  getEntityName,
  getEntityCheckType,
  getEntityInterval,
  getEntityUrl,
  getEntityTags,
}) {
  if (!root || !reportsData) return () => {};

  const modal = createReportsModal({
    reportsData,
    getEntityOrder,
    buildFullReportUrl,
    getEntityName,
    getEntityCheckType,
    getEntityInterval,
    getEntityUrl,
    getEntityTags,
  });

  function onClick(e) {
    const btn = e.target.closest('[data-action="open-report-entity"]');
    if (!btn || !root.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();

    const id = Number(btn.dataset.entityId);
    if (!Number.isFinite(id)) return;

    modal.open(id, getEntityName?.(id) || "", getEntityCheckType?.(id) || "");
  }

  root.addEventListener("click", onClick);

  return function unbind() {
    root.removeEventListener("click", onClick);
  };
}
