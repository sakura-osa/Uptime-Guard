/**
 * Navigation model of admin.html (pure: no DOM, no globals).
 *
 * Two sections share one page: Settings (system-wide behavior) and Administration (resources and data).
 * State = { section, tab, view, params }, addressed by the URL parameters section / tab / view.
 * Design: design/Information Architecture & Navigation Design.md, section 10.
 */

export const SECTIONS = ["settings", "administration"];

export const SETTINGS_TABS = ["general", "monitoring", "alerting", "time-windows"];
export const ADMIN_TABS = ["targets", "groups", "notifications", "data"];

export const NOTIFICATION_VIEWS = ["setup", "history"];
export const DATA_VIEWS = ["overview", "backups", "seed", "policy", "operations"];

/** Settings group tab -> cards (data-ops-card) shown in it. */
export const SETTINGS_GROUP_CARDS = {
  general: ["ui", "update", "log"],
  monitoring: ["checkers", "connection", "scheduler"],
  alerting: ["notification"],
  "time-windows": ["maintenance", "dnd"],
};

/** Deep-link parameters of the notification history view (read by notificationEventsApp). */
export const HISTORY_PARAMS = ["entity_id", "incident_id", "status", "event_type", "reason_class", "hours"];

/** State -> panel element id. The panel ids are unchanged from the six-tab layout. */
export const PANEL_IDS = ["entities", "groups", "notifications", "events", "settings", "data"];

const LEGACY_TABS = {
  entities: { section: "administration", tab: "targets" },
  groups: { section: "administration", tab: "groups" },
  notifications: { section: "administration", tab: "notifications" },
  events: { section: "administration", tab: "notifications", view: "history" },
  settings: { section: "settings", tab: "general" },
  data: { section: "administration", tab: "data" },
};

const VIEW_ALIASES = { retention: "policy" };

export const DEFAULT_STATE = Object.freeze({ section: "administration", tab: "targets", view: null, params: {} });

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

function viewFor(section, tab, rawView) {
  const view = VIEW_ALIASES[rawView] || rawView;
  if (section === "administration" && tab === "notifications") return pick(view, NOTIFICATION_VIEWS, "setup");
  if (section === "administration" && tab === "data") return pick(view, DATA_VIEWS, "overview");
  return null;
}

/** Resolve any admin.html query string (canonical or legacy) to a valid state. Never throws. */
export function resolveAdminState(search = "") {
  const q = new URLSearchParams(search);
  const rawSection = q.get("section");
  const rawTab = q.get("tab");
  const rawView = q.get("view");

  let section;
  let tab;
  let view = rawView;

  if (rawSection === "settings") {
    section = "settings";
    tab = pick(rawTab, SETTINGS_TABS, "general");
  } else if (rawSection === "administration") {
    section = "administration";
    tab = pick(rawTab, ADMIN_TABS, "targets");
  } else if (Object.hasOwn(LEGACY_TABS, rawTab)) {
    ({ section, tab } = LEGACY_TABS[rawTab]);
    view = LEGACY_TABS[rawTab].view || rawView;
  } else if (SETTINGS_TABS.includes(rawTab)) {
    section = "settings";
    tab = rawTab;
  } else if (rawTab === "targets") {
    section = "administration";
    tab = "targets";
  } else {
    ({ section, tab } = DEFAULT_STATE);
  }

  view = viewFor(section, tab, view);

  const params = {};
  if (section === "administration" && tab === "notifications" && view === "history") {
    for (const key of HISTORY_PARAMS) {
      const value = q.get(key);
      if (value) params[key] = value;
    }
  }
  return { section, tab, view, params };
}

/** Canonical query string ("?section=…&tab=…[&view=…]") for a state. */
export function toAdminSearch(state) {
  const q = new URLSearchParams();
  q.set("section", state.section);
  q.set("tab", state.tab);
  if (state.view) q.set("view", state.view);
  for (const key of HISTORY_PARAMS) if (state.params?.[key]) q.set(key, state.params[key]);
  return `?${q.toString()}`;
}

export function sameState(a, b) {
  return !!a && !!b && toAdminSearch(a) === toAdminSearch(b);
}

/** Section named by a URL (the breadcrumb and title are set from this before first paint). */
export function sectionFromSearch(search = "") {
  return resolveAdminState(search).section;
}

/** Panel element id (without the "panel-" prefix) that shows a state. */
export function panelFor(state) {
  if (state.section === "settings") return "settings";
  if (state.tab === "targets") return "entities";
  if (state.tab === "notifications") return state.view === "history" ? "events" : "notifications";
  return state.tab; // groups, data
}

/** Default state of a level-2 tab. */
export function stateForTab(section, tab) {
  return { section, tab, view: viewFor(section, tab, null), params: {} };
}
