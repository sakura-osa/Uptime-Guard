/**
 * EditorGuard
 * ----------------------------------------------------------------
 * Behaviour shared by every modal list editor (ScheduleEditor,
 * RecoveryNotifyEditor, ModuleLevelsEditor, ProxyEditor) so they all act the same:
 *
 * 1. Change summary
 *      The footer shows what Confirm would save, relative to what was loaded:
 *      "−2 removed · +1 added · ~1 changed", or "No changes".
 *
 * 2. Unsaved-changes protection
 *      Cancel, the close button, Esc and a click outside all go through
 *      requestClose(). With no changes the modal closes immediately; with changes
 *      an inline bar asks "Discard unsaved changes?" first
 *        - Keep editing (or Esc again) goes back to the editor,
 *        - Discard closes without saving.
 *      Confirm saves and never asks.
 *
 * 3. Confirm gating
 *      Confirm is enabled only when there is something to save and nothing blocks
 *      it (rows with problems). The editor reports blockers through refresh().
 *
 * 4. Focus
 *      Focus moves into the editor when it opens and returns to the control that
 *      opened it when it closes.
 *
 * Rows are tracked by identity: each row keeps the same id for the whole session,
 * so renaming a row counts as "changed", not as "removed + added". A "blank" row
 * (nothing entered yet) counts as absent: it is ignored here and the editor drops
 * it on Confirm, so the summary always equals what would really be saved.
 */

import { t } from "../i18n.js";
export const MINUS = "\u2212";

/** Canonical value of every live row, keyed by row id. */
export function takeSnapshot(rows, { id, canon, isBlank }) {
  const snap = new Map();
  for (const row of rows) {
    if (!isBlank(row)) snap.set(id(row), canon(row));
  }
  return snap;
}

/** Compare the current rows with a snapshot. */
export function diffRows(snapshot, rows, { id, canon, isBlank }) {
  let added = 0;
  let changed = 0;
  const seen = new Set();

  for (const row of rows) {
    if (isBlank(row)) continue;
    const key = id(row);
    seen.add(key);
    if (!snapshot.has(key)) added++;
    else if (snapshot.get(key) !== canon(row)) changed++;
  }

  let removed = 0;
  for (const key of snapshot.keys()) {
    if (!seen.has(key)) removed++;
  }
  return { added, removed, changed };
}

/** "−2 removed · +1 added · ~1 changed" (empty string when nothing changed). */
export function formatChanges({ added, removed, changed }) {
  const parts = [];
  if (removed) parts.push(t("−{{n}} removed", { n: removed }));
  if (added) parts.push(t("+{{n}} added", { n: added }));
  if (changed) parts.push(t("~{{n}} changed", { n: changed }));
  return parts.join(" · ");
}

const FOCUSABLE = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])';

/**
 * @param {object} cfg
 * @param {HTMLElement} cfg.footer       modal footer; the discard bar is inserted just above it
 * @param {HTMLElement} cfg.summaryEl    receives the change summary text
 * @param {HTMLButtonElement} cfg.confirmBtn   enabled/disabled by refresh()
 * @param {HTMLElement} [cfg.rowsEl]     list of rows; the first control inside gets the initial focus
 * @param {HTMLElement} [cfg.fallbackEl] focused instead when there are no rows (e.g. the "Add" button)
 * @param {() => Array} cfg.getRows      current rows of the open session
 * @param {(row) => string} cfg.id       stable id of a row
 * @param {(row) => string} cfg.canon    canonical value of a row (what would be saved)
 * @param {(row) => boolean} cfg.isBlank row with nothing entered (treated as absent)
 * @param {() => void} cfg.onClose       really closes the modal (must call guard.end())
 */
export function createEditorGuard(cfg) {
  const { footer, summaryEl, confirmBtn, rowsEl, fallbackEl, getRows, id, canon, isBlank, onClose } = cfg;
  const spec = { id, canon, isBlank };

  let snapshot = null;
  let opener = null;
  let promptOpen = false;
  let beforePrompt = null;

  const bar = document.createElement("div");
  bar.setAttribute("data-eg-prompt", "");
  bar.setAttribute("role", "alert");
  bar.className =
    "hidden mt-3 items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-caption";
  bar.innerHTML =
    `<span class="min-w-0 flex-1"><strong>${t("Discard unsaved changes?")}</strong> <span data-eg-detail class="text-muted"></span></span>` +
    `<button type="button" data-eg-keep class="btn btn-ghost btn-sm">${t("Keep editing")}</button>` +
    `<button type="button" data-eg-discard class="btn btn-warning btn-sm">${t("Discard")}</button>`;
  footer.insertAdjacentElement("beforebegin", bar);

  const detail = bar.querySelector("[data-eg-detail]");
  const keepBtn = bar.querySelector("[data-eg-keep]");
  const discardBtn = bar.querySelector("[data-eg-discard]");

  const currentDiff = () => (snapshot ? diffRows(snapshot, getRows(), spec) : { added: 0, removed: 0, changed: 0 });
  const isDirty = () => formatChanges(currentDiff()) !== "";

  function showPrompt() {
    promptOpen = true;
    beforePrompt = document.activeElement;
    detail.textContent = formatChanges(currentDiff());
    bar.classList.remove("hidden");
    bar.classList.add("flex");
    keepBtn.focus();
  }

  function hidePrompt({ restoreFocus = true } = {}) {
    if (!promptOpen) return;
    promptOpen = false;
    bar.classList.add("hidden");
    bar.classList.remove("flex");
    if (restoreFocus && beforePrompt && beforePrompt.isConnected && typeof beforePrompt.focus === "function") {
      beforePrompt.focus();
    }
    beforePrompt = null;
  }

  keepBtn.addEventListener("click", () => hidePrompt());
  discardBtn.addEventListener("click", () => {
    hidePrompt({ restoreFocus: false });
    onClose();
  });

  return {
    /** Call once the session rows exist, before the first refresh(). */
    begin(rows, { opener: from } = {}) {
      snapshot = takeSnapshot(rows, spec);
      opener = from || document.activeElement;
      hidePrompt({ restoreFocus: false });
    },

    /** Move focus into the editor (call once the modal is visible). */
    focusFirst() {
      const target = (rowsEl && rowsEl.querySelector(FOCUSABLE)) || fallbackEl || confirmBtn;
      if (target && typeof target.focus === "function") target.focus();
    },

    /**
     * Update the summary and the Confirm button.
     * @param {object} [state]
     * @param {number} [state.errors]       rows with problems (block Confirm)
     * @param {string} [state.blockReason]  any other reason Confirm must wait
     * @returns {{ dirty: boolean, blocked: boolean }}
     */
    refresh({ errors = 0, blockReason = "" } = {}) {
      const text = formatChanges(currentDiff());
      const dirty = text !== "";
      const blocked = errors > 0 || !!blockReason;

      summaryEl.textContent = dirty ? text : t("No changes");
      confirmBtn.disabled = blocked || !dirty;
      confirmBtn.title = blockReason
        ? blockReason
        : errors > 0
          ? t("Fix the highlighted rows first")
          : !dirty
            ? t("Nothing to save")
            : "";

      if (promptOpen) detail.textContent = text;
      return { dirty, blocked };
    },

    /**
     * Cancel / close button / click outside / Esc.
     * @param {"button"|"overlay"|"escape"} [source]
     * @returns {boolean} true if the modal was closed
     */
    requestClose(source = "button") {
      if (promptOpen) {
        if (source === "escape") hidePrompt(); // Esc again = keep editing
        return false;
      }
      if (!isDirty()) {
        onClose();
        return true;
      }
      showPrompt();
      return false;
    },

    isDirty,
    isPromptOpen: () => promptOpen,

    /** Call from the editor's closeModal(). */
    end() {
      hidePrompt({ restoreFocus: false });
      snapshot = null;
      const back = opener;
      opener = null;
      if (back && back.isConnected && typeof back.focus === "function") back.focus();
    },
  };
}
