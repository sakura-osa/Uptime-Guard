import { createControlButtons, bindControlButtons } from "./HeaderControls.js";
import { isFilterActive } from "../utils/dashboardFilter.js";
import { loadFilteredEntityIds } from "../utils/filteredTargets.js";
import {
  collectAllEntityRecheckIds,
  recheckEntitiesIndividually,
} from "../events/recheck.js";
import { t } from "../i18n.js";

/**
 * Binds the split pause/resume + mute/unmute + recheck header controls.
 * Call on every load() so listeners stay attached to the freshly
 * rendered panel.
 *
 * @param {object} deps
 * @param {() => HTMLElement|null} deps.getPanel
 * @param {() => object} deps.getCheckService - accessor, since app.js
 *   rebuilds checkService when the API base changes
 * @param {object} deps.store - for store.getDashboardFilter(); when a
 *   filter is active (see utils/dashboardFilter.js isFilterActive),
 *   Recheck is scoped to the currently filtered targets (read from the
 *   "statsMonitorOrder" localStorage list) instead of every target.
 * @param {(action: "PAUSE"|"MUTE", value: boolean) => Promise<void>} deps.applyBulkChange
 * @param {(msg: string, type?: string) => void} deps.toast
 */

/** Disable recheck button and spin its icon while a request is in flight. */
function setRecheckBusy(btn, busy) {
  if (!btn) return;
  btn.dataset.recheckBusy = busy ? "1" : "0";
  btn.disabled = Boolean(busy);
  btn.classList.toggle("btn-disabled", Boolean(busy));
  btn.setAttribute("aria-busy", busy ? "true" : "false");
  if (busy) {
    btn.dataset.recheckTitle = btn.getAttribute("title") || "";
    btn.title = t("Rechecking…");
  } else if (btn.dataset.recheckTitle != null) {
    btn.title = btn.dataset.recheckTitle || t("Recheck All");
    delete btn.dataset.recheckTitle;
  }
  // Spin a fixed 16×16 square host so rotation is always about the box center
  // (path bbox / viewBox quirks no longer matter).
  let host = btn.querySelector("[data-recheck-spin]");
  const svg = btn.querySelector("svg");
  if (!host && svg) {
    host = document.createElement("span");
    host.dataset.recheckSpin = "1";
    host.className = "inline-flex h-4 w-4 shrink-0 items-center justify-center";
    host.style.transformOrigin = "50% 50%";
    svg.replaceWith(host);
    host.appendChild(svg);
  }
  if (host) {
    host.style.transformOrigin = "50% 50%";
    host.classList.toggle("animate-spin", Boolean(busy));
  }
  if (svg) {
    svg.classList.remove("animate-spin");
    svg.style.transformOrigin = "";
    svg.style.transformBox = "";
    svg.removeAttribute("transform-origin");
    // Fill the square host evenly
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.classList.add("block");
  }
}

/**
 * @param {object} deps
 * @param {() => Element|null} deps.getPanel
 * @param {() => object|null} deps.getCheckService
 * @param {object} deps.store
 * @param {(patch: object) => Promise<void>|void} deps.applyBulkChange
 * @param {(msg: string, type?: string) => void} deps.toast
 * @param {(opts?: object) => Promise<void>|void} [deps.reload] light load after recheck
 */
export function renderHeaderControls({
  getPanel,
  getCheckService,
  store,
  applyBulkChange,
  toast,
  reload = null,
}) {
  const controlsPanel = getPanel();
  if (!controlsPanel) return;

  controlsPanel.innerHTML = createControlButtons({ mode: "split" });

  bindControlButtons(controlsPanel, {
    mode: "split",

    onNewTarget() {
      if (typeof window === "undefined") return;
      window.dispatchEvent(new CustomEvent("ug:new-target"));
    },

    async onRecheck() {
      const panel = getPanel();
      const btn = panel?.querySelector?.('[data-action="recheck"]');
      if (btn?.disabled || btn?.dataset?.recheckBusy === "1") return;

      const checkService = getCheckService();
      if (!checkService?.checkTarget && !checkService?.checkAll) {
        toast(t("Controls not available on server yet"), "error");
        return;
      }

      const filterActive = isFilterActive(store?.getDashboardFilter?.());
      const root =
        typeof document !== "undefined"
          ? document.getElementById("app") || document.body
          : null;

      /** @type {(string|number)[]} */
      let entityIds = [];

      if (filterActive) {
        // Only filtered targets — unselected targets are not touched.
        entityIds = loadFilteredEntityIds() || [];
        if (!entityIds.length) {
          toast(t("No targets match the current filter"), "info");
          return;
        }
      } else {
        entityIds = collectAllEntityRecheckIds(root);
      }

      setRecheckBusy(btn, true);
      toast(
        filterActive
          ? t("Rechecking filtered targets…")
          : t("Rechecking all targets…"),
        "info",
      );

      try {
        if (entityIds.length && typeof checkService.checkTarget === "function") {
          // Per-target requests so each row's recheck button clears when that
          // check finishes; header stays busy until all settle.
          const results = await recheckEntitiesIndividually({
            root,
            checkService,
            entityIds,
          });
          const rejected = results.filter((r) => r.status === "rejected");
          const fulfilled = results.filter((r) => r.status === "fulfilled");
          if (rejected.length && !fulfilled.length) {
            const msg = rejected[0]?.reason?.message || String(rejected[0]?.reason || "");
            toast(
              msg
                ? t("Recheck failed: {{msg}}", { msg })
                : t("Recheck failed"),
              "error",
            );
          } else {
            if (rejected.length) {
              toast(
                t("Recheck finished with {{n}} error(s)", {
                  n: String(rejected.length),
                }),
                "error",
              );
            } else if (filterActive) {
              toast(t("Re-Check triggered for filtered targets"), "success");
            } else {
              toast(t("Re-Check triggered"), "success");
            }
            if (typeof reload === "function") {
              try {
                await reload({ showLoading: false });
              } catch (refreshErr) {
                console.warn(
                  "[headerControls] post-recheck refresh failed",
                  refreshErr,
                );
              }
            }
          }
        } else if (typeof checkService.checkAll === "function") {
          // Fallback when no entity recheck buttons are in the DOM.
          await checkService.checkAll();
          toast(t("Re-Check triggered"), "success");
          if (typeof reload === "function") {
            try {
              await reload({ showLoading: false });
            } catch (refreshErr) {
              console.warn(
                "[headerControls] post-recheck refresh failed",
                refreshErr,
              );
            }
          }
        } else {
          toast(t("Controls not available on server yet"), "error");
        }
      } catch (err) {
        console.warn("[headerControls] recheck failed", err);
        toast(
          err?.message
            ? t("Recheck failed: {{msg}}", { msg: String(err.message) })
            : t("Recheck failed"),
          "error",
        );
      } finally {
        // Header stays busy until every target has settled.
        setRecheckBusy(btn, false);
      }
    },

    async onPause({ action }) {
      if (action === "pause") await applyBulkChange("PAUSE", false);
      else if (action === "resume") await applyBulkChange("PAUSE", true);
    },

    async onMute({ action }) {
      if (action === "mute") await applyBulkChange("MUTE", false);
      else if (action === "unmute") await applyBulkChange("MUTE", true);
    },
  });
}

/**
 * Toast notifications backed by a #toast-box element. Falls back to
 * console logging when the DOM node isn't present.
 *
 * @param {string} [boxId]
 * @returns {(msg: string, type?: "info"|"success"|"error") => void}
 */
export function createToaster(boxId = "toast-box") {
  return function showToast(msg, type = "info") {
    const box = typeof document !== "undefined" ? document.getElementById(boxId) : null;
    if (!box) {
      console.log(`[toast:${type}]`, msg);
      return;
    }
    const cls = type === "error" ? "alert-error" : type === "success" ? "alert-success" : "alert-info";
    const node = document.createElement("div");
    node.className = `alert ${cls} shadow-lg text-body`;
    // Message text can carry server errors or user-defined names: never parse it as HTML.
    const text = document.createElement("span");
    text.textContent = String(msg ?? "");
    node.appendChild(text);
    box.appendChild(node);
    setTimeout(() => node.remove(), 3200);
  };
}
