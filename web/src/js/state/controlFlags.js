/**
 * Optimistic local-state mutation helpers for group/entity control flags
 * (check_enabled / notify_enabled / dnd_exempt).
 *
 * These mutate the cached grouped payload in place so the UI can repaint
 * immediately, without waiting for a full tree refetch. Each apply call
 * returns a rollback list that can undo the mutation if the backend
 * request fails.
 */

const CONTROLLABLE_FIELDS = new Set(["check_enabled", "notify_enabled", "dnd_exempt"]);

/**
 * Apply a control flag to a group or entity within `grouped`, recording
 * enough info to roll back on failure.
 *
 * @param {Array} grouped - cached grouped payload (mutated in place)
 * @param {"group"|"entity"} scope
 * @param {string|number} id
 * @param {string} field - one of CONTROLLABLE_FIELDS
 * @param {boolean} enabled
 * @param {Array<string|number>} [groupMemberIds]
 * @returns {Array<{target: object, field: string, value: any}>} rollback list
 */
export function applyLocalControlFlag(grouped, scope, id, field, enabled, groupMemberIds = []) {
  if (!CONTROLLABLE_FIELDS.has(field)) return [];

  const sid = String(id);
  const memberSet = new Set((groupMemberIds || []).map(String));
  const rollback = [];

  const record = (target) => {
    rollback.push({ target, field, value: target[field] });
    target[field] = enabled;
  };

  for (const entry of grouped) {
    const g = entry.group || {};

    if (scope === "group" && String(g.id) === sid) {
      record(g);
    }

    for (const row of entry.items || []) {
      const item = row?.item ?? row;
      if (!item) continue;

      const eid = item.id != null ? String(item.id) : "";
      const hitEntity = scope === "entity" && eid === sid;
      const hitGroup = scope === "group" && (String(g.id) === sid || memberSet.has(eid));

      if (hitEntity || hitGroup) {
        record(item);
        if (row.d) record(row.d);
      }
    }
  }

  return rollback;
}

/** Undo a rollback list produced by applyLocalControlFlag. */
export function rollbackLocalControlFlag(changes) {
  for (const change of changes || []) {
    change.target[change.field] = change.value;
  }
}
