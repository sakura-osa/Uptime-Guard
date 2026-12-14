/**
 * EntitySurface — shared card-style entity chrome for:
 *   - relaxed / compact modes (EntityCard)
 *   - aggregate mode on mobile (AggregateRow)
 *
 * Desktop aggregate keeps the dense row layout in AggregateRow.js.
 *
 * Pure: options → HTML. Callers own data loading, status-bar registration,
 * and control-toggle markup.
 */

import { escapeHTML, safeURL } from "../utils/html.js";
import { t } from "../i18n.js";
import { renderTagChips } from "../utils/tagChips.js";
import { iconEdit, iconInfo, iconReport, iconMoreSmall } from "../utils/icons.js";
import {
  AGGREGATE_CARD_ACTIONS_ALWAYS_VISIBLE,
  COMPACT_CARD_ACTIONS_ALWAYS_VISIBLE,
  RELAXED_CARD_ACTIONS_ALWAYS_VISIBLE,
} from "../config/constants.js";

function getUptimeColor(uptime) {
  const n = Number(uptime);
  if (n >= 95) return "text-success";
  if (n >= 80) return "text-warning";
  return "text-error";
}

/**
 * @typedef {Object} EntitySurfaceOptions
 * @property {string} key
 * @property {string|number|null} [entityId]
 * @property {string|number} [groupId]
 * @property {string} name
 * @property {string} [url]
 * @property {string} [desc]
 * @property {string} [tags]
 * @property {string} [activeTag]
 * @property {number|string} uptime
 * @property {string} statusDotHtml - inline SVG from renderStatusDot()
 * @property {string} [iconUrl]
 * @property {boolean} [showTargetIcon]
 * @property {{ color?: string, label?: string, desc?: string }|null} [typeConfig]
 * @property {boolean} [showTypeBadge]
 * @property {string} [typeTooltip]
 * @property {string} [detailTooltip]
 * @property {string} [controlsHtml]
 * @property {string} statusBarId
 * @property {string} timeSpan
 * @property {string} [lastChecked]
 * @property {boolean} [showLastChecked]
 * @property {string|null} [latencyHtml]
 * @property {boolean} [showTags]
 * @property {boolean} [showDescription]
 * @property {"relaxed"|"compact"|"aggregate-mobile"} [variant]
 * @property {string} [rootClass]
 * @property {string} [hiddenClass]
 * @property {boolean} [draggable]
 */

/**
 * Render the shared entity card surface.
 *
 * @param {EntitySurfaceOptions} opts
 * @returns {string} HTML
 */
export function renderEntitySurface(opts) {
  const {
    key,
    entityId = null,
    groupId = "",
    name,
    url = "",
    desc = "",
    tags = "",
    activeTag = "",
    uptime,
    statusDotHtml,
    iconUrl = "",
    showTargetIcon = false,
    typeConfig = null,
    showTypeBadge = false,
    typeTooltip = "",
    detailTooltip = "",
    controlsHtml = "",
    statusBarId,
    timeSpan,
    lastChecked = "",
    showLastChecked = false,
    latencyHtml = null,
    showTags = true,
    showDescription = true,
    showStatusBar = true,
    variant = "relaxed",
    rootClass = "",
    hiddenClass = "",
    draggable = true,
  } = opts;

  const isCompact = variant === "compact";
  const isAggregateMobile = variant === "aggregate-mobile";
  const cardPadding = isCompact ? "p-3" : isAggregateMobile ? "p-3" : "p-6";

  // Whole card controls bar (mute / pause / recheck + edit / info / report)
  // collapses to "…" by default; expands on card hover / focus-within.
  // Driven by AGGREGATE_CARD / COMPACT_CARD / RELAXED_CARD_ACTIONS_ALWAYS_VISIBLE.
  const actionsAlwaysVisible = isAggregateMobile
    ? AGGREGATE_CARD_ACTIONS_ALWAYS_VISIBLE
    : isCompact
      ? COMPACT_CARD_ACTIONS_ALWAYS_VISIBLE
      : RELAXED_CARD_ACTIONS_ALWAYS_VISIBLE;
  // Class names must match input.css (.entity-surface-name-actions--collapsed / --always).
  const actionsModeClass = actionsAlwaysVisible
    ? "entity-surface-name-actions--always"
    : "entity-surface-name-actions--collapsed";

  const expandedActionsInner = `
      ${controlsHtml || ""}
      ${entityId != null
      ? `
            <button
              type="button"
              data-action="quick-edit-entity"
              data-entity-id="${escapeHTML(String(entityId))}"
              class="tooltip tooltip-top
                    btn btn-xs btn-square shrink-0 p-0
                    border
                    text-muted hover:text-primary
                    transition-colors cursor-pointer"
              data-tip="${t("Quick edit")}"
            >${iconEdit()}</button>
          `
      : ""
    }
      ${detailTooltip
      ? `
            <span
              class="tooltip tooltip-top
                    btn btn-xs btn-square shrink-0 p-0
                    border
                    text-muted hover:text-info
                    transition-colors cursor-help
                    before:whitespace-pre-line
                    before:text-left
                    before:max-w-xs"
              data-tip="${escapeHTML(detailTooltip)}"
            >${iconInfo()}</span>
          `
      : ""
    }
      ${entityId != null
      ? `
            <button
              type="button"
              data-action="open-report-entity"
              data-entity-id="${escapeHTML(String(entityId))}"
              class="tooltip tooltip-top
                    btn btn-xs btn-square shrink-0 p-0
                    border
                    text-muted hover:text-secondary
                    transition-colors cursor-pointer"
              data-tip="${t("View report")}"
            >${iconReport()}</button>
          `
      : ""
    }
  `;

  // Placement differs by variant:
  //   aggregate-mobile → --inflow  (meta row, right after type badge; "…" at HEAD)
  //   compact/relaxed  → --corner  (absolute top-right; "…" at TRAILING edge)
  // IMPORTANT: no Tailwind display utilities on more/expanded — those would
  // override the component-layer display/visibility rules in input.css.
  const actionsPlacementClass = isAggregateMobile
    ? "entity-surface-name-actions--inflow"
    : "entity-surface-name-actions--corner";

  const actionsHtml = `
    <div class="entity-surface-actions entity-surface-name-actions shrink-0 ${actionsModeClass} ${actionsPlacementClass}">
      <span class="entity-surface-actions-more text-muted" aria-hidden="true">
        ${iconMoreSmall()}
      </span>
      <span class="entity-surface-actions-expanded">
        ${expandedActionsInner}
      </span>
    </div>
  `;

  // Top-right absolute actions (relaxed / compact). Aggregate-mobile puts
  // actions on the meta row so the header stays name + uptime only.
  const absoluteActions =
    isAggregateMobile
      ? ""
      : `<div class="entity-surface-actions-wrap absolute top-1.5 right-1.5 z-40">${actionsHtml}</div>`;

  const typeBadgeHtml =
    showTypeBadge && typeConfig
      ? `
        <span
          class="type-badge-tooltip tooltip h-5 min-w-7 px-1.5
                 inline-flex items-center justify-center rounded-full
                 text-caption font-semibold text-base-content shrink-0
                 cursor-help
                 ${escapeHTML(typeConfig.color || "bg-base-300")}"
          ${typeTooltip
            ? `data-tip="${escapeHTML(typeTooltip)}"`
            : ""}
        >${escapeHTML(typeConfig.label || "?")}</span>
      `
      : "";

  const iconOrDotHtml = showTargetIcon && iconUrl
    ? `
      <div class="avatar indicator shrink-0 w-8 h-8">
        <span class="indicator-item w-2 h-2">${statusDotHtml}</span>
        <div class="w-8 h-8 rounded overflow-hidden">
          <img
            src="${escapeHTML(iconUrl)}"
            class="w-full h-full object-contain icon-muted"
            alt=""
          />
        </div>
      </div>
    `
    : `
      <div class="w-3 h-3 shrink-0">${statusDotHtml}</div>
    `;

  const descHtml =
    showDescription && desc
      ? `
        <p class="text-caption mt-1 mb-0 text-muted line-clamp-2">
          ${escapeHTML(desc)}
        </p>
      `
      : "";

  const tagsHtml =
    showTags && tags
      ? `
        <div class="flex gap-1 flex-wrap mt-1.5">
          ${renderTagChips(tags, isAggregateMobile ? 4 : 4, activeTag)}
        </div>
      `
      : "";

  const headerHtml = isCompact
    ? `
      <div class="flex justify-between items-start mb-3 ${isAggregateMobile ? "" : "pt-5"}">
        <div class="flex items-center gap-2 min-w-0">
          ${iconOrDotHtml}
          <a
            href="${safeURL(url)}"
            target="_blank"
            class="text-body text-base-content hover:text-primary truncate min-w-0"
          >${escapeHTML(name)}</a>
        </div>
        <div class="text-body font-bold ${getUptimeColor(uptime)} inline-flex items-baseline shrink-0 ml-2">
          ${escapeHTML(String(uptime))}
          <span class="text-caption text-muted ml-0.5">%</span>
        </div>
      </div>
    `
    : `
      <div class="flex justify-between items-stretch ${isAggregateMobile ? "mt-0 mb-2" : "mt-3 mb-3"}">
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-3">
            ${iconOrDotHtml}
            <a
              href="${safeURL(url)}"
              target="_blank"
              class="font-semibold text-title text-base-content hover:text-primary truncate min-w-0"
            >${escapeHTML(name)}</a>
          </div>
          ${descHtml}
          ${!isAggregateMobile ? tagsHtml : ""}
        </div>
        <!-- UG-MOBILE-LAYOUT-20261030 -->
        <div
          class="ml-3 px-3 sm:px-5 min-h-[2.75rem] flex items-center justify-center rounded-xl
                 bg-base-200/60 shadow-xl text-metric font-bold shrink-0
                 ${getUptimeColor(uptime)}"
        >
          ${escapeHTML(String(uptime))}<span class="text-caption text-muted ml-1">%</span>
        </div>
      </div>
    `;

  // Aggregate-mobile: type + controls on one row; tags always on the next row.
  const metaRowHtml = isAggregateMobile
    ? `
      <div class="entity-surface-meta flex flex-wrap items-center gap-2 mb-1">
        ${typeBadgeHtml}
        ${actionsHtml}
      </div>
      ${tagsHtml
        ? `<div class="entity-surface-tags mb-2">${tagsHtml}</div>`
        : ""}
    `
    : showTypeBadge
      ? `<div class="entity-surface-meta flex flex-wrap items-center gap-2 mb-2">${typeBadgeHtml}</div>`
      : "";

  const statusHtml = showStatusBar
    ? `
    <div class="mt-auto">
      <div class="flex flex-col gap-1">
        <div
          class="status-container flex gap-px bg-base-200/60 p-1.5 rounded-2xl overflow-visible min-h-[28px]"
          data-status-id="${escapeHTML(statusBarId)}"
        ></div>
        ${latencyHtml != null
      ? latencyHtml
      : `
            <div class="flex justify-between text-caption px-1 text-muted">
              <span>${escapeHTML(timeSpan)}</span>
              <span>${t("now")}</span>
            </div>
          `
    }
      </div>
    </div>
  `
    : "";

  const footerHtml =
    showLastChecked
      ? `
        <div class="pt-3 border-t border-base-content/10 text-caption flex justify-between items-center">
          <span class="text-muted">${t("Last checked")}</span>
          <span class="font-medium text-muted">${escapeHTML(lastChecked || t("No data"))}</span>
        </div>
      `
      : "";

  // Shadow kept light on purpose (Phase 3): shadow-2xl + per-card blur was a
  // measurable paint/scroll cost with many targets. Hover elevates slightly.
  return `
    <div
      class="entity-surface card relative bg-base-200/60
             border border-base-content/20 rounded-xl shadow-sm
             ${cardPadding} flex flex-col h-full min-w-0 max-w-full
             hover:border-base-content/30 hover:shadow-md transition-shadow
             ${rootClass} ${hiddenClass}"
      ${draggable ? 'draggable="true"' : ""}
      data-key="${escapeHTML(key)}"
      data-entity-id="${escapeHTML(String(entityId ?? ""))}"
      data-group-body="${escapeHTML(String(groupId ?? ""))}"
      data-surface-variant="${escapeHTML(variant)}"
    >
      ${absoluteActions}
      ${headerHtml}
      ${metaRowHtml}
      ${statusHtml}
      ${footerHtml}
    </div>
  `;
}
