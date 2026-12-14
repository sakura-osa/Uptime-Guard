/**
 * Navigation controller of admin.html: level-2 tabs, level-3 views, history, unsaved-edit protection.
 *
 * - User navigation pushes a history entry; canonicalisation on load replaces it; Back/Forward re-apply a
 *   state without pushing (design section 10.4).
 * - Pending Settings edits are saved before any navigation; if that fails, the navigation is cancelled
 *   (design section 10.5).
 * - Entering a level-2 destination reloads it as the six-tab layout did; switching Settings groups or a view
 *   inside a tab does not (design section 10.6).
 */
import { t } from "../i18n.js";
import {
  PANEL_IDS,
  SETTINGS_GROUP_CARDS,
  panelFor,
  resolveAdminState,
  sameState,
  stateForTab,
  toAdminSearch,
} from "./adminNavModel.js";

const TITLE_KEYS = {
  settings: "Uptime Guard · Settings",
  administration: "Uptime Guard · Administration",
};

/**
 * @param {object} deps
 * @param {{entities, groups, settings, data, events}} deps.apps   page controllers (all methods optional)
 * @param {Window} [deps.win]
 * @param {Document} [deps.doc]
 */
export function createAdminNav({ apps, win = window, doc = document }) {
  let current = null;
  let queue = Promise.resolve();

  const $ = (id) => doc.getElementById(id);

  function renderChrome(state) {
    doc.documentElement.setAttribute("data-admin-section", state.section);
    doc.title = t(TITLE_KEYS[state.section]);

    // Main menu: the current page (css/input.css styles html[data-nav]); Settings and Administration share this page.
    doc.documentElement.setAttribute("data-nav", state.section);
    doc.querySelectorAll("a[data-nav-key]").forEach((link) => {
      const key = link.dataset.navKey;
      if (key === state.section) link.setAttribute("aria-current", "page");
      else if (key === "settings" || key === "administration") link.removeAttribute("aria-current");
    });

    doc.querySelectorAll("[data-nav-tab]").forEach((btn) => {
      const inSection = btn.dataset.section === state.section;
      const active = inSection && btn.dataset.navTab === state.tab;
      btn.classList.toggle("hidden", !inSection);
      btn.classList.toggle("tab-active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    const showViews = state.section === "administration" && state.tab === "notifications";
    $("notifications-view-bar")?.classList.toggle("hidden", !showViews);
    doc.querySelectorAll("[data-nav-view]").forEach((btn) => {
      const active = showViews && btn.dataset.navView === state.view;
      btn.classList.toggle("tab-active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    const visible = panelFor(state);
    for (const id of PANEL_IDS) $(`panel-${id}`)?.classList.toggle("hidden", id !== visible);

    // Settings groups: one group's cards at a time. The cards stay in the DOM and in the one form.
    if (state.section === "settings") {
      doc.querySelectorAll("[data-ops-card]").forEach((card) => {
        card.classList.toggle("hidden", !SETTINGS_GROUP_CARDS[state.tab].includes(card.dataset.opsCard));
      });
    }
  }

  function reloadFor(state, prev) {
    const enteredTab = !prev || prev.section !== state.section || prev.tab !== state.tab;
    if (state.section === "settings") {
      if (!prev || prev.section !== "settings") apps.settings?.reload?.();
      return;
    }
    if (state.tab === "targets" && enteredTab) apps.entities?.reload?.();
    if (state.tab === "groups" && enteredTab) apps.groups?.reload?.();
    if (state.tab === "notifications") {
      const enteredView = enteredTab || prev.view !== state.view;
      if (state.view === "history" && enteredView) {
        apps.events?.applyDeepLink?.(state.params);
        void apps.events?.reload?.();
      }
      if (state.view === "setup" && enteredView) apps.settings?.reload?.();
    }
    if (state.tab === "data" && enteredTab) void apps.data?.reload?.();
  }

  function render(state, prev) {
    renderChrome(state);
    if (state.section === "settings") apps.settings?.showGroup?.(state.tab);
    if (state.section === "administration" && state.tab === "data") {
      apps.data?.setView?.(state.view, { load: false });
    }
    // The Data tab asks the server for nothing until it is shown, and stops polling when it is left
    if (!(state.section === "administration" && state.tab === "data")) apps.data?.deactivate?.();
    reloadFor(state, prev);
  }

  /** Save pending Settings edits; false when something is still unsaved afterwards. */
  async function settleSettings() {
    if (!apps.settings?.hasPendingOpsSaves?.()) return true;
    try {
      await apps.settings.flushPendingOpsSaves();
    } catch (error) {
      console.error("[adminNav] saving pending settings failed", error);
    }
    return !apps.settings.hasPendingOpsSaves();
  }

  async function run(next, { replace = false, fromHistory = false } = {}) {
    if (sameState(next, current)) {
      if (replace) win.history.replaceState(null, "", `${win.location.pathname}${toAdminSearch(next)}${win.location.hash}`);
      return true;
    }
    if (current && !(await settleSettings())) {
      // The save failed (its error is already shown). Stay where we are; undo a Back/Forward move.
      if (fromHistory) {
        win.history.pushState(null, "", `${win.location.pathname}${toAdminSearch(current)}${win.location.hash}`);
      }
      return false;
    }
    const prev = current;
    current = next;
    render(next, prev);
    const url = `${win.location.pathname}${toAdminSearch(next)}${win.location.hash}`;
    if (fromHistory || replace || !prev) win.history.replaceState(null, "", url);
    else win.history.pushState(null, "", url);
    return true;
  }

  /** Serialised so quick clicks cannot interleave a save with a render. */
  function go(next, options) {
    const result = queue.then(() => run(next, options));
    queue = result.catch(() => {});
    return result;
  }

  function bind() {
    doc.querySelectorAll("[data-nav-tab]").forEach((btn) => {
      btn.addEventListener("click", () => void go(stateForTab(btn.dataset.section, btn.dataset.navTab)));
    });
    doc.querySelectorAll("[data-nav-view]").forEach((btn) => {
      btn.addEventListener("click", () =>
        void go({ section: "administration", tab: "notifications", view: btn.dataset.navView, params: {} }),
      );
    });

    // Links to this page (the level-1 menu) navigate in place, so pending edits are saved first.
    doc.addEventListener(
      "click",
      (event) => {
        if (event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const link = event.target.closest?.("a[href]");
        if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
        let dest;
        try {
          dest = new URL(link.href, win.location.href);
        } catch {
          return;
        }
        if (dest.origin !== win.location.origin || dest.pathname !== win.location.pathname) return;
        event.preventDefault();
        doc.activeElement?.blur?.(); // closes the dropdown menu, as a page load used to
        void go(resolveAdminState(dest.search));
      },
      true,
    );

    win.addEventListener("popstate", () => void go(resolveAdminState(win.location.search), { fromHistory: true }));

    win.addEventListener("ug:languagechange", () => {
      if (current) doc.title = t(TITLE_KEYS[current.section]);
    });

    // Closing the tab cannot wait for a save: ask first when something is unsaved.
    win.addEventListener("beforeunload", (event) => {
      if (apps.settings?.hasPendingOpsSaves?.()) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }

  async function start() {
    bind();
    return go(resolveAdminState(win.location.search), { replace: true });
  }

  return { start, go, getState: () => current };
}
