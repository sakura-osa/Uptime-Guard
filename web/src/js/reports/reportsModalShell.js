/**
 * reportsModalShell.js
 *
 * Reports module — modal shell (dashboard entry point). Lazily injects a
 * single <dialog> into document.body on first use, same pattern as
 * components/QuickEditModal.js / components/LatencyChartModal.js — no
 * new modal convention introduced.
 *
 * This file is the "disposable" half of the split described in
 * reportsView.js's doc comment: if the dashboard's UI template changes,
 * this is the file that gets rewritten (a different dialog/overlay
 * component), while reportsView.js/reportsData.js/reportsCharts.js stay
 * as-is.
 */

import { createReportsView } from "./reportsView.js";
import {
  iconClose,
  iconExternal,
  iconFullscreen,
  iconFullscreenExit,
} from "../utils/icons.js";

import { t } from "../i18n.js";
const DIALOG_ID = "reports-modal";

/** Default modal-box size classes (must stay in sync with the template below). */
const MODAL_BOX_DEFAULT =
  "modal-box max-w-3xl w-[min(96vw,60rem)] bg-base-100 p-3 pt-2";
const MODAL_BOX_FULLSCREEN =
  "modal-box max-w-none w-[100vw] h-[100dvh] max-h-[100dvh] rounded-none m-0 bg-base-100 p-3 pt-2 overflow-y-auto";

function el(id) {
  return typeof document !== "undefined" ? document.getElementById(id) : null;
}

/**
 * Wire fullscreen toggle on a dialog that has [data-role="fullscreen-toggle"]
 * and [data-role="modal-box"].
 *
 * Size is restored only on the next open (not on close) so the close
 * animation is not interrupted by a shrink-to-default layout change.
 *
 * @param {HTMLDialogElement} dlg
 */
function bindFullscreenToggle(dlg) {
  const btn = dlg.querySelector('[data-role="fullscreen-toggle"]');
  const box = dlg.querySelector('[data-role="modal-box"]');
  if (!btn || !box) return;

  let fullscreen = false;

  function applyChrome() {
    btn.innerHTML = fullscreen ? iconFullscreenExit() : iconFullscreen();
    // Keep English keys in data-i18n so language switches re-translate the
    // tooltip without a hard refresh; apply the current locale immediately.
    const key = fullscreen ? "Exit fullscreen" : "Fullscreen";
    btn.setAttribute("data-i18n", `[title]${key};[aria-label]${key}`);
    btn.setAttribute("title", t(key));
    btn.setAttribute("aria-label", t(key));
    btn.setAttribute("aria-pressed", fullscreen ? "true" : "false");
  }

  function applySize() {
    box.className = fullscreen ? MODAL_BOX_FULLSCREEN : MODAL_BOX_DEFAULT;
  }

  function apply() {
    applySize();
    applyChrome();
  }

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    fullscreen = !fullscreen;
    apply();
  });

  // On close: only clear the flag + chrome. Leave the box size alone so the
  // dialog can fade out at its current size. Size is restored on next open.
  dlg.addEventListener("close", () => {
    if (!fullscreen) return;
    fullscreen = false;
    applyChrome();
  });

  // Called by open() before showModal so a previous fullscreen session
  // does not leak into the next open.
  dlg.__resetFullscreen = () => {
    fullscreen = false;
    apply();
  };

  apply();
}

function ensureInjected() {
  if (el(DIALOG_ID)) return;
  document.body.insertAdjacentHTML(
    "beforeend",
    `
      <dialog id="${DIALOG_ID}" class="modal">
        <div class="modal-box max-w-3xl w-[min(96vw,60rem)] bg-base-100 p-3 pt-2" data-role="modal-box">
          <div class="flex items-start justify-between gap-2 min-w-0 mb-2">
            <div class="min-w-0 flex-1"></div>
            <div class="flex items-center gap-0 shrink-0">
              <a
                href=""
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-xs btn-ghost btn-square hidden"
                title="${t("Open full report")}"
                aria-label="${t("Open full report")}"
                data-i18n="[title]Open full report;[aria-label]Open full report"
                data-role="report-link"
              >${iconExternal()}</a>
              <button
                type="button"
                class="btn btn-xs btn-ghost btn-square"
                title="${t("Fullscreen")}"
                aria-label="${t("Fullscreen")}"
                data-i18n="[title]Fullscreen;[aria-label]Fullscreen"
                data-role="fullscreen-toggle"
              >${iconFullscreen()}</button>
              <form method="dialog" class="contents">
                <button
                  type="submit"
                  class="btn btn-xs btn-ghost btn-square"
                  title="${t("Close")}"
                  aria-label="${t("Close")}"
                  data-i18n="[title]Close;[aria-label]Close"
                >${iconClose()}</button>
              </form>
            </div>
          </div>
          <div id="reports-modal-mount"></div>
        </div>
        <form method="dialog" class="modal-backdrop"><button>${t("close")}</button></form>
      </dialog>
    `,
  );
  const dialog = el(DIALOG_ID);
  if (dialog) bindFullscreenToggle(dialog);
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./reportsData.js').createReportsData>} deps.reportsData
 * @param {() => string[]} deps.getEntityOrder - e.g. () => store.getCardOrder()
 * @param {(entityId: number) => string} [deps.buildFullReportUrl] - for the
 *   "Open full report ↗" escape hatch (see reportsView.js's openFullReportUrl)
 */
export function createReportsModal({
  reportsData,
  getEntityOrder,
  buildFullReportUrl,
  getEntityName,
  getEntityCheckType,
  getEntityInterval,
  getEntityUrl,
  getEntityTags,
}) {
  let view = null;

  /**
   * @param {number} entityId
   * @param {string} [entityName]
   * @param {string} [entityCheckType]
   */
  function open(entityId, entityName = "", entityCheckType = "") {
    ensureInjected();
    const dialog = el(DIALOG_ID);
    const mount = el("reports-modal-mount");
    const reportLink = dialog?.querySelector('[data-role="report-link"]');
    if (!dialog || !mount) return;

    if (reportLink) {
      const reportUrl = buildFullReportUrl?.(entityId) || "";
      if (reportUrl) {
        reportLink.href = reportUrl;
        reportLink.classList.remove("hidden");
      } else {
        reportLink.removeAttribute("href");
        reportLink.classList.add("hidden");
      }
    }

    // Each open() builds a fresh view instance (simplest way to fully
    // reset tab/granularity state between different targets) — clean up
    // the previous one's resize listener first, or every re-open leaks
    // one more permanent window listener.
    view?.destroy?.();

    view = createReportsView({
      mountEl: mount,
      reportsData,
      entityId,
      entityName,
      entityCheckType,
      entityInterval: getEntityInterval?.(entityId),
      entityUrl: getEntityUrl?.(entityId) || "",
      entityTags: getEntityTags?.(entityId) || "",
      // The dashboard's prev/next order is its own card order, not a
      // group/tag tree, so there is no bucket to name here — the header's
      // context line stays empty in the modal by omission.
      entityOrder: getEntityOrder?.() || [],
      // The modal box is roughly half the page's width; the 4-column stat
      // grid wraps into two cramped rows of truncated numbers there.
      compact: true,
      openFullReportUrl: buildFullReportUrl?.(entityId),
      onEntityChange: (nextId) => {
        // Keep the escape-hatch link pointed at whichever entity is now
        // focused after prev/next — reportsView.js re-renders the link
        // from this returned value itself, rather than us patching the
        // outgoing DOM node just before it gets replaced.
        return {
          name: getEntityName?.(nextId) || "",
          checkType: getEntityCheckType?.(nextId) || "",
          interval: getEntityInterval?.(nextId),
          url: getEntityUrl?.(nextId) || "",
          tags: getEntityTags?.(nextId) || "",
          openFullReportUrl: buildFullReportUrl?.(nextId),
        };
      },
    });

    // Restore default size before showing (fullscreen was left intact on
    // close so the close animation was not interrupted by a shrink).
    dialog.__resetFullscreen?.();
    dialog.showModal?.();
  }

  return { open };
}