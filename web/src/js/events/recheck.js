/**
 * Event delegation for per-target / per-group recheck buttons.
 *
 * Entity: manual check via checkService.checkTarget([id]).
 * Group / multi-target: one checkTarget([id]) per entity so each target's
 * recheck button can clear when that check finishes; the initiating
 * control (group header or HeaderControls) stays busy until all settle.
 *
 * Animation: spins [data-recheck-spin] (same pattern as HeaderControls).
 */

import { t } from "../i18n.js";

function cssAttrEscape(id) {
  return String(id).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function collectGroupMemberIds(root, groupId) {
  if (!root) return [];
  const gid = cssAttrEscape(groupId);
  const ids = [];
  root
    .querySelectorAll(
      `[data-group-body="${gid}"] [data-entity-id], [data-group-body-wrap="${gid}"] [data-entity-id], [data-entity-id][data-group-body="${gid}"]`
    )
    .forEach((row) => {
      const eid = row.getAttribute("data-entity-id");
      if (eid) ids.push(eid);
    });
  root.querySelectorAll(`[data-group-body="${gid}"][data-entity-id]`).forEach((row) => {
    const eid = row.getAttribute("data-entity-id");
    if (eid) ids.push(eid);
  });
  return [...new Set(ids)];
}

/**
 * All entity-scoped recheck buttons currently in the DOM (deduped by data-id).
 * Used by Header "Recheck all" when no dashboard filter is active.
 */
export function collectAllEntityRecheckIds(root) {
  if (!root) return [];
  const ids = [];
  root
    .querySelectorAll('[data-action="recheck"][data-scope="entity"][data-id]')
    .forEach((btn) => {
      const id = btn.getAttribute("data-id");
      if (id) ids.push(id);
    });
  return [...new Set(ids)];
}

export function findEntityRecheckButtons(root, entityId) {
  if (!root || entityId == null || entityId === "") return [];
  const esc = cssAttrEscape(entityId);
  return [
    ...root.querySelectorAll(
      `[data-action="recheck"][data-scope="entity"][data-id="${esc}"]`
    ),
  ];
}

export function findGroupRecheckButtons(root, groupId) {
  if (!root || groupId == null || groupId === "") return [];
  const esc = cssAttrEscape(groupId);
  return [
    ...root.querySelectorAll(
      `[data-action="recheck"][data-scope="group"][data-id="${esc}"]`
    ),
  ];
}

/**
 * Disable recheck button and spin its icon while a request is in flight.
 */
export function setRecheckBusy(btn, busy, { idleTitle } = {}) {
  if (!btn) return;
  btn.dataset.recheckBusy = busy ? "1" : "0";
  btn.disabled = Boolean(busy);
  btn.classList.toggle("btn-disabled", Boolean(busy));
  btn.setAttribute("aria-busy", busy ? "true" : "false");
  if (busy) {
    btn.dataset.recheckTitle =
      btn.getAttribute("title") || btn.getAttribute("data-tip") || "";
    const title = t("Rechecking…");
    btn.title = title;
    if (btn.hasAttribute("data-tip")) btn.setAttribute("data-tip", title);
  } else if (btn.dataset.recheckTitle != null) {
    const restore = idleTitle || btn.dataset.recheckTitle || t("Recheck");
    btn.title = restore;
    if (btn.hasAttribute("data-tip")) btn.setAttribute("data-tip", restore);
    delete btn.dataset.recheckTitle;
  }

  let host = btn.querySelector("[data-recheck-spin]");
  const svg = btn.querySelector("svg");
  if (!host && svg) {
    host = document.createElement("span");
    host.dataset.recheckSpin = "1";
    host.className =
      "inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center";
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
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.classList.add("block");
  }
}

/**
 * Run one checkTarget([id]) per entity in parallel.
 * Each entity's recheck button(s) clear when that id settles; does not
 * manage the initiating control (header / group header).
 *
 * @param {object} opts
 * @param {Element} opts.root
 * @param {{ checkTarget: (ids: string[]|number[]) => Promise<void> }} opts.checkService
 * @param {(string|number)[]} opts.entityIds
 * @returns {Promise<PromiseSettledResult<string>[]>}
 */
export async function recheckEntitiesIndividually({
  root,
  checkService,
  entityIds,
}) {
  const ids = [...new Set((entityIds || []).map(String).filter(Boolean))];
  if (!ids.length) return [];

  if (typeof checkService?.checkTarget !== "function") {
    throw new Error("checkTarget not available");
  }

  for (const id of ids) {
    for (const b of findEntityRecheckButtons(root, id)) {
      setRecheckBusy(b, true);
    }
  }

  return Promise.allSettled(
    ids.map(async (id) => {
      try {
        await checkService.checkTarget([id]);
        return id;
      } finally {
        for (const b of findEntityRecheckButtons(root, id)) {
          setRecheckBusy(b, false, { idleTitle: t("Recheck") });
        }
      }
    })
  );
}

/**
 * Dashboard refresh after a successful recheck (status bars, uptime,
 * DashboardStats). Uses showLoading:false and does NOT set light:true —
 * light loading still paints a full-screen dim mask (see Loading.js).
 * @param {(opts?: object) => Promise<void>|void} [reload]
 */
async function refreshAfterRecheck(reload) {
  if (typeof reload !== "function") return;
  try {
    await reload({ showLoading: false });
  } catch (err) {
    console.warn("[recheck] post-refresh failed", err);
  }
}

function settledOk(results) {
  return (results || []).some((r) => r.status === "fulfilled");
}

function settledErrors(results) {
  return (results || [])
    .filter((r) => r.status === "rejected")
    .map((r) => r.reason)
    .filter(Boolean);
}

/**
 * @param {object} opts
 * @param {Element} opts.root
 * @param {() => object|null} opts.getCheckService
 * @param {(msg: string, type?: string) => void} [opts.toast]
 * @param {(opts?: object) => Promise<void>|void} [opts.reload]
 * @returns {() => void} unbind
 */
export function bindRecheckControls({
  root,
  getCheckService,
  toast = () => {},
  reload = null,
}) {
  if (!root) return () => {};

  /** @type {Set<string>} */
  const inFlight = new Set();

  async function onClick(e) {
    const btn = e.target.closest('[data-action="recheck"]');
    if (!btn || !root.contains(btn)) return;

    // Header "Recheck All" uses data-action="recheck" without data-scope.
    const scope = btn.getAttribute("data-scope");
    const id = btn.getAttribute("data-id");
    if (!scope || !id) return;

    e.preventDefault();
    e.stopPropagation();

    if (btn.disabled || btn.dataset.recheckBusy === "1") return;

    const flightKey = `recheck:${scope}:${id}`;
    if (inFlight.has(flightKey)) return;
    inFlight.add(flightKey);

    const checkService =
      typeof getCheckService === "function" ? getCheckService() : null;
    if (!checkService?.checkTarget) {
      toast(t("Controls not available on server yet"), "error");
      inFlight.delete(flightKey);
      return;
    }

    const isGroup = scope === "group";

    if (isGroup) {
      const memberIds = collectGroupMemberIds(root, id);
      const groupButtons = findGroupRecheckButtons(root, id);

      for (const b of groupButtons) setRecheckBusy(b, true);

      toast(t("Rechecking group…"), "info");

      try {
        if (!memberIds.length) {
          toast(t("No targets in this group"), "info");
        } else {
          const results = await recheckEntitiesIndividually({
            root,
            checkService,
            entityIds: memberIds,
          });
          const errs = settledErrors(results);
          if (errs.length && !settledOk(results)) {
            const msg = errs[0]?.message || String(errs[0]);
            toast(
              msg
                ? t("Recheck failed: {{msg}}", { msg })
                : t("Recheck failed"),
              "error"
            );
          } else {
            if (errs.length) {
              toast(
                t("Recheck finished with {{n}} error(s)", {
                  n: String(errs.length),
                }),
                "error"
              );
            } else {
              toast(t("Re-Check triggered for group"), "success");
            }
            await refreshAfterRecheck(reload);
          }
        }
      } catch (err) {
        console.warn("[recheck] group failed", err);
        toast(
          err?.message
            ? t("Recheck failed: {{msg}}", { msg: String(err.message) })
            : t("Recheck failed"),
          "error"
        );
        // Ensure members are not left spinning if something threw before settle
        for (const mid of memberIds) {
          for (const b of findEntityRecheckButtons(root, mid)) {
            setRecheckBusy(b, false, { idleTitle: t("Recheck") });
          }
        }
      } finally {
        for (const b of groupButtons) {
          setRecheckBusy(b, false, { idleTitle: t("Recheck group") });
        }
        inFlight.delete(flightKey);
      }
      return;
    }

    // Single entity
    setRecheckBusy(btn, true);
    // Same entity may appear in multiple surfaces (row + card)
    for (const b of findEntityRecheckButtons(root, id)) {
      if (b !== btn) setRecheckBusy(b, true);
    }

    toast(t("Rechecking…"), "info");

    try {
      await checkService.checkTarget([id]);
      toast(t("Re-Check triggered"), "success");
      await refreshAfterRecheck(reload);
    } catch (err) {
      console.warn("[recheck] failed", err);
      toast(
        err?.message
          ? t("Recheck failed: {{msg}}", { msg: String(err.message) })
          : t("Recheck failed"),
        "error"
      );
    } finally {
      for (const b of findEntityRecheckButtons(root, id)) {
        setRecheckBusy(b, false, { idleTitle: t("Recheck") });
      }
      inFlight.delete(flightKey);
    }
  }

  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}
