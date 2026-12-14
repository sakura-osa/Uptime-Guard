/**
 * Delegated click handling for the quick-edit icons rendered in
 * AggregateRow.js (target name) and GroupHeader.js (group name).
 *
 * Uses `data-action` so it's already excluded from dragDrop.js's
 * drag-start guard (button/a/input/... closest check) and from
 * groupExpand.js's row-toggle guard ([data-action] closest check) —
 * no changes needed in either of those modules.
 */

import { lazyModule } from "../utils/lazyModule.js";
import { t } from "../i18n.js";

/**
 * @param {object} opts
 * @param {Element} opts.root
 * @param {object} opts.entityService
 * @param {object} opts.groupService
 * @param {(msg: string, type?: string) => void} opts.toast
 * @param {() => void} opts.onSaved - called after a successful save,
 *   e.g. to trigger a light reload of the dashboard data.
 */
export function bindQuickEdit({ root, entityService, groupService, toast, onSaved }) {
  if (!root || !entityService || !groupService) return () => {};

  // The editor dialogs (~40 KB) are only needed once a quick-edit control is used,
  // so they are loaded on demand and prefetched when the page is idle.
  const editor = lazyModule(() => import("../components/QuickEditModal.js"), {
    onError: () => toast?.(t("Could not load this feature. Reload the page and try again."), "error"),
  });
  editor.prefetch();

  let modalPromise = null;
  function getModal() {
    if (!modalPromise) {
      const attempt = editor.load().then(({ createQuickEditModal }) =>
        createQuickEditModal({ entityService, groupService, toast, onSaved })
      );
      modalPromise = attempt;
      attempt.catch(() => {
        if (modalPromise === attempt) modalPromise = null; // allow a retry after a failed load
      });
    }
    return modalPromise;
  }

  /**
   * Runs `action(modal)` once the editor is loaded. A failed *load* is already reported through
   * onError and ignored here; an error thrown by `action` itself is left to surface in the console.
   */
  function withModal(action) {
    getModal().then(action, () => {});
  }

  function releaseNameActionsFocus(btn) {
    // Click leaves focus on the button → :focus-within keeps "⋯" expanded
    // after the pointer leaves. Blur so hover-only collapse works again.
    try {
      if (btn && typeof btn.blur === "function") btn.blur();
      const ae = document.activeElement;
      if (ae && typeof ae.blur === "function" && ae !== document.body) {
        if (ae.closest?.(".name-actions") || ae === btn) ae.blur();
      }
    } catch (_) { /* ignore */ }
  }

  function onNewTarget() {
    withModal((modal) => modal.openEntity(null));
  }

  function onClick(e) {
    const entityBtn = e.target.closest('[data-action="quick-edit-entity"]');
    if (entityBtn && root.contains(entityBtn)) {
      e.preventDefault();
      e.stopPropagation();
      const entityId = entityBtn.dataset.entityId;
      withModal((modal) => modal.openEntity(entityId));
      releaseNameActionsFocus(entityBtn);
      return;
    }

    const groupBtn = e.target.closest('[data-action="quick-edit-group"]');
    if (groupBtn && root.contains(groupBtn)) {
      e.preventDefault();
      e.stopPropagation();
      const groupId = groupBtn.dataset.groupId;
      withModal((modal) => modal.openGroup(groupId));
      releaseNameActionsFocus(groupBtn);
    }
  }

  root.addEventListener("click", onClick);
  window.addEventListener("ug:new-target", onNewTarget);

  return function unbind() {
    root.removeEventListener("click", onClick);
    window.removeEventListener("ug:new-target", onNewTarget);
  };
}
