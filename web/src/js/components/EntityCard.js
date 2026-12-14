/**
 * Entity card for relaxed / compact modes.
 *
 * Builds data + controls, then delegates layout to EntitySurface
 * (shared with aggregate-mobile).
 */

import { formatShanghaiTime, getTimeSpanLabel } from "../utils/time.js";
import { calcUptime, getDotStatus, getLatest } from "../services/dataService.js";
import { renderStatusDot } from "../utils/statusDot.js";
import { buildBlockDetailTooltip } from "../utils/blockDetails.js";
import { readControls, renderControlToggles } from "./ControlToggles.js";
import { getAppConfig } from "../config/appConfig.js";
import { buildProxyDetailLine } from "../utils/proxyInfo.js";
import { resolveTargetIcon } from "../utils/icons.js";
import { renderEntitySurface } from "./EntitySurface.js";

/**
 * @param {{ item: object, d: object }} entry
 * @param {{
 *   isCompact: boolean,
 *   registerStatusBar: (blocks: Array, compact: boolean) => string,
 * }} ctx
 * @returns {{ html: string, key: string }}
 */
export function renderEntityCard(entry, ctx) {
  const { item, d } = entry;
  const {
    isCompact,
    registerStatusBar,
    groupId,
    activeTag = "",
    inDnd = false,
    globalCheckOff = false,
    timespanHours = 6,
  } = ctx;

  const u = item.url;
  const blocks = d.blocks || [];
  const uptime = calcUptime(blocks);
  const latest = getLatest(blocks);

  const lastChecked = latest?.time
    ? formatShanghaiTime(latest.time)
    : "No data";

  const name = item.name || d.name || u;
  const desc = item.description || d.description || "";
  const tags = item.tags || "";

  const entityId = item.id ?? item.entity_id ?? null;
  const key = entityId != null ? `entity-${entityId}` : name;

  const showStatusBar =
    !isCompact || getAppConfig().compact_show_statusbar !== false;

  // Always register so store ids stay stable even if the bar is hidden.
  const id = registerStatusBar(blocks, isCompact);
  const timeSpan = getTimeSpanLabel(timespanHours);

  const check_type = d?.check_type || item.check_type;
  const detailTooltip = [
    buildBlockDetailTooltip(check_type, latest),
    buildProxyDetailLine(item, check_type),
  ]
    .filter(Boolean)
    .join("\n");

  const controlSrc = {
    id: entityId,
    check_enabled:
      item.check_enabled !== undefined
        ? item.check_enabled
        : d?.check_enabled !== undefined
          ? d.check_enabled
          : true,
    notify_enabled:
      item.notify_enabled !== undefined
        ? item.notify_enabled
        : d?.notify_enabled !== undefined
          ? d.notify_enabled
          : true,
    dnd_exempt: !!item.dnd_exempt,
  };

  const controls =
    entityId != null ? readControls(controlSrc, "entity") : null;

  const controlsHtml = controls
    ? renderControlToggles({
      id: entityId,
      scope: "entity",
      check_enabled: controls.check_enabled,
      notify_enabled: controls.notify_enabled,
      dnd_exempt: controls.dnd_exempt,
      size: "sm",
      inDnd,
      globalNotifyOff: inDnd && !controls.dnd_exempt,
      globalCheckOff,
      globalNotifyReason:
        "Global DND — suppressed (set DND exempt in Admin to allow alerts)",
      globalCheckReason:
        "Global maintenance — UI shows paused; target check setting unchanged",
    })
    : "";

  const cfgUi = getAppConfig();
  const showTargetIcon = cfgUi.show_target_icon !== false;
  const iconUrl = showTargetIcon
    ? resolveTargetIcon(item, check_type)
    : "";

  const html = renderEntitySurface({
    key,
    entityId,
    groupId,
    name,
    url: u,
    desc,
    tags,
    activeTag,
    uptime,
    statusDotHtml: renderStatusDot(getDotStatus(blocks)),
    iconUrl,
    showTargetIcon,
    detailTooltip,
    controlsHtml,
    statusBarId: id,
    timeSpan,
    lastChecked,
    showLastChecked: !isCompact,
    showTags: !isCompact,
    showDescription: !isCompact,
    showTypeBadge: false,
    showStatusBar,
    latencyHtml: null,
    variant: isCompact ? "compact" : "relaxed",
  });

  return { html, key };
}
