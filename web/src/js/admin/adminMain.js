import { initI18n } from "../i18n.js";

await initI18n();

/**
 * admin.html entry: Settings and Administration sections (navigation in adminNav.js).
 * Theme: same localStorage selection + resolveThemePair as the dashboard.
 */

import { createEntitiesApp } from "./entitiesApp.js";
import { createGroupsApp } from "./groupsApp.js";
import { createSettingsApp } from "./settingsApp.js";
import { createDataMgmtApp } from "./dataMgmtApp.js";
import { createNotificationEventsApp } from "./notificationEventsApp.js";
import { createAdminNav } from "./adminNav.js";
import { applyPersistedTheme, bindTheme } from "../events/theme.js";
import { createStore } from "../state/store.js";
import { createPersistence } from "../state/persistence.js";
import { applyFooterVersion } from "../utils/footer.js";

const entitiesApp = createEntitiesApp({
  configPromise: typeof window !== "undefined" ? window.configPromise : undefined,
});
const groupsApp = createGroupsApp({});
const settingsApp = createSettingsApp({});
const dataMgmtApp = createDataMgmtApp({});
const notificationEventsApp = createNotificationEventsApp({
  configPromise: typeof window !== "undefined" ? window.configPromise : undefined,
});

if (typeof window !== "undefined") {
  window.__entitiesApp = entitiesApp;
  window.__groupsApp = groupsApp;
  window.__settingsApp = settingsApp;
  window.__dataMgmtApp = dataMgmtApp;
  window.__notificationEventsApp = notificationEventsApp;
}

const nav = createAdminNav({ apps: { entities: entitiesApp, groups: groupsApp, settings: settingsApp, data: dataMgmtApp, events: notificationEventsApp } });
if (typeof window !== "undefined") window.__adminNav = nav;
// A Data Management sub-tab picked by the user becomes a history entry.
dataMgmtApp.onViewChange?.((view) => void nav.go({ section: "administration", tab: "data", view, params: {} }));

async function boot() {
  let config = {};
  try {
    if (window.configPromise) config = await window.configPromise;
  } catch (e) {
    console.error("[admin] config failed", e);
  }

  // Overlay DB-backed ui preferences so admin matches dashboard themes
  try {
    const apiBase = (config.api_base_url || "").replace(/\/$/, "");
    const pubUrl = apiBase
      ? `${apiBase}/api/v1/config/public`
      : `/api/v1/config/public`;
    const res = await fetch(pubUrl);
    if (res.ok) {
      const pub = await res.json();
      const ui = pub.ui || pub;
      if (ui.light_theme) config.light_theme = ui.light_theme;
      if (ui.dark_theme) config.dark_theme = ui.dark_theme;
      if (ui.default_theme) config.default_theme = ui.default_theme;
    }
  } catch (e) {
    console.warn("[admin] public config for theme failed", e);
  }

  window.APP_CONFIG = config;

  // Same selection + pair as dashboard (UG_ThemeSelection in localStorage)
  applyPersistedTheme({ config });

  if (document.querySelector(".theme-mode-trigger")) {
    const store = createStore({ persistence: createPersistence() });
    store.setAppConfig(config);
    bindTheme({ store, config });
  }

  applyFooterVersion(config);

  await entitiesApp.start();
  await groupsApp.start(config);
  await settingsApp.start(config);
  await dataMgmtApp.start(config);
  await notificationEventsApp.start(config);

  await nav.start();
}

boot().catch((e) => console.error("[adminMain]", e));
