/**
 * Aggregate layout — collapse sections.
 *
 * DND:
 * - Non-exempt targets show distinct DND-mute style.
 * - Exempt targets keep normal notify toggle.
 */

import {
  renderGroupHeader,
} from "../components/GroupHeader.js";

import { createVirtualAggregateList } from "../utils/virtualAggregateList.js";

/**
 * Render aggregate dashboard view.
 *
 * Timespan:
 *   ctx.svrConfig.timespan_hours
 *
 * Latency:
 *   ctx.latencyRows
 *
 * Expected latency batch response:
 *
 * {
 *   "1": [ ...latency rows... ],
 *   "2": [ ...latency rows... ]
 * }
 *
 * AggregateView extracts the current entity's rows and passes only
 * that entity's Array to AggregateRow.
 *
 * Never infer timespan from status blocks.
 *
 * @param {Array} grouped
 * @param {{
 *   svrConfig?: object,
 *   latencyRows?: object|Map,
 *   isGroupExpanded: Function,
 *   registerStatusBar: Function,
 * }} ctx
 *
 * @returns {{ html: string, renderedNames: string[] }}
 */
export function renderAggregateView(
  grouped,
  ctx,
) {
  const {
    svrConfig = {},
    latencyRows = {},
    isGroupExpanded,
    registerStatusBar,
    activeTag = "",
  } = ctx;

  /**
   * Server-configured dashboard timespan.
   */
  const timespanHours =
    Number(
      svrConfig.timespan_hours,
    );

  const configuredTimespanHours =
    Number.isFinite(timespanHours) &&
      timespanHours > 0
      ? timespanHours
      : 6;

  /**
   * Resolve latency rows for one entity from the batch result.
   */
  function getEntityLatencyRows(
    entityId,
  ) {
    if (entityId == null) {
      return [];
    }

    const id =
      String(entityId);

    if (
      latencyRows instanceof Map
    ) {
      const value =
        latencyRows.get(entityId) ??
        latencyRows.get(id);

      return Array.isArray(value)
        ? value
        : [];
    }

    if (
      latencyRows &&
      typeof latencyRows === "object"
    ) {
      const value =
        latencyRows[id];

      return Array.isArray(value)
        ? value
        : [];
    }

    return [];
  }

  const renderedNames = [];

  const inDnd =
    !!(
      svrConfig &&
      (
        svrConfig.in_dnd ||
        svrConfig.inDnd ||
        svrConfig.do_not_disturb
      )
    );

  const globalCheckOff =
    !!(
      svrConfig &&
      svrConfig.in_maintenance
    );

  // Outer panel is for desktop dense rows. On mobile, CSS strips the chrome
  // so EntitySurface cards sit in a plain list (same as relaxed / flat).
  let html = `
    <div
      id="aggregate-collapse-list"
      class="aggregate-entity-list aggregate-entity-list--grouped w-full
             bg-base-200/40
             border border-base-content/15 rounded-xl
             overflow-visible"
    >
  `;
  let rowIndex = 0;

  for (
    const {
      group,
      items,
    } of grouped
  ) {
    const expanded =
      isGroupExpanded(
        group.id,
      );

    const gid =
      String(group.id);

    const groupExempt =
      !!group.dnd_exempt;

    html += `
      <section
        class="group-section border-b border-base-content/10
               last:border-b-0"
        data-group-section="${escapeAttr(gid)}"
      >
        ${renderGroupHeader(
      group,
      items,
      {
        expanded,
        clickable: true,
        inDnd,
        globalCheckOff,
        dnd_exempt:
          groupExempt,
        activeTag,
        isFirst: rowIndex === 0,
        isLast: rowIndex === grouped.length - 1,
      },
    )}

        <div
          class="group-body ${expanded ? "" : "hidden"}"
          data-group-body-wrap="${escapeAttr(gid)}"
          ${expanded ? "" : `data-group-lazy="1"`}
        >
    `;

    rowIndex++;

    // P0: collapsed groups do not mount target rows — body hydrates on first expand.
    if (expanded) {
      const body = renderAggregateGroupItems(items, {
        groupId: group.id,
        registerStatusBar,
        inDnd,
        globalCheckOff,
        timespanHours: configuredTimespanHours,
        getEntityLatencyRows,
        activeTag,
      });
      html += body.html;
      renderedNames.push(...body.keys);
    }

    html += `
        </div>
      </section>
    `;
  }

  html += `
    </div>
  `;

  return {
    html,
    renderedNames,
  };
}


/**
 * Render the target rows for one group (shared by initial paint + lazy expand).
 * @param {Array} items
 * @param {object} opts
 * @returns {{ html: string, keys: string[] }}
 */
export function renderAggregateGroupItems(items, opts = {}) {
  const {
    groupId,
    registerStatusBar,
    inDnd = false,
    globalCheckOff = false,
    timespanHours = 6,
    getEntityLatencyRows = () => [],
    activeTag = "",
  } = opts;

  const list = items || [];

  // L2: windowed row DOM. L1 (data-group-lazy) decides whether this runs at all.
  return createVirtualAggregateList(list, {
    rowCtx: {
      groupId,
      expanded: true,
      registerStatusBar,
      inDnd,
      globalCheckOff,
      timespanHours,
      activeTag,
      lazySparkline: true,
    },
    buildRowCtx(entry) {
      const item = entry?.item ?? entry;
      const entityExempt = !!item?.dnd_exempt;
      const entityId =
        item?.id ?? entry?.d?.entity_id ?? entry?.d?.id ?? null;
      return {
        dnd_exempt: entityExempt,
        latencyRows: getEntityLatencyRows(entityId),
      };
    },
  });
}

function escapeAttr(s) {
  return String(s)
    .replace(
      /&/g,
      "&amp;",
    )
    .replace(
      /"/g,
      "&quot;",
    )
    .replace(
      /</g,
      "&lt;",
    );
}