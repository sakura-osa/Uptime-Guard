/**
 * AggregateRow.js
 *
 * Render one aggregate entity row.
 *
 * Timespan:
 * - Comes from store.getSvrConfig().timespan_hours.
 * - AggregateView passes it as timespanHours.
 * - Never calculate timespan from status blocks.
 *
 * Latency:
 * - Comes from the dedicated stats latency API.
 * - AggregateRow does not fetch latency.
 * - AggregateView extracts the current entity's rows and passes them
 *   as latencyRows.
 * - Latency is never derived from status blocks.
 */

import {
  escapeHTML,
  safeURL,
} from "../utils/html.js";

import { t } from "../i18n.js";

import {
  getTimeSpanLabel,
} from "../utils/time.js";

import {
  calcUptime,
  getDotStatus,
  getLatest,
} from "../services/dataService.js";

import { renderStatusDot } from "../utils/statusDot.js";

import {
  readControls,
  renderControlToggles,
} from "./ControlToggles.js";

import {
  CHECK_TYPE_BADGE,
  getCheckTypeLabel,
  AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE,
} from "../config/constants.js";

import {
  resolveTargetIcon,
  iconInfoSmall,
  iconEditSmall,
  iconReportSmall,
  iconMoreSmall,
} from "../utils/icons.js";

import {
  buildBlockDetailTooltip,
} from "../utils/blockDetails.js";

import {
  buildProxyDetailLine,
} from "../utils/proxyInfo.js";

import {
  renderTagChips,
} from "../utils/tagChips.js";

import {
  getAppConfig,
} from "../config/appConfig.js";

import {
  renderLatencySparkline,
  renderLatencySparklinePlaceholder,
} from "./LatencySparkline.js";

import {
  isLatencyExpanded,
} from "../state/latencyExpandState.js";

import {
  uptimeLevel,
} from "../utils/uptimeLevel.js";

import {
  renderEntitySurface,
} from "./EntitySurface.js";

const CHECK_TYPE_CONFIG =
  CHECK_TYPE_BADGE;

// Tailwind's JIT scanner needs complete, literal class strings — a
// template-interpolated `bg-${level}/60` wouldn't be detected and the
// classes would silently never make it into the generated CSS. Map to
// full literals instead; uptimeLevel() still owns the 95/80 thresholds.
const UPTIME_BG_CLASS = {
  success: "bg-success/60",
  warning: "bg-warning/60",
  error: "bg-error/60",
};

const UPTIME_TEXT_CLASS = {
  success: "text-success-content/70",
  warning: "text-warning-content/70",
  error: "text-error-content/70",
};

function uptimeBadgeClass(uptime) {
  return UPTIME_BG_CLASS[uptimeLevel(uptime)];
}

function uptimeBadgeTextClass(uptime) {
  return UPTIME_TEXT_CLASS[uptimeLevel(uptime)];
}

/**
 * Render aggregate entity row.
 *
 * @param {{ item: object, d: object }} entry
 *
 * @param {{
 *   groupId: string|number,
 *   expanded: boolean,
 *   registerStatusBar: (
 *     blocks: Array,
 *     compact: boolean,
 *     options?: object
 *   ) => string,
 *   globalNotifyOff?: boolean,
 *   globalCheckOff?: boolean,
 *   inDnd?: boolean,
 *   dnd_exempt?: boolean,
 *   timespanHours?: number,
 *   latencyRows?: Array,
 * }} ctx
 *
 * @returns {{ html: string, key: string }}
 */
export function renderAggregateRow(
  entry,
  ctx,
) {
  const {
    item,
    d,
  } = entry;

  const {
    groupId,
    expanded,
    registerStatusBar,
    globalNotifyOff = false,
    globalCheckOff = false,
    inDnd = false,
    dnd_exempt = false,
    timespanHours = 6,

    /**
     * Currently active tag filter (if any) — highlights the matching
     * chip below. See utils/tagChips.js / store.js's dashboardFilter.tag.
     */
    activeTag = "",

    /**
     * Latency rows for THIS entity only.
     *
     * AggregateView extracts these rows from the batch response.
     */
    latencyRows = [],
  } = ctx;

  // Flat layout uses synthetic groupId "__flat__" (FlatView.js) — no group
  // chevron column, so omit the spacer that only exists to align under headers.
  const isFlatGroup = String(groupId) === "__flat__";

  const u =
    item.url;

  /**
   * Status-bar data source.
   *
   * Status blocks remain completely independent from latency.
   */
  const blocks =
    Array.isArray(d?.blocks)
      ? d.blocks
      : [];

  const name =
    item.name ||
    d?.name ||
    u;

  const cfgUi =
    getAppConfig();

  const showTargetIcon =
    cfgUi.show_target_icon !== false;

  const icon_url =
    showTargetIcon
      ? resolveTargetIcon(
        item,
        d?.check_type ||
        item.check_type,
      )
      : "";

  const statusDotHtml =
    renderStatusDot(getDotStatus(blocks));

  const desc =
    item.description ||
    "";

  const tags =
    item.tags ||
    "";

  const check_type =
    d?.check_type ||
    item.check_type;

  const latestBlock =
    getLatest(blocks);

  const detailTooltip =
    [
      buildBlockDetailTooltip(
        check_type,
        latestBlock,
      ),
      buildProxyDetailLine(item, check_type),
    ]
      .filter(Boolean)
      .join("\n");

  const typeConfig =
    CHECK_TYPE_CONFIG[
    check_type
    ] ?? {
      color: "bg-error/40",
      label: "X",
      desc: "",
    };

  /**
   * Tooltip for the type pill: "localized display name — translated description".
   * Description is the English catalogue key (same string as backend
   * CHECK_TYPE_DESCRIPTIONS); t() resolves locale.
   */
  const typeTooltip =
    typeConfig.desc
      ? `${getCheckTypeLabel(check_type)} — ${t(typeConfig.desc)}`
      : getCheckTypeLabel(check_type || typeConfig.label || "");

  /**
   * Stable identity is entity id.
   */
  const entityId =
    item.id ??
    d?.entity_id ??
    d?.id ??
    null;

  const key =
    entityId != null
      ? `entity-${entityId}`
      : name;

  /**
   * Uptime uses status blocks only.
   */
  const uptime =
    calcUptime(blocks);

  /**
   * Status bar uses actual status blocks.
   *
   * Configured timespan is passed separately.
   */
  const id =
    registerStatusBar(
      blocks,
      true,
      {
        timespan_hours:
          timespanHours,
      },
    );

  /**
   * Display label uses configured timespan.
   */
  const timeSpan =
    getTimeSpanLabel(
      timespanHours,
    );

  /**
   * -----------------------------------------------------------------------
   * Latency
   * -----------------------------------------------------------------------
   *
   * AggregateView has already selected the latency rows belonging to
   * this entity.
   *
   * latencyRows is therefore already:
   *
   * [
   *   {
   *     bucket_start: "...",
   *     status: 1,
   *     latency_avg_ms: 647.6,
   *     latency_max_ms: 2744,
   *     latency_last_ms: 487,
   *     count: 10
   *   },
   *   ...
   * ]
   *
   * Do NOT derive latency from blocks.
   */
  const normalizedLatencyRows =
    Array.isArray(latencyRows)
      ? latencyRows
      : [];

  const showLatency =
    cfgUi.show_latency_sparkline !== false;

  const latencyExpanded =
    cfgUi.latency_sparkline_default_expanded === true;

  const latencyOpen = isLatencyExpanded(key, latencyExpanded);

  const latencyHtml =
    showLatency
      ? (
          // P1: host only; height matches final open/closed state to avoid
          // row-height flash on timed refresh (see lazySparkline.js).
          renderLatencySparklinePlaceholder({
            height: 28,
            entityId,
            entityKey: key,
            timeSpan,
            title: name,
            expanded: latencyOpen,
            timespanHours,
          })
        )
      : null;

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

    // Entity's OWN setting only. NOT `dnd_exempt(ctx) || item.dnd_exempt ||
    // d?.dnd_exempt` — `dnd_exempt` here already IS item.dnd_exempt (see
    // AggregateView.js/FlatView.js's entityExempt), so OR'ing it again was
    // a no-op; but `d?.dnd_exempt` (the status/block data object, not the
    // entity's own config) was a second, independent path back into the
    // exact cascade bug already fixed once at the view layer — if the
    // backend denormalizes the group's exemption onto each status block's
    // `d.dnd_exempt`, this silently reintroduced it here, letting a
    // member whose OWN dnd_exempt is false still display/behave as exempt.
    dnd_exempt: !!item.dnd_exempt,
  };

  const controls =
    readControls(
      controlSrc,
      "entity",
    );

  const controlsHtml =
    entityId
      ? renderControlToggles({
        id: entityId,
        scope: "entity",

        check_enabled:
          controls.check_enabled,

        notify_enabled:
          controls.notify_enabled,

        dnd_exempt:
          controls.dnd_exempt,

        size: "sm",

        inDnd,

        globalNotifyOff:
          inDnd &&
          !controls.dnd_exempt,

        globalCheckOff,

        globalNotifyReason:
          "Global DND — suppressed (set DND exempt in Admin to allow alerts)",

        globalCheckReason:
          "Global maintenance — UI shows paused; target check setting unchanged",
      })
      : "";

  const hiddenClass =
    expanded
      ? ""
      : "hidden";

  // One status-bar registration shared by desktop row + mobile surface
  // (refreshStatusBars paints every .status-container with this id).
  const statusBarId = id;

  const mobileSurfaceHtml = renderEntitySurface({
    key,
    entityId,
    groupId,
    name,
    url: u,
    desc,
    tags,
    activeTag,
    uptime,
    statusDotHtml,
    iconUrl: icon_url,
    showTargetIcon,
    typeConfig,
    showTypeBadge: true,
    typeTooltip,
    detailTooltip,
    controlsHtml,
    statusBarId,
    timeSpan,
    showLastChecked: false,
    showTags: true,
    showDescription: true,
    showStatusBar: true,
    latencyHtml,
    variant: "aggregate-mobile",
    rootClass: "entity-surface--aggregate-mobile",
    // Visibility vs dense row is owned by input.css media queries
    // (not Tailwind sm:* — those often miss the JIT scanner in JS templates).
    hiddenClass,
    draggable: true,
  });

  return {
    key,

    html: `
      <div
        class="entity-entry ${hiddenClass}"
        data-key="${escapeHTML(key)}"
        data-entity-id="${escapeHTML(String(entityId ?? ""))}"
        data-group-body="${escapeHTML(String(groupId))}"
      >
      <!-- Desktop / tablet: dense aggregate row -->
      <div
        class="entity-row dash-row ${isFlatGroup ? "dash-row--no-chevron" : ""} items-center gap-x-1.5 gap-y-1 px-3 py-2
               min-h-[3.25rem] border-b border-base-content/5
               hover:bg-base-content/5"
        draggable="true"
        data-key="${escapeHTML(key)}"
        data-entity-id="${escapeHTML(
      String(entityId ?? ""),
    )}"
        data-group-body="${escapeHTML(
      String(groupId),
    )}"
      >

        ${isFlatGroup
      ? ""
      : `<!-- chevron column spacer (grouped only — aligns under group header) -->
        <div
          class="w-5 dash-chevron-slot"
          aria-hidden="true"
        >
        </div>`}

        <!-- metrics -->
        <div
          class="dash-metrics-slot
                 flex items-center gap-0 min-w-0"
        >
          <div
            class="h-5 px-1.5 rounded-l-full text-caption font-bold
                   min-w-[2.75rem]
                   flex items-center justify-center
                   tabular-nums
                   ${uptimeBadgeClass(uptime)}"
          >
            <span
              class="${uptimeBadgeTextClass(
      uptime,
    )}"
            >
              ${uptime}%
            </span>
          </div>

          <div
            class="type-badge-tooltip tooltip h-5 min-w-7 px-1
                   flex items-center justify-center rounded-r-full
                   text-caption font-semibold text-base-content shrink-0
                   cursor-help
                   ${typeConfig.color}"
            data-tip="${escapeHTML(typeTooltip)}"
          >
            ${typeConfig.label}
          </div>
        </div>

        <!-- controls -->
        <div
          class="dash-controls-slot
                 flex items-center
                 justify-start shrink-0
                 min-h-[1.75rem]
                 min-w-[6.75rem]"
        >
          ${controlsHtml}
        </div>

        <!-- icon / status -->
        <div
          class="dash-icon-slot justify-self-center
                 ${showTargetIcon
        ? "avatar indicator"
        : "flex items-center justify-center"
      }
                 w-8 h-8"
        >
          ${showTargetIcon
        ? `
                <span
                  class="indicator-item w-2 h-2 shrink-0"
                >
                  ${statusDotHtml}
                </span>

                <div
                  class="w-8 h-8 rounded overflow-hidden"
                >
                  <img
                    src="${escapeHTML(icon_url)}"
                    class="w-full h-full object-contain icon-muted"
                    alt=""
                  />
                </div>
              `
        : `
                <span
                  class="w-2.5 h-2.5 shrink-0"
                  title="${escapeHTML(t("Status"))}"
                >
                  ${statusDotHtml}
                </span>
              `
      }
        </div>

        <!-- name / description -->
        <div
          class="min-w-0 dash-name-slot"
        >
        <!--
          Full-width relative wrapper so actions pin to the RIGHT EDGE of
          the name column (not the end of the title text).
          pr-12 reserves room for the action cluster.
        -->
        <div
          class="text-body relative w-full min-w-0 pr-12"
        >
          <a
            href="${safeURL(u)}"
            target="_blank"
            class="hover:text-primary truncate block"
          >
            ${escapeHTML(name)}
          </a>

          <!--
            Fixed to the top-right of the name column.
            Mode class comes from AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE:
              name-actions--collapsed → default "⋯", expand on row hover/focus
              name-actions--always    → always show real controls
          -->
          <div
            class="name-actions absolute top-0 right-0
                   ${AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE
                     ? "name-actions--always"
                     : "name-actions--collapsed"}"
          >
            <span
              class="name-actions-more text-muted"
              aria-hidden="true"
            >
              ${iconMoreSmall()}
            </span>

            <span class="name-actions-expanded">
              ${detailTooltip
        ? `
                  <span
                    class="tooltip tooltip-top
                          text-muted hover:text-info
                          transition-colors cursor-help
                          before:whitespace-pre-line before:text-left before:max-w-xs"
                    data-tip="${escapeHTML(detailTooltip)}"
                  >
                    ${iconInfoSmall()}
                  </span>
                `
        : ""
      }

              ${entityId != null
        ? `
                  <button
                    type="button"
                    data-action="quick-edit-entity"
                    data-entity-id="${escapeHTML(String(entityId))}"
                    class="tooltip tooltip-top
                          text-muted hover:text-primary
                          transition-colors cursor-pointer"
                    data-tip="${t("Quick edit")}"
                  >
                    ${iconEditSmall()}
                  </button>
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
                          text-muted hover:text-secondary
                          transition-colors cursor-pointer"
                    data-tip="${t("View report")}"
                  >
                    ${iconReportSmall()}
                  </button>
                `
        : ""
      }
            </span>
          </div>
        </div>

          ${desc
        ? `
                <div
                  class="text-caption truncate text-muted"
                >
                  <a
                    href="${safeURL(u)}"
                    target="_blank"
                    class="hover:text-primary"
                  >
                    ${escapeHTML(desc)}
                  </a>
                </div>
              `
        : ""
      }

          ${tags
        ? `
                <div
                  class="hidden sm:flex gap-1 flex-wrap mt-0.5"
                >
                  ${renderTagChips(tags, 3, activeTag)}
                </div>
              `
        : ""
      }
        </div>

        <!-- status -->
        <div
          class="min-w-0 flex flex-col gap-0.5
                 justify-center dash-status-slot"
        >
          <!-- Status bar -->
          <div
            class="status-container flex gap-px
                   items-stretch min-h-[1.25rem] h-5"
            data-status-id="${id}"
          >
          </div>

          <!-- Latency drawer -->
          ${latencyHtml != null
        ? latencyHtml
        : `
                <div
                  class="flex justify-between items-center
                         text-caption text-muted
                         px-0.5 leading-none h-4"
                >
                  <span
                    class="truncate min-w-0"
                  >
                    ${escapeHTML(timeSpan)}
                  </span>

                  <span class="shrink-0">
                    ${t("now")}
                  </span>
                </div>
              `
      }
        </div>
      </div>

      <!-- Mobile: shared EntitySurface card (same slots as relaxed) -->
      ${mobileSurfaceHtml}
      </div>
    `,
  };
}