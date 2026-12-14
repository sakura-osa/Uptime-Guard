/**
 * Card layout view (relaxed + compact modes).
 * Pure: grouped data + context → { html, renderedNames }
 */

import { renderGroupHeader } from "../components/GroupHeader.js";
import { renderEntityCard } from "../components/EntityCard.js";

/**
 * @param {Array<{ group: object, items: Array }>} grouped
 * @param {{
 *   mode: "relaxed"|"compact",
 *   svrConfig: object,
 *   isGroupExpanded: (id: string|number) => boolean,
 *   registerStatusBar: (blocks: Array, compact: boolean) => string,
 * }} ctx
 * @returns {{ html: string, renderedNames: string[] }}
 */
export function renderCardView(grouped, ctx) {
  const { mode, svrConfig, isGroupExpanded, registerStatusBar, activeTag = "" } = ctx;
  const isCompact = mode === "compact";
  const renderedNames = [];
  const inDnd = !!(svrConfig && (svrConfig.in_dnd || svrConfig.inDnd || svrConfig.do_not_disturb));
  const globalCheckOff = !!(svrConfig && svrConfig.in_maintenance);
  const timespanHoursRaw = Number(svrConfig?.timespan_hours);
  const timespanHours = Number.isFinite(timespanHoursRaw) && timespanHoursRaw > 0 ? timespanHoursRaw : 6;

  // console.log(isCompact);
  const colDis = (isCompact) ?
    `grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5` :
    `grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`;

  let html = `<div class="flex flex-col w-full">`;
  let rowIndex = 0;
  for (const { group, items } of grouped) {
    const expanded = isGroupExpanded(group.id);
    const gid = String(group.id);

    html += `
      <section class="w-full mb-0 ${rowIndex === 0 ? "rounded-t-xl " : ""} 
      ${rowIndex === grouped.length - 1 && !expanded ? "rounded-b-xl " : ""} 
      ${rowIndex === grouped.length - 1 && expanded ? "rounded-b-xl border-b-1" : ""} 

      border border-b-0 border-base-content/10 bg-base-200/40 overflow-visible"
               data-group-section="${escapeAttr(gid)}"
               data-group-is-last="${rowIndex === grouped.length - 1 ? "1" : "0"}"
               data-group-card-section="1">
        ${renderGroupHeader(group, items, {
      expanded,
      clickable: true,
      inDnd,
      globalNotifyOff: inDnd && !group.dnd_exempt,
      globalCheckOff,
      activeTag,
      isFirst: rowIndex === 0,
      isLast: rowIndex === grouped.length - 1,
    })}
        <div
          class="group-body p-4 pt-2 grid gap-3
                 ${colDis}
                 ${expanded ? "" : "hidden"}"
          data-group-body="${escapeAttr(gid)}"
          data-group-body-wrap="${escapeAttr(gid)}">
    `;

    rowIndex++;

    for (const entry of items) {
      const item = entry?.item ?? entry;
      const { html: cardHtml, key } = renderEntityCard(entry, {
        isCompact,
        registerStatusBar,
        groupId: group.id,
        activeTag,
        inDnd,
        globalCheckOff,
        timespanHours,
        // Own setting only — see AggregateView.js's entityExempt fix for
        // why this must NOT cascade from group.dnd_exempt.
        dnd_exempt: !!item?.dnd_exempt,
      });
      html += cardHtml;
      renderedNames.push(key);
    }

    html += `
        </div>
      </section>
    `;
  }

  html += `</div>`;
  return { html, renderedNames };
}

function escapeAttr(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}
