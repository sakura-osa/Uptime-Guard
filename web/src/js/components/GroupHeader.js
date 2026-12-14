import { resolveGroupIcon, iconEditSmall, iconMoreSmall } from "../utils/icons.js";
import { t } from "../i18n.js";
import { getAppConfig } from "../config/appConfig.js";
import { AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE } from "../config/constants.js";
/**
 * Group header for Aggregate collapse sections.
 * Uses shared column slots so controls/icon align with entity rows.
 */
import { escapeHTML } from "../utils/html.js";
import { renderTagChips } from "../utils/tagChips.js";
import {
  calcGroupUptime,
  getGroupDotStatus,
} from "../services/dataService.js";
import { renderStatusDot } from "../utils/statusDot.js";
import {
  renderControlToggles,
  detectGroupMixedControls,
} from "./ControlToggles.js";

/**
 * Group uptime uses solid daisyUI badge-* so it reads differently from
 * entity row pills (semi-transparent bg-success style).
 */
function uptimeBadgeClass2(uptime) {
  if (uptime >= 95) return "badge-success";
  if (uptime >= 80) return "badge-warning";
  return "badge-error";
}

/**
 * @param {object} group
 * @param {Array} items
 * @param {{ expanded?: boolean, clickable?: boolean, activeTag?: string }} [opts]
 */
export function renderGroupHeader(group, items, opts = {}) {
  const {
    expanded = true,
    clickable = true,
    globalNotifyOff = false,
    globalCheckOff = false,
    inDnd = false,
    dnd_exempt = false,
    activeTag = "",
    isFirst = false,
    isLast = false,
  } = opts;

  // console.log(opts.isFirst);
  // console.log(opts.isLast);

  const groupUptime = calcGroupUptime(items);
  const entityCount = items.length;
  const chevronRotate = expanded ? "rotate(90deg)" : "rotate(0deg)";
  const tagsHtml = renderTagChips(group.tags, 3, activeTag);
  const cfgUi = getAppConfig();
  const showGroupIcon = cfgUi.show_group_icon !== false;
  // const iconMuted = cfgUi.icon_muted !== false;
  const icon_url = showGroupIcon ? resolveGroupIcon(group) : "";
  const statusDotHtml = renderStatusDot(getGroupDotStatus(items), { group: true });
  const clickAttrs = clickable ? `role="button" tabindex="0"` : "";

  const mixed = detectGroupMixedControls(group, items, { inDnd });
  const controlsHtml =
    group?.id != null
      ? renderControlToggles({
        id: group.id,
        scope: "group",
        check_enabled: mixed.check_enabled,
        notify_enabled: mixed.notify_enabled,
        dnd_exempt: mixed.dnd_exempt ?? dnd_exempt,
        mixedCheck: mixed.mixedCheck,
        mixedNotify: mixed.mixedNotify,
        mixedDnd: mixed.mixedDnd,
        size: "sm",
        inDnd,
        globalNotifyOff: inDnd && !(mixed.dnd_exempt ?? dnd_exempt),
        globalCheckOff,
        globalNotifyReason: "Global DND — suppressed (Admin → DND exempt to allow alerts)",
        globalCheckReason: "Global maintenance — UI shows paused; settings unchanged",
      })
      : "";

  return `
    <div
      class="group-header ${(isFirst) ? "rounded-t-xl" : ""} ${(isLast && !expanded) ? "rounded-b-xl" : ""} dash-row grid items-center gap-x-1.5 gap-y-1 px-3 py-2
             cursor-pointer select-none bg-base-200 hover:bg-base-content/10 transition-colors
             border-b border-base-content/10"
      draggable="true"
      ${clickAttrs}
      data-group-id="${escapeHTML(String(group.id))}"
      data-group-key="${escapeHTML(String(group.id))}"
      data-group-is-last="${isLast ? "1" : "0"}">

      <!-- chevron — track is 1.25rem in CSS (fits 14px icon; no overlap with metrics) -->
      <div class="dash-chevron-slot flex items-center justify-center w-5 shrink-0">
        <svg
          data-group-chevron="${escapeHTML(String(group.id))}"
          width="14" height="14"
          class="shrink-0 transition-transform duration-200 text-muted"
          style="transform: ${chevronRotate};"
          fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"
          aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
        </svg>
      </div>

      <!--
        metrics: one solid daisy badge spanning the same width as entity
        (uptime min-w-[2.75rem] + type min-w-7 ≈ 4.5rem) so controls align.
        Solid badge-* distinguishes group headers from entity pills.
      -->
      <div class="dash-metrics-slot flex items-center min-w-0">
        <div
          class="badge badge-md h-5 min-w-[4.5rem] px-1.5 text-caption font-bold
                 tabular-nums justify-center border-0
                 ${uptimeBadgeClass2(groupUptime)}"
        >
          ${groupUptime}%
        </div>
      </div>

      <!-- controls slot — same min width as entity rows -->
      <div class="dash-controls-slot flex items-center justify-start shrink-0 min-h-[1.75rem] min-w-[6.75rem]">
        ${controlsHtml}
      </div>

      <!-- icon slot -->
      <div class="dash-icon-slot justify-self-center ${showGroupIcon ? "avatar indicator" : "flex items-center justify-center"} w-8 h-8">
        ${showGroupIcon
      ? `<span class="indicator-item w-2 h-2 shrink-0">${statusDotHtml}</span>
        <div class="w-8 h-8 rounded-md overflow-hidden">
          <img src="${escapeHTML(icon_url)}" alt="" class="w-full h-full object-contain icon-muted" />
        </div>`
      : `<span class="w-2.5 h-2.5 shrink-0" title="${escapeHTML(t("Group status"))}">${statusDotHtml}</span>`
    }
      </div>

      <!-- Name cell: title + description + count; "..." → quick-edit on hover (same as entity rows) -->
      <div class="dash-name-slot min-w-0 relative flex items-center gap-2 overflow-visible">
        <span class="relative inline-flex min-w-0 max-w-full items-center overflow-hidden pr-5">
          <span
            class="font-semibold text-base-content text-title tracking-wide truncate block min-w-0"
            title="${escapeHTML(group.name || "")}"
          >
            ${escapeHTML(group.name || "")}
          </span>

          <span
            class="name-actions absolute top-0 right-0 ${AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE
              ? "name-actions--always"
              : "name-actions--collapsed"}"
          >
            <span class="name-actions-more text-muted" aria-hidden="true">
              ${iconMoreSmall()}
            </span>
            <span class="name-actions-expanded">
              <button
                type="button"
                data-action="quick-edit-group"
                data-group-id="${escapeHTML(String(group.id))}"
                class="tooltip tooltip-top text-muted hover:text-primary transition-colors cursor-pointer"
                data-tip="${t("Quick edit")}"
              >
                ${iconEditSmall()}
              </button>
            </span>
          </span>
        </span>

        ${group.description
      ? `<span
            class="text-caption truncate min-w-0 flex-1 hidden sm:inline text-muted"
            title="${escapeHTML(group.description)}"
          >${escapeHTML(group.description)}</span>`
      : ""
    }
        <div
          class="lg:tooltip tooltip tooltip-info shrink-0"
          data-tip="${escapeHTML(t("Contains {{count}} target(s) total", { count: entityCount }))}"
        >
          <span class="badge badge-sm text-caption tabular-nums shrink-0 gap-0">
           ${entityCount}
          </span>
        </div>
      </div>

      <!-- tags: right-aligned; hidden below lg to keep narrow rows readable -->
      <div class="dash-tags-slot hidden lg:flex gap-1 flex-wrap justify-end shrink-0 pl-2">
        ${tagsHtml || ""}
      </div>
    </div>
  `;
}
