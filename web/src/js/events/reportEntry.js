/**
 * Delegated click handling for the report icons rendered in
 * AggregateRow.js / EntityCard.js (target name corner cluster).
 *
 * Uses `data-action` so it's already excluded from dragDrop.js's
 * drag-start guard and groupExpand.js's row-toggle guard — same
 * convention as the quick-edit buttons, no changes needed there.
 */

import { lazyModule } from "../utils/lazyModule.js";
import { t } from "../i18n.js";

/**
 * @param {object} opts
 * @param {Element} opts.root
 * @param {ReturnType<import('../reports/reportsData.js').createReportsData>} opts.reportsData
 * @param {() => string[]} opts.getEntityOrder - e.g. () => store.getCardOrder()
 * @param {(entityId: number) => string} [opts.buildFullReportUrl]
 * @param {(entityId: number) => string} [opts.getEntityName] - for the modal header;
 *   optional, falls back to "Target #<id>" if omitted
 * @param {(msg: string, type?: string) => void} [opts.toast] - reports a failed lazy load
 */
export function bindReportEntry({
  root,
  reportsData,
  getEntityOrder,
  buildFullReportUrl,
  getEntityName,
  getEntityCheckType,
  getEntityInterval,
  toast,
}) {
  if (!root || !reportsData) return () => {};

  // The reports UI (charts, tooltips, modal shell) is only needed once a report
  // icon is clicked, so it is loaded on demand and prefetched when the page is idle.
  const shell = lazyModule(() => import("../reports/reportsModalShell.js"), {
    onError: () => toast?.(t("Could not load this feature. Reload the page and try again."), "error"),
  });
  shell.prefetch();

  let modalPromise = null;
  function getModal() {
    if (!modalPromise) {
      const attempt = shell.load().then(({ createReportsModal }) =>
        createReportsModal({ reportsData, getEntityOrder, buildFullReportUrl, getEntityName, getEntityCheckType, getEntityInterval })
      );
      modalPromise = attempt;
      attempt.catch(() => {
        if (modalPromise === attempt) modalPromise = null; // allow a retry after a failed load
      });
    }
    return modalPromise;
  }

  function onClick(e) {
    const btn = e.target.closest('[data-action="open-report-entity"]');
    if (!btn || !root.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();

    const id = Number(btn.dataset.entityId);
    if (!Number.isFinite(id)) return;

    // A failed load is already reported through onError; errors thrown by open() itself surface in the console.
    getModal().then(
      (modal) => modal.open(id, getEntityName?.(id) || "", getEntityCheckType?.(id) || ""),
      () => {}
    );
  }

  root.addEventListener("click", onClick);

  return function unbind() {
    root.removeEventListener("click", onClick);
  };
}
