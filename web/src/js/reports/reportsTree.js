/**
 * reportsTree.js
 *
 * Reports module — tree view layer (left panel). Renders the search bar,
 * Group/Tag/Flat mode switcher, and the expandable tree itself; reports
 * clicks on a leaf (target) via onSelect. Visual language borrows from
 * the dashboard's own GroupHeader.js (chevron rotation, badge counts)
 * rather than inventing a new tree widget style.
 *
 * Deliberately DOM-owning but data-agnostic: everything it knows about
 * entities/groups/tags comes from reportsTreeData.js's buildBuckets() —
 * this file just turns bucket arrays into clickable markup.
 */

import { escapeHTML } from "../utils/html.js";

import { t } from "../i18n.js";
const MODES = ["group", "tag", "flat"];
const MODE_LABEL = { group: "Group", tag: "Tag", flat: "Flat" };

/**
 * @param {object} opts
 * @param {HTMLElement} opts.mountEl
 * @param {ReturnType<import('./reportsTreeData.js').createReportsTreeData>} opts.treeData
 * @param {(entityId: number, entity: object) => void} opts.onSelect
 * @param {(mode: TreeMode) => void} [opts.onModeChange]
 * @param {import('./reportsTreeData.js').TreeMode} [opts.initialMode]
 */
export function createReportsTree({ mountEl, treeData, onSelect, onModeChange, initialMode = "group" }) {
  let mode = MODES.includes(initialMode) ? initialMode : "group";
  let query = "";
  let selectedId = null;
  /** @type {Set<string>} */
  const expandedBuckets = new Set();
  let searchDebounce = null;

  function render_old() {
    // innerHTML replacement below destroys the scrollable list's scroll
    // position — capture it first and restore after, or every click
    // (which re-renders to update the selected-row highlight) visibly
    // snaps the tree back to the top instead of staying where the user
    // was looking.
    const prevScrollTop = mountEl.querySelector("[data-tree-list]")?.scrollTop ?? 0;

    const buckets = treeData.buildBuckets(mode, query);

    mountEl.innerHTML = `
      <div class="flex flex-col gap-2 h-full">
        <input type="search" placeholder="${escapeHTML(t("Search name / url / tags…"))}"
          value="${escapeHTML(query)}"
          data-tree-search
          class="input input-bordered input-sm w-full" />

        <div role="tablist" class="tabs tabs-boxed tabs-xs w-fit">
          ${MODES.map(
      (m) => `
              <a role="tab" data-tree-mode="${m}"
                class="tab ${m === mode ? "tab-active" : ""}">${MODE_LABEL[m]}</a>
            `,
    ).join("")}
        </div>

        <div class="flex-1 overflow-y-auto min-h-0 -mx-1 px-1" data-tree-list>
          ${buckets.every((b) => !b.entities.length)
        ? `<div class="text-caption p-2 text-muted">${t("No targets match.")}</div>`
        : buckets.map((b) => renderBucket(b)).join("")
      }
        </div>
      </div>
    `;

    bindEvents();

    const listEl = mountEl.querySelector("[data-tree-list]");
    if (listEl) listEl.scrollTop = prevScrollTop;
  }

  function render() {
    const prevScrollTop = mountEl.querySelector("[data-tree-list]")?.scrollTop ?? 0;

    // Full re-render below also destroys/recreates the search <input>,
    // which drops focus and cursor position — capture both here and
    // restore after, same pattern as the scroll-position fix above.
    const searchEl = mountEl.querySelector("[data-tree-search]");
    const searchHadFocus = document.activeElement === searchEl;
    const searchSelStart = searchEl?.selectionStart ?? null;
    const searchSelEnd = searchEl?.selectionEnd ?? null;

    const buckets = treeData.buildBuckets(mode, query);

    mountEl.innerHTML = `
      <div class="flex flex-col gap-2 h-full">
        <input type="search" placeholder="${escapeHTML(t("Search name / url / tags…"))}"
          value="${escapeHTML(query)}"
          data-tree-search
          class="input input-bordered input-sm w-full" />

        <div role="tablist" class="tabs tabs-boxed tabs-xs w-fit">
          ${MODES.map(
      (m) => `
              <a role="tab" data-tree-mode="${m}"
                class="tab ${m === mode ? "tab-active" : ""}">${MODE_LABEL[m]}</a>
            `,
    ).join("")}
        </div>

        <div class="flex-1 overflow-y-auto min-h-0 -mx-1 px-1" data-tree-list>
          ${buckets.every((b) => !b.entities.length)
        ? `<div class="text-caption p-2 text-muted">${t("No targets match.")}</div>`
        : buckets.map((b) => renderBucket(b)).join("")
      }
        </div>
      </div>
    `;

    bindEvents();

    const listEl = mountEl.querySelector("[data-tree-list]");
    if (listEl) listEl.scrollTop = prevScrollTop;

    if (searchHadFocus) {
      const newSearchEl = mountEl.querySelector("[data-tree-search]");
      newSearchEl?.focus();
      if (searchSelStart !== null && searchSelEnd !== null) {
        newSearchEl?.setSelectionRange(searchSelStart, searchSelEnd);
      }
    }
  }

  function renderBucket(bucket) {
    // Flat mode's single unlabeled bucket renders as a plain list — no
    // header, nothing to expand/collapse.
    if (bucket.id === "__flat__") {
      return bucket.entities.map((e) => renderLeaf(e)).join("");
    }

    if (!bucket.entities.length) return "";

    const expanded = expandedBuckets.has(bucket.id);
    return `
      <div class="mb-0.5">
        <button type="button" data-tree-toggle="${escapeHTML(bucket.id)}"
          class="w-full flex items-center gap-1.5 px-1.5 py-1 rounded hover:bg-base-content/5 text-left">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"
            class="shrink-0 transition-transform duration-150 ${expanded ? "rotate-90" : ""}"
          ><path d="M9 5l7 7-7 7"/></svg>
          <span class="text-caption font-semibold truncate flex-1">${escapeHTML(bucket.label)}</span>
          <span class="badge badge-ghost badge-sm">${bucket.entities.length}</span>
        </button>
        <div class="${expanded ? "" : "hidden"} pl-4" data-tree-branch="${escapeHTML(bucket.id)}">
          ${bucket.entities.map((e) => renderLeaf(e)).join("")}
        </div>
      </div>
    `;
  }

  function renderLeaf(entity) {
    const active = entity.id === selectedId;
    return `
      <button type="button" data-tree-entity="${entity.id}"
        class="w-full text-left truncate text-caption px-1.5 py-1 rounded
               ${active ? "bg-primary/15 text-primary font-semibold" : "hover:bg-base-content/5"}"
      >${escapeHTML(entity.name || entity.url || `#${entity.id}`)}</button>
    `;
  }

  function bindEvents() {
    const searchEl = mountEl.querySelector("[data-tree-search]");
    searchEl?.addEventListener("input", (e) => {
      clearTimeout(searchDebounce);
      const value = e.target.value;
      searchDebounce = setTimeout(() => {
        query = value;
        render();
      }, 150);
    });

    mountEl.querySelectorAll("[data-tree-mode]").forEach((el) => {
      el.addEventListener("click", () => {
        const nextMode = el.getAttribute("data-tree-mode");
        if (!MODES.includes(nextMode) || nextMode === mode) return;
        mode = nextMode;
        render();
        onModeChange?.(mode);
      });
    });

    mountEl.querySelectorAll("[data-tree-toggle]").forEach((el) => {
      el.addEventListener("click", () => {
        const id = el.getAttribute("data-tree-toggle");
        if (expandedBuckets.has(id)) expandedBuckets.delete(id);
        else expandedBuckets.add(id);
        render();
      });
    });

    mountEl.querySelectorAll("[data-tree-entity]").forEach((el) => {
      el.addEventListener("click", () => {
        const id = Number(el.getAttribute("data-tree-entity"));
        selectEntity(id);
      });
    });
  }

  /**
   * Select a target, expanding whichever bucket(s) it lives in under the
   * current mode and scrolling it into view — used both for a plain
   * click and for landing via a deep link (see reportsPageShell.js).
   *
   * @param {number} entityId
   * @param {{ scroll?: boolean, silent?: boolean }} [opts] - `silent` skips
   *   the onSelect callback: used when the *panel* is the one driving the
   *   change (prev/next in reportsView.js) and just wants the tree's
   *   highlight/expansion to follow along, without looping back into
   *   reportsPageShell.js's onSelect (which would re-create/reload the
   *   view that's already mid-navigation).
   */
  function selectEntity(entityId, { scroll = false, silent = false } = {}) {
    const entity = treeData.getEntity(entityId);
    if (!entity) return;

    selectedId = entityId;
    for (const bucketId of treeData.bucketIdsForEntity(mode, entityId)) {
      expandedBuckets.add(bucketId);
    }
    render();

    if (scroll) {
      mountEl
        .querySelector(`[data-tree-entity="${entityId}"]`)
        ?.scrollIntoView({ block: "center" });
    }

    if (!silent) onSelect?.(entityId, entity);
  }

  function getFirstEntity() {
    const buckets = treeData.buildBuckets(mode, "");
    return buckets.find((bucket) => bucket.entities.length)?.entities[0] || null;
  }

  render();

  return { selectEntity, getMode: () => mode, getFirstEntity };
}
