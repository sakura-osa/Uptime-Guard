/**
 * Display-level check / notify state.
 *
 * - paused  ⇔ check_enabled === false
 * - user muted ⇔ notify_enabled === false
 * - DND suppressed ⇔ in_dnd && !dnd_exempt (entity or group)
 * - display muted ⇔ user muted OR DND suppressed
 */

export function coerceEnabled(value, defaultTrue = true) {
  if (value === undefined || value === null || value === "") {
    return defaultTrue;
  }
  if (value === true || value === 1 || value === "1" || value === "true") {
    return true;
  }
  if (value === false || value === 0 || value === "0" || value === "false") {
    return false;
  }
  return defaultTrue;
}

export function isDndActive(ctx = {}) {
  return !!(ctx.inDnd || ctx.in_dnd || ctx.dndUiActive || ctx.do_not_disturb);
}

/** Entity or inherited group exemption */
export function isDndExempt(item = {}) {
  return (
    coerceEnabled(item.dnd_exempt, false) ||
    coerceEnabled(item.group_dnd_exempt, false)
  );
}

/** True when global DND is silencing this target (not exempt). */
export function isDndSuppressed(item, ctx = {}) {
  if (!isDndActive(ctx)) return false;
  return !isDndExempt(item);
}

export function isDisplayMuted(item, ctx = {}, _d = null) {
  if (!coerceEnabled(item?.notify_enabled, true)) return true;
  return isDndSuppressed(item, ctx);
}

export function isDisplayPaused(item) {
  return !coerceEnabled(item?.check_enabled, true);
}

export function countNotifyDisplay(grouped, ctx = {}) {
  let notifyOn = 0;
  let notifyMuted = 0;
  for (const entry of grouped || []) {
    for (const row of entry.items || []) {
      const item = row?.item ?? row;
      // inherit group exempt onto item for counting
      const g = entry.group || {};
      const merged = {
        ...item,
        group_dnd_exempt: item.group_dnd_exempt ?? g.dnd_exempt,
      };
      if (isDisplayMuted(merged, ctx)) notifyMuted += 1;
      else notifyOn += 1;
    }
  }
  return { notifyOn, notifyMuted };
}
