import { persistence } from "../state/persistence.js";

/**
 * Entity ids currently shown on the dashboard after filtering.
 *
 * Reads the same "statsMonitorOrder" localStorage list that
 * state/store.js's setCardOrder() persists after every
 * applyFilterAndRender() call (see filterPipeline.js) — i.e. the exact
 * post-filter render order, e.g. ["entity-44","entity-49","entity-50"].
 * Non-entity keys (a row with no entity id) are skipped rather than
 * throwing, since they can't map to a target id.
 *
 * @param {ReturnType<import('../state/persistence.js').createPersistence>} [persist]
 * @returns {number[]}
 */
export function loadFilteredEntityIds(persist = persistence) {
  const keys = persist.loadCardOrder();
  const ids = [];
  for (const key of keys) {
    const m = /^entity-(\d+)$/.exec(String(key));
    if (m) ids.push(Number(m[1]));
  }
  return ids;
}
