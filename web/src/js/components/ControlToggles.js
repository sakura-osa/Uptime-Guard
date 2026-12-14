/**
 * Shared check / notify control toggles (AggregateRow, GroupHeader, EntityCard).
 *
 * Mute visuals:
 *   unmuted     — notify on, not DND-suppressed
 *   user-muted  — notify_enabled === false (btn-warning)
 *   dnd-muted   — in_dnd && !dnd_exempt (distinct style; DB notify_enabled may still be true)
 *   mixed       — group members disagree; drawn as a ring OVERLAY on whichever
 *                 of the above states the aggregate reflects (see notifyMixed
 *                 below) — never its own separate state. Letting "mixed" pick
 *                 the state directly (as an earlier version of this file did)
 *                 loses DND-awareness: a group whose members disagree on
 *                 notify_enabled, but where none are DND-exempt, would show
 *                 the "not muted" icon even though every member is currently
 *                 suppressed by the active DND window. The same issue applies
 *                 symmetrically to mixedCheck vs. global maintenance below.
 */

import { escapeHTML } from "../utils/html.js";
import { t } from "../i18n.js";
import { ENTITY_CONTROLS } from "../config/constants.js";
import {
  iconMuteOn,
  iconMuteOff,
  iconDndMute,
  iconPauseOn,
  iconPauseOff,
  iconRecheck,
} from "../utils/icons.js";

export function readControls(src = {}, scope = "entity") {
  const checkEnabled =
    src.check_enabled !== undefined && src.check_enabled !== null
      ? !!src.check_enabled
      : src[ENTITY_CONTROLS.CHECK_ENABLED] !== undefined
        ? !!src[ENTITY_CONTROLS.CHECK_ENABLED]
        : true;
  const notifyEnabled =
    src.notify_enabled !== undefined && src.notify_enabled !== null
      ? !!src.notify_enabled
      : src[ENTITY_CONTROLS.NOTIFY_ENABLED] !== undefined
        ? !!src[ENTITY_CONTROLS.NOTIFY_ENABLED]
        : true;
  return {
    id: src.id ?? src.entity_id ?? null,
    scope,
    check_enabled: checkEnabled,
    notify_enabled: notifyEnabled,
    dnd_exempt: !!(src.dnd_exempt || src.group_dnd_exempt),
    check_paused: !checkEnabled,
    notify_mute: !notifyEnabled,
  };
}

/**
 * @param {object} group
 * @param {Array} items
 * @param {{ inDnd?: boolean }} [opts]
 */
export function detectGroupMixedControls(group, items = [], opts = {}) {
  const entities = (items || [])
    .map((entry) => entry?.item ?? entry)
    .filter((e) => e && (e.id != null || e.entity_id != null || e.url != null));

  const gCheck = group?.check_enabled !== false && group?.check_enabled !== 0;
  const gNotify = group?.notify_enabled !== false && group?.notify_enabled !== 0;
  const gExempt = !!group?.dnd_exempt;

  if (!entities.length) {
    return {
      mixedCheck: false,
      mixedNotify: false,
      mixedDnd: false,
      check_enabled: gCheck,
      notify_enabled: gNotify,
      dnd_exempt: gExempt,
    };
  }

  const checks = entities.map((ent) =>
    ent.check_enabled === undefined || ent.check_enabled === null
      ? true
      : !!ent.check_enabled
  );
  const notifies = entities.map((ent) =>
    ent.notify_enabled === undefined || ent.notify_enabled === null
      ? true
      : !!ent.notify_enabled
  );
  const exempts = entities.map(
    (ent) => !!(ent.dnd_exempt || ent.group_dnd_exempt || gExempt)
  );

  const allCheckOn = checks.every(Boolean);
  const allCheckOff = checks.every((c) => !c);
  const allNotifyOn = notifies.every(Boolean);
  const allNotifyOff = notifies.every((n) => !n);
  const allExempt = exempts.every(Boolean);
  const noneExempt = exempts.every((x) => !x);

  return {
    mixedCheck: !allCheckOn && !allCheckOff,
    mixedNotify: !allNotifyOn && !allNotifyOff,
    mixedDnd: opts.inDnd ? !allExempt && !noneExempt : false,
    check_enabled: allCheckOff ? false : allCheckOn ? true : gCheck,
    notify_enabled: allNotifyOff ? false : allNotifyOn ? true : gNotify,
    dnd_exempt: allExempt ? true : noneExempt ? false : gExempt,
  };
}

/**
 * @param {object} opts
 * @returns {string} HTML
 */
export function renderControlToggles({
  id,
  scope = "entity",
  check_enabled = true,
  notify_enabled = true,
  dnd_exempt = false,
  check_paused,
  notify_mute,
  mixedCheck = false,
  mixedNotify = false,
  mixedDnd = false,
  disabled = false,
  size = "sm",
  /** Global DND window active */
  inDnd = false,
  globalNotifyOff = false,
  globalCheckOff = false,
  globalNotifyReason = "",
  globalCheckReason = "",
} = {}) {
  if (id == null || id === "") return "";

  if (typeof check_paused === "boolean") check_enabled = !check_paused;
  if (typeof notify_mute === "boolean") notify_enabled = !notify_mute;

  const storedPaused = !check_enabled;
  const storedMuted = !notify_enabled;
  const exempt = !!dnd_exempt;

  // Real, authoritative states — computed ONLY from the aggregated
  // check_enabled / notify_enabled / dnd_exempt / global flags. mixedCheck
  // / mixedNotify / mixedDnd never change WHICH state applies, only
  // whether a "some targets differ" ring gets drawn on top of it (below).
  //
  // A group whose members disagree on dnd_exempt itself (mixedDnd) can't
  // be shown as "exempt" just because the aggregate dnd_exempt fallback
  // happens to say so — if even one member isn't exempt, that member IS
  // being suppressed right now, so the group must show as dnd-muted
  // (with the mixed ring making clear it's not uniform across members).
  // Only a group where EVERY member is exempt should ever show normal.
  const dndSuppressed = !!inDnd && (!exempt || mixedDnd);

  // const notifyState = storedMuted
  //   ? "user-muted"
  //   : dndSuppressed
  //     ? "dnd-muted"
  //     : "normal";
  const notifyState = dndSuppressed
    ? "dnd-muted"
    : storedMuted
      ? "user-muted"
      : "normal";

  const checkState = globalCheckOff
    ? "global-paused"
    : storedPaused
      ? "paused"
      : "normal";

  const notifyMixed = mixedNotify || mixedDnd;
  const checkMixed = mixedCheck;

  const muteLockedByDnd = notifyState === "dnd-muted";
  const paused = checkState !== "normal";

  const sz = size === "md" ? "btn-sm" : "btn-xs";
  const dis =
    disabled || globalCheckOff
      ? "btn-disabled pointer-events-none opacity-40"
      : "";
  const muteDis =
    disabled || muteLockedByDnd
      ? "btn-disabled pointer-events-none opacity-50 cursor-not-allowed"
      : "";
  const idAttr = escapeHTML(String(id));
  const scopeAttr = escapeHTML(scope);

  // Contrast note: `ring` + `ring-offset` (not `outline` with a negative
  // offset) is deliberate — the offset leaves a visible gap of the page
  // background color between the button and the ring, so the ring reads
  // clearly regardless of the button's own color (btn-warning/-secondary/
  // -info/-ghost) or which theme (light/dark) is active. ring-offset-base-100
  // tracks daisyUI's page-background token, so the gap itself adapts too.
  const mixedRing = "ring-1 ring-offset-1 ring-offset-base-100 ring-accent";

  let muteCls;
  let muteTitle;
  let muteIcon;
  let dataOn;

  switch (notifyState) {
    case "user-muted":
      muteCls = [
        "btn-warning",
        notifyMixed ? mixedRing : "",
      ]
        .filter(Boolean)
        .join(" ");
      muteTitle = notifyMixed
        ? t("Mixed notification settings — some targets are muted")
        : t("Notifications muted — click to unmute");
      muteIcon = iconMuteOn();
      dataOn = "1";
      break;

    case "dnd-muted":
      muteCls = [
        "btn-secondary border border-dashed border-secondary-content/50",
        notifyMixed ? mixedRing : "",
      ]
        .filter(Boolean)
        .join(" ");
      muteTitle = mixedDnd
        ? t("Mixed DND settings — some targets are suppressed")
        : t(globalNotifyReason || "Global DND — notifications suppressed. Mute locked; set DND exempt in Admin to allow alerts / unlock");
      muteIcon = iconDndMute();
      dataOn = "1";
      break;

    default:
      muteCls = [
        "btn-ghost border border-base-content/15",
        notifyMixed ? mixedRing : "",
      ]
        .filter(Boolean)
        .join(" ");
      muteTitle = notifyMixed
        ? t("Mixed notification settings — some targets are muted")
        : exempt && inDnd
          ? t("DND exempt — notifications allowed during global DND")
          : t("Mute notifications");
      muteIcon = iconMuteOff();
      dataOn = "0";
      break;
  }

  let pauseCls;
  let pauseTitle;
  let pauseIcon;

  switch (checkState) {
    case "global-paused":
      pauseCls = [
        "btn-info",
        checkMixed ? mixedRing : "",
      ]
        .filter(Boolean)
        .join(" ");
      pauseTitle = [
        t(globalCheckReason || "Global maintenance — checks skipped"),
        checkMixed ? t("(some targets differ)") : "",
      ]
        .filter(Boolean)
        .join(" ");
      pauseIcon = iconPauseOn();
      break;

    case "paused":
      pauseCls = [
        "btn-info",
        checkMixed ? mixedRing : "",
      ]
        .filter(Boolean)
        .join(" ");
      pauseTitle = [
        t("Checks paused — click to resume"),
        checkMixed ? t("(some targets differ)") : "",
      ]
        .filter(Boolean)
        .join(" ");
      pauseIcon = iconPauseOn();
      break;

    default:
      pauseCls = [
        "btn-ghost border border-base-content/15",
        checkMixed ? mixedRing : "",
      ]
        .filter(Boolean)
        .join(" ");
      pauseTitle = [
        t("Pause checks"),
        checkMixed ? t("(some targets differ)") : "",
      ]
        .filter(Boolean)
        .join(" ");
      pauseIcon = iconPauseOff();
      break;
  }

  const recheckTitle =
    scope === "group"
      ? t("Recheck group")
      : t("Recheck");

  return `
<span class="inline-flex items-center gap-1.5 shrink-0 isolate" data-controls="${scopeAttr}:${idAttr}">
  <button type="button"
    class="btn ${sz} btn-square shrink-0 p-0 tooltip tooltip-top ${muteCls} ${muteDis}"
    ${muteLockedByDnd ? "" : `data-action="toggle-notify-enabled"`}
    data-field="${ENTITY_CONTROLS.NOTIFY_ENABLED}"
    data-scope="${scopeAttr}"
    data-id="${idAttr}"
    data-on="${dataOn}"
    data-dnd-forced="${muteLockedByDnd ? "1" : "0"}"
    data-dnd-exempt="${exempt ? "1" : "0"}"
    data-global-off="${muteLockedByDnd ? "1" : "0"}"
    ${muteLockedByDnd ? "disabled aria-disabled=\"true\"" : ""}
    data-tip="${escapeHTML(muteTitle)}"
    aria-label="${escapeHTML(muteTitle)}">${muteIcon}</button>
  <button type="button"
    class="btn ${sz} btn-square shrink-0 p-0 tooltip tooltip-top ${pauseCls} ${dis}"
    data-action="toggle-check-enabled"
    data-field="${ENTITY_CONTROLS.CHECK_ENABLED}"
    data-scope="${scopeAttr}"
    data-id="${idAttr}"
    data-on="${paused ? "1" : "0"}"
    data-tip="${escapeHTML(pauseTitle)}"
    aria-label="${escapeHTML(pauseTitle)}">${pauseIcon}</button>
  <button type="button"
    class="btn ${sz} btn-square shrink-0 p-0 tooltip tooltip-top btn-ghost border border-base-content/15"
    data-action="recheck"
    data-scope="${scopeAttr}"
    data-id="${idAttr}"
    data-tip="${escapeHTML(recheckTitle)}"
    aria-label="${escapeHTML(recheckTitle)}">
    <span
      data-recheck-spin
      class="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
      style="transform-origin:50% 50%"
    >${iconRecheck()}</span>
  </button>
</span>`.trim();
}
