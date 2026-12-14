/**
 * Flat layout — same entity rows/cards as the grouped views, but with
 * no group headers or per-group collapse sections. Used when
 * store.getGroupingMode() === "flat" (see config/appConfig.js's
 * resolveDefaultGroupingMode() for the configurable default).
 *
 * Dispatches to the same row renderers as AggregateView.js/CardView.js
 * (renderAggregateRow / renderEntityCard) so a flat-mode row looks and
 * behaves identically to its grouped-mode counterpart — same quick-edit
 * button, same tag chips, same drag handling.
 */

import { renderEntityCard } from "../components/EntityCard.js";
import { entityOrderKey } from "../services/dataService.js";
import { createVirtualAggregateList } from "../utils/virtualAggregateList.js";

/**
 * Every row is given the same synthetic groupId. dragDrop.js's
 * same-group-only reorder guard compares dragged/target `data-group-body`
 * — using one shared value here means dragging freely reorders the
 * whole flat list, regardless of which original group a row came from.
 */
const FLAT_GROUP_KEY = "__flat__";

/**
 * @param {Array<{ group: object, items: Array }>} grouped
 * @param {{
 *   mode: "relaxed"|"compact"|"aggregate",
 *   svrConfig?: object,
 *   latencyRows?: object|Map,
 *   registerStatusBar: Function,
 *   activeTag?: string,
 * }} ctx
 * @returns {{ html: string, renderedNames: string[] }}
 */
export function renderFlatView(grouped, ctx) {
  const {
    mode,
    svrConfig = {},
    latencyRows = {},
    registerStatusBar,
    activeTag = "",
  } = ctx;

  const isAggregate = mode === "aggregate";
  const isCompact = mode === "compact";
  const renderedNames = [];

  const inDnd = !!(svrConfig && (svrConfig.in_dnd || svrConfig.inDnd || svrConfig.do_not_disturb));
  const globalCheckOff = !!(svrConfig && svrConfig.in_maintenance);

  const timespanHoursRaw = Number(svrConfig.timespan_hours);
  const timespanHours = Number.isFinite(timespanHoursRaw) && timespanHoursRaw > 0 ? timespanHoursRaw : 6;

  // Flatten every group's items into one list. Each row still keeps a
  // reference to its original group (used elsewhere, e.g. tag rendering)
  // — but NOT for dnd_exempt cascading; see the entityExempt computation
  // below for why that cascade was removed.
  const flatItems = [];
  for (const { group, items } of grouped) {
    for (const entry of items || []) {
      flatItems.push({ entry, group });
    }
  }

  // Free reorder in flat mode is driven by the global cardOrder list.
  // Without this pass, flatten order stays "groupOrder × within-group
  // cardOrder" and cross-group drops look like a no-op even when
  // reorderCard() succeeds.
  const cardOrder = Array.isArray(ctx.cardOrder) ? ctx.cardOrder.map(String) : [];
  if (cardOrder.length > 1 && flatItems.length > 1) {
    const rank = new Map(cardOrder.map((k, i) => [k, i]));
    flatItems.sort((a, b) => {
      const itemA = a.entry?.item ?? a.entry;
      const itemB = b.entry?.item ?? b.entry;
      const ka = entityOrderKey(itemA);
      const kb = entityOrderKey(itemB);
      const ia = rank.has(ka) ? rank.get(ka) : Number.MAX_SAFE_INTEGER;
      const ib = rank.has(kb) ? rank.get(kb) : Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return 0;
    });
  }

  function getEntityLatencyRows(entityId) {
    if (entityId == null) return [];
    const id = String(entityId);
    if (latencyRows instanceof Map) {
      const v = latencyRows.get(entityId) ?? latencyRows.get(id);
      return Array.isArray(v) ? v : [];
    }
    if (latencyRows && typeof latencyRows === "object") {
      const v = latencyRows[id];
      return Array.isArray(v) ? v : [];
    }
    return [];
  }

  if (isAggregate) {
    // Flat aggregate: same outer panel; L2 virtual window for row DOM.
    const vl = createVirtualAggregateList(
      flatItems.map(({ entry }) => entry),
      {
        rowCtx: {
          groupId: FLAT_GROUP_KEY,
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
          // Deliberately NOT cascading group.dnd_exempt — same as before.
          const entityExempt = !!item?.dnd_exempt;
          const entityId =
            item?.id ?? entry?.d?.entity_id ?? entry?.d?.id ?? null;
          return {
            dnd_exempt: entityExempt,
            latencyRows: getEntityLatencyRows(entityId),
          };
        },
      },
    );

    const html = `
      <div
        id="aggregate-flat-list"
        class="aggregate-entity-list w-full
               bg-base-200/40
               border border-base-content/15 rounded-xl
               overflow-visible"
      >
        ${vl.html}
      </div>
    `;
    return { html, renderedNames: vl.keys };
  }

  const colDis = (isCompact) ?
    `grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5` :
    `grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`;

  // relaxed / compact — same card grid as CardView.js, minus per-group sections
  let html = `
    <div class="grid gap-3 w-full ${colDis}">
  `;

  for (const { entry } of flatItems) {
    const item = entry?.item ?? entry;
    const { html: cardHtml, key } = renderEntityCard(entry, {
      isCompact,
      registerStatusBar,
      groupId: FLAT_GROUP_KEY,
      activeTag,
      inDnd,
      globalCheckOff,
      timespanHours,
      dnd_exempt: !!item?.dnd_exempt,
    });
    html += cardHtml;
    renderedNames.push(key);
  }

  html += `</div>`;
  return { html, renderedNames };
}
