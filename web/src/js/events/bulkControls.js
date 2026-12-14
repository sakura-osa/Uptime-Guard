import { applyLocalControlFlag, rollbackLocalControlFlag } from "../state/controlFlags.js";
import { isFilterActive } from "../utils/dashboardFilter.js";
import { loadFilteredEntityIds } from "../utils/filteredTargets.js";
import { t, N_ } from "../i18n.js";

const FIELD_BY_ACTION = { MUTE: "notify_enabled", PAUSE: "check_enabled" };

const MESSAGES = {
  MUTE: { true: N_("All notifications unmuted"), false: N_("All notifications muted") },
  PAUSE: { true: N_("All checks resumed"), false: N_("All checks paused") },
};

const FILTERED_MESSAGES = {
  MUTE: { true: N_("Notifications unmuted for filtered targets"), false: N_("Notifications muted for filtered targets") },
  PAUSE: { true: N_("Checks resumed for filtered targets"), false: N_("Checks paused for filtered targets") },
};

/**
 * Creates the "pause/resume all" and "mute/unmute all" action.
 *
 * Scope:
 * - No active filter (or filter status === "all"): unchanged — applied
 *   to every group (and its members) via the bulk group controls
 *   endpoint.
 * - An active, non-"all" filter: scoped to just the currently filtered
 *   targets, read from the "statsMonitorOrder" localStorage list (see
 *   utils/filteredTargets.js). There is no bulk *entity* controls
 *   endpoint (only bulk *group*), so each filtered target is persisted
 *   with its own request; failures are tracked per-target so a single
 *   flaky request doesn't roll back the whole batch.
 *
 * @param {object} deps
 * @param {() => Array} deps.getGrouped - returns the current lastGrouped array
 * @param {() => object} deps.getGroupService - accessor, since app.js
 *   rebuilds groupService when the API base changes
 * @param {() => object} deps.getEntityService - accessor, same reason
 * @param {object} deps.store - for store.getDashboardFilter()
 * @param {() => void} deps.repaint - re-render after mutating grouped data
 * @param {(msg: string, type?: string) => void} deps.toast
 * @returns {(action: "PAUSE"|"MUTE", value: boolean) => Promise<void>}
 */
export function createBulkControlAction({
  getGrouped,
  getGroupService,
  getEntityService,
  store,
  repaint,
  toast,
}) {
  return async function applyBulkChange(action, value) {
    const grouped = getGrouped();
    const field = FIELD_BY_ACTION[action];
    if (!field) return;

    const filterActive = isFilterActive(store?.getDashboardFilter?.());

    if (filterActive) {
      const filteredIds = loadFilteredEntityIds();
      if (!filteredIds.length) {
        toast(t("No targets match the current filter"), "info");
        return;
      }
      await applyToFilteredTargets({
        grouped,
        filteredIds,
        field,
        value,
        action,
        getEntityService,
        repaint,
        toast,
      });
      return;
    }

    await applyToAllGroups({ grouped, field, value, action, getGroupService, repaint, toast });
  };
}

async function applyToAllGroups({ grouped, field, value, action, getGroupService, repaint, toast }) {
  const ids = grouped
    .map((entry) => entry.group?.id)
    .filter((id) => id != null)
    .map(String);

  // 1. Optimistic update across every group + its members
  const rollback = [];
  for (const entry of grouped) {
    const groupId = entry.group?.id;
    if (groupId == null) continue;

    const memberIds = (entry.items || [])
      .map((row) => row?.item?.id ?? row?.id)
      .filter((id) => id != null)
      .map(String);

    rollback.push(...applyLocalControlFlag(grouped, "group", groupId, field, value, memberIds));
  }

  // 2. Repaint immediately
  repaint();

  try {
    // 3. Persist to backend
    await getGroupService().setAllControls(ids, { [field]: value });
    toast(t(MESSAGES[action][String(value)]), "success");
  } catch (err) {
    // 4. Roll back local state only, then repaint
    rollbackLocalControlFlag(rollback);
    repaint();
    toast(err?.message || t("Failed to update controls"), "error");
  }
}

async function applyToFilteredTargets({
  grouped,
  filteredIds,
  field,
  value,
  action,
  getEntityService,
  repaint,
  toast,
}) {
  // 1. Optimistic update, tracked per-id so a partial failure below can
  // roll back only the targets that actually failed.
  const rollbackById = new Map();
  for (const id of filteredIds) {
    rollbackById.set(id, applyLocalControlFlag(grouped, "entity", id, field, value));
  }

  // 2. Repaint immediately
  repaint();

  // 3. Persist to backend — one request per target (no bulk entity
  // endpoint exists). allSettled so one bad target doesn't abort the rest.
  const entityService = getEntityService();
  const results = await Promise.allSettled(
    filteredIds.map((id) => entityService.setControls(id, { [field]: value }))
  );

  const failedIds = filteredIds.filter((_, i) => results[i].status === "rejected");

  if (!failedIds.length) {
    toast(t(FILTERED_MESSAGES[action][String(value)]), "success");
    return;
  }

  // 4. Roll back only the failed targets, then repaint
  for (const id of failedIds) {
    rollbackLocalControlFlag(rollbackById.get(id) || []);
  }
  repaint();

  toast(
    failedIds.length === filteredIds.length
      ? t("Failed to update controls")
      : t("Updated {{done}}/{{total}} targets — {{failed}} failed", {
          done: filteredIds.length - failedIds.length,
          total: filteredIds.length,
          failed: failedIds.length,
        }),
    "error"
  );
}
