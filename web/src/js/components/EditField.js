import { t } from "../i18n.js";
/**
 * EditField
 * ----------------------------------------------------------------
 * Shared "summary + edit button" front end for the modal editors
 * (RecoveryNotifyEditor, ScheduleEditor).
 *
 * The form element (input / textarea) stays in the DOM as the value holder, so
 * code that loads and saves it by name keeps working, but it is hidden. In its
 * place the user sees a short summary of the value and an edit button:
 *
 *     [ chip ] [ chip ] [ +2 more ]                                   [ ✎ ]
 *
 * - The button is the same one the settings page uses for row edits
 *   (`btn btn-square w-7 h-7` + iconEdit()).
 * - Summary and button are top aligned, so a summary that wraps onto several
 *   lines grows downwards while the button stays at the top.
 * - A long summary is cut to the first `maxChips` chips plus a "+N more" chip;
 *   the full list is the tooltip of the summary.
 * - The summary follows the element's `value`, including values assigned from
 *   code (the form loader sets `.value` directly, which fires no event).
 */
import { iconEdit } from "../utils/icons.js";

export const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/**
 * Fill `box` with chips for `items`.
 *
 * @param {HTMLElement} box
 * @param {object} cfg
 * @param {Array}    cfg.items        entries to summarise
 * @param {number}   cfg.maxChips     chips shown before "+N more" (min 1)
 * @param {(item) => string} cfg.chipHtml     HTML of one chip
 * @param {(item) => string} cfg.tooltipOf    one tooltip line per item
 * @param {string}   cfg.emptyText    shown when there are no items
 */
export function renderChipSummary(box, { items, maxChips, chipHtml, tooltipOf, emptyText }) {
  const limit = Math.max(1, maxChips || 3);
  box.title = items.map(tooltipOf).join("\n"); // the complete list, whatever is cut below

  if (!items.length) {
    box.innerHTML = `<span class="text-caption text-muted">${escapeHtml(t(emptyText, {}, emptyText))}</span>`;
    return;
  }

  const hidden = items.length - limit;
  box.innerHTML =
    items.slice(0, limit).map(chipHtml).join("") +
    (hidden > 0 ? `<span class="badge badge-sm badge-ghost">${t("+{{n}} more", { n: hidden })}</span>` : "");
}

// Re-run onChange whenever `value` is assigned on this element.
function followValue(el, onChange) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (!desc || !desc.get || !desc.set) return;
  Object.defineProperty(el, "value", {
    configurable: true,
    enumerable: true,
    get() {
      return desc.get.call(this);
    },
    set(v) {
      desc.set.call(this, v);
      onChange();
    },
  });
}

/**
 * Hide `el` and render the summary + edit button after it.
 *
 * @param {HTMLInputElement|HTMLTextAreaElement} el  value holder
 * @param {object} cfg
 * @param {string} cfg.ariaLabel                    accessible name of the button
 * @param {(box: HTMLElement, value: string) => void} cfg.renderSummary
 * @param {() => void} cfg.onEdit                   called when the button is clicked
 * @returns {{ refresh: () => void, box: HTMLElement, button: HTMLElement }}
 */
const _editFieldRefreshers = new Set();

if (typeof window !== "undefined") {
  window.addEventListener("ug:languagechange", () => {
    for (const fn of _editFieldRefreshers) {
      try {
        fn();
      } catch (_) {}
    }
  });
}

export function mountEditField(el, { ariaLabel, renderSummary, onEdit }) {
  if (el instanceof HTMLTextAreaElement) {
    el.hidden = true;
    el.classList.add("hidden");
  } else {
    el.type = "hidden";
  }

  const ui = document.createElement("div");
  ui.className = "mt-1 flex items-start gap-2";
  ui.innerHTML =
    '<div data-ef-summary class="flex min-w-0 flex-1 flex-wrap items-center gap-1"></div>' +
    `<button type="button" data-ef-edit class="btn btn-square w-7 h-7 shrink-0" title="${t("Edit")}">${iconEdit()}</button>`;
  el.insertAdjacentElement("afterend", ui);

  const box = ui.querySelector("[data-ef-summary]");
  const button = ui.querySelector("[data-ef-edit]");
  const refresh = () => {
    button.setAttribute("aria-label", t(ariaLabel || "Edit", {}, ariaLabel || "Edit"));
    button.title = t("Edit");
    renderSummary(box, el.value);
  };
  followValue(el, refresh);
  refresh();
  _editFieldRefreshers.add(refresh);

  button.addEventListener("click", onEdit);
  return { refresh, box, button };
}
