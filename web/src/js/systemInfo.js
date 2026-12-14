/**
 * Entry point of system.html. All behaviour lives in js/system/ (format, model, page, webInfo).
 */
import { initI18n, t, i18n, getLanguage, getSupportedLanguages, onLanguageChange } from "./i18n.js";
import { createApiClient } from "./api/client.js";
import { createEndpoints } from "./api/endpoints.js";
import { DEFAULT_API_BASE } from "./config/constants.js";
import { setAppConfig, getAppConfig } from "./config/appConfig.js";
import { applyPersistedTheme, bindTheme } from "./events/theme.js";
import { applyFooterVersion } from "./utils/footer.js";
import { createSystemInfoPage } from "./system/page.js";
import { loadWebInfo } from "./system/webInfo.js";

await initI18n();

// Local only: early <head> script already applied UG_Theme for first paint.
// Flatten config.json ui.* (default_theme / light_theme / dark_theme) so
// applyPersistedTheme matches other pages — no network needed for theme.
const rawConfig = (await window.configPromise) || {};
setAppConfig(rawConfig);
const config = getAppConfig();

applyPersistedTheme({ config });
if (document.querySelector(".theme-mode-trigger")) bindTheme({ config });
applyFooterVersion(config);

const apiBase = config.api_base_url || DEFAULT_API_BASE;
const client = createApiClient({ baseUrl: apiBase });
const endpoints = createEndpoints(client);
const english = i18n.getFixedT("en");

createSystemInfoPage({
  doc: document,
  fetchReport: (signal) => endpoints.getSystemInfo(signal),
  fetchWebInfo: (signal) => loadWebInfo({ signal }),
  t,
  tEnglish: (key, options) => english(key, options),
  getLanguage,
  getSupportedLanguages,
  onLanguageChange,
  apiBase,
  origin: window.location.origin,
}).start();
