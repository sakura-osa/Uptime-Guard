/**
 * Event delegation for check / notify control toggles.
 * Always PATCHes backend check_enabled / notify_enabled.
 * Optimistic local tree update + single re-render (no client DND exempt set).
 */

import { ENTITY_CONTROLS } from "../config/constants.js";

import { t } from "../i18n.js";
function cssAttrEscape(id) {
  return String(id).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function collectGroupMemberIds(root, groupId) {
  const gid = cssAttrEscape(groupId);
  const ids = [];
  root
    .querySelectorAll(
      `[data-group-body="${gid}"] [data-entity-id], [data-group-body-wrap="${gid}"] [data-entity-id], [data-entity-id][data-group-body="${gid}"]`
    )
    .forEach((row) => {
      const eid = row.getAttribute("data-entity-id");
      if (eid) ids.push(eid);
    });
  root.querySelectorAll(`[data-group-body="${gid}"][data-entity-id]`).forEach((row) => {
    const eid = row.getAttribute("data-entity-id");
    if (eid) ids.push(eid);
  });
  return [...new Set(ids)];
}

export function bindControlToggles({
  root,
  entityService,
  groupService = null,
  toast = () => {},
  reload = null,
  store = null,
  onControlsUpdated = null,
}) {
  if (!root) return () => {};

  /** @type {Set<string>} */
  const inFlight = new Set();

  async function onClick(e) {
    const btn = e.target.closest("[data-action^='toggle-']");
    if (!btn || !root.contains(btn)) return;

    const action = btn.getAttribute("data-action");
    const id = btn.getAttribute("data-id");
    const scope = btn.getAttribute("data-scope") || "entity";
    if (!id) return;

    let field = btn.getAttribute("data-field");
    if (!field) {
      if (action === "toggle-check-enabled" || action === "toggle-check-paused") {
        field = ENTITY_CONTROLS.CHECK_ENABLED;
      } else if (
        action === "toggle-notify-enabled" ||
        action === "toggle-notify-mute"
      ) {
        field = ENTITY_CONTROLS.NOTIFY_ENABLED;
      }
    }
    if (!field) return;

    e.preventDefault();
    e.stopPropagation();

    const flightKey = `${scope}:${id}:${field}`;
    if (inFlight.has(flightKey)) return;
    inFlight.add(flightKey);

    const wasNegative = btn.getAttribute("data-on") === "1";
    const nextNegative = !wasNegative;
    const nextEnabled = !nextNegative;

    const memberIds = scope === "group" ? collectGroupMemberIds(root, id) : [];

    // Optimistic: write intended flags into cached tree + one paint
    paintLocal(scope, id, field, nextEnabled, memberIds);

    const body = { [field]: nextEnabled };
    const svc = scope === "group" ? groupService : entityService;

    if (!svc?.setControls) {
      paintLocal(scope, id, field, !nextEnabled, memberIds);
      inFlight.delete(flightKey);
      toast(t("Controls not available on server yet"), "error");
      return;
    }

    try {
      const serverData = await svc.setControls(id, body);

      toast(
        nextNegative
          ? field === ENTITY_CONTROLS.CHECK_ENABLED
            ? scope === "group"
              ? t("Group checks paused")
              : t("Checks paused")
            : scope === "group"
              ? t("Group notifications muted")
              : t("Notifications muted")
          : field === ENTITY_CONTROLS.CHECK_ENABLED
            ? scope === "group"
              ? t("Group checks resumed")
              : t("Checks resumed")
            : scope === "group"
              ? t("Group notifications unmuted")
              : t("Notifications unmuted"),
        "success"
      );
      // Backend is authoritative. Pass the successful response through the
      // existing local-update path so callers can reconcile control fields
      // without rebuilding the dashboard.
      if (typeof onControlsUpdated === "function") {
        try {
          onControlsUpdated({
            scope,
            id,
            field,
            enabled: nextEnabled,
            memberIds,
            serverData,
            source: "backend",
          });
        } catch (err) {
          console.warn("[controls] backend reconciliation failed", err);
        }
      }
    } catch (err) {
      paintLocal(scope, id, field, !nextEnabled, memberIds);
      if (err?.controlsUnavailable) {
        toast(t("Controls not available on server yet"), "error");
      } else {
        toast(err?.message || t("Failed to update controls"), "error");
      }
    } finally {
      inFlight.delete(flightKey);
    }
  }

  function paintLocal(scope, id, field, enabled, memberIds) {
    if (typeof onControlsUpdated !== "function") return;
    try {
      onControlsUpdated({ scope, id, field, enabled, memberIds });
    } catch (err) {
      console.warn("[controls] onControlsUpdated failed", err);
    }
  }

  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}
