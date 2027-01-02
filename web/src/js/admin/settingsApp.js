/**
 * settingsApp.js
 *
 * Settings admin UI — App Config + Notification templates/channels/bindings.
 * Mounted as third tab on admin.html.
 */

import { SETTINGS_GROUP_CARDS } from "./adminNavModel.js";
import { bindAdvancedToggle } from "./advancedToggle.js";
import { checkLatestRelease, getLastUpdateCheckAt, getLastUpdateCheckError, getNextUpdateCheckAt, getSkippedUpdateVersion, getUpdatePreferences, refreshUpdateUi, saveUpdatePreferences, refreshUpdateStatus, setUpdateApiBase, applyUpdateStatusSnapshot } from "../utils/footer.js";
import { TYPE_CRON_WINDOW, TYPE_TIME_WINDOW, canonicalRuleType } from "../utils/scheduleRuleTypes.js";
import { t, N_, getLanguage } from "../i18n.js";
import { describeScheduleError } from "../utils/scheduleErrors.js";
import { createApiClient } from "../api/client.js";
import { createEndpoints } from "../api/endpoints.js";
import { createConfigService } from "../services/configService.js";

import {
  DEFAULT_API_BASE,
  LIGHT_THEMES,
  DARK_THEMES,
  STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY,   // <-- 新增
  DEFAULT_CONFIG,
} from "../config/constants.js";

import { attach as attachScheduleEditor } from "../components/ScheduleEditor.js";
import { attach as proxyEditor } from "../components/ProxyEditor.js";
import { attach as dockerHostEditor } from "../components/DockerHostEditor.js";
import { attach as recoveryNotifyEditor } from "../components/RecoveryNotifyEditor.js";
import { attach as moduleLevelsEditor } from "../components/ModuleLevelsEditor.js";
import { store } from "../state/store.js";   // <-- 新增
import {
  createStatusBarDensityControl,
} from "../components/StatusBarDensityControl.js";

import { escapeHTML } from "../utils/html.js";
import { mountCronInput } from "../components/CronInput.js";
import { fetchWithApiAuth } from "../api/apiAuth.js";

import {
  applyPersistedTheme,
  applyThemeForMode,
  beginThemePreview,
  endThemePreview,
  getThemeControllerMode,
} from "../events/theme.js";

import {
  iconEdit,
  iconDelete,
  iconEnabled,
  iconDisabled,
  resolveTargetIcon,
} from "../utils/icons.js";


/*
 * Fields edited through a modal list editor (summary + edit button). One list,
 * used both to attach the editors and to save a field as soon as its editor
 * commits (see the form "change" handler), so the two cannot drift apart.
 */
const LIST_EDITOR_FIELDS = {
  maintenanceSchedules: 'textarea[name="time_windows.maintenance.rules"]',
  dndSchedules: 'textarea[name="time_windows.dnd.rules"]',
  moduleLevels: 'input[name="checkers.log.module_levels"]',
  proxies: 'input[name="checkers.proxies"]',
  dockerHosts: 'input[name="checkers.docker_hosts"]',
  recoveryNotify: 'input[name="checkers.recovery_notify"]',
};


const CHANNEL_TYPES = [
  "bark",
  "mqtt",
  "discord",
  "telegram",
  "slack",
  "email",
  "webhook",
  "gotify",
  "ntfy",
  "unknown",
];


export function createSettingsApp(options = {}) {
  let apiBase = options.apiBase || DEFAULT_API_BASE;

  let client = createApiClient({
    baseUrl: apiBase,
    fetchImpl: options.fetchImpl,
    getToken: options.getToken,
  });

  let endpoints = createEndpoints(client);
  let service = createConfigService({ endpoints });

  let templates = [];
  let channels = [];
  let notifications = [];

  let appConfig = {};

  let editing = {
    kind: null,
    row: null,
  };

  /*
   * StatusBarDensityControl instance.
   *
   * It is intentionally kept separate from the normal settings form
   * because the component owns its own interaction/debounce behavior.
   */


  function el(id) {
    return document.getElementById(id);
  }


  function setApiBase(base) {
    if (!base || base === apiBase) return;

    apiBase = base;

    client = createApiClient({
      baseUrl: apiBase,
      fetchImpl: options.fetchImpl,
      getToken: options.getToken,
    });

    endpoints = createEndpoints(client);
    service = createConfigService({ endpoints });
  }

  function showToast(msg, type = "info") {
    const box = el("toast-box");

    if (!box) {
      console.log(`[toast:${type}]`, msg);
      return;
    }

    const cls =
      type === "error"
        ? "alert-error"
        : type === "success"
          ? "alert-success"
          : "alert-info";

    // Dedupe: remove any existing toast with the same message so rapid
    // auto-saves (e.g. status-bar density slider) do not stack duplicates.
    for (const existing of [...box.children]) {
      const span = existing.querySelector("span");
      if (span && span.textContent === msg) {
        existing.remove();
      }
    }

    const node = document.createElement("div");

    node.className = `alert ${cls} shadow-lg text-body`;

    node.innerHTML = `
      <span>${escapeHTML(msg)}</span>
    `;

    box.appendChild(node);

    setTimeout(() => node.remove(), 3200);
  }

  function showToast_old(msg, type = "info") {
    const box = el("toast-box");

    if (!box) {
      console.log(`[toast:${type}]`, msg);
      return;
    }

    const cls =
      type === "error"
        ? "alert-error"
        : type === "success"
          ? "alert-success"
          : "alert-info";

    const node = document.createElement("div");

    node.className = `alert ${cls} shadow-lg text-body`;

    node.innerHTML = `
      <span>${escapeHTML(msg)}</span>
    `;

    box.appendChild(node);

    setTimeout(() => node.remove(), 3200);
  }


  function badgeOn(on) {
    return on
      ? `${iconEnabled()}`
      : `${iconDisabled()}`;
  }


  // ============================================================
  // Ops settings
  // ============================================================

  let settingsTree = {};
  let activeOps = "scheduler";
  let statusBarDensityControl = null;
  let statusBarDensityResizeObserver = null;
  let previewWidthStorageListenerBound = false;


  function handlePreviewWidthStorageEvent(e) {
    if (e.key !== STATUS_BAR_PREVIEW_WIDTH_STORAGE_KEY) {
      return;
    }

    const width = store.getPreviewWidth();

    if (width && statusBarDensityControl) {
      statusBarDensityControl.setPreviewWidth(width);
    }
  }


  function getByPath(obj, path) {
    const parts = String(path).split(".");

    let cur = obj;

    for (const p of parts) {
      if (cur == null || typeof cur !== "object") {
        return undefined;
      }

      cur = cur[p];
    }

    return cur;
  }


  function setByPath(obj, path, value) {
    const parts = String(path).split(".");

    let cur = obj;

    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i];

      if (!cur[p] || typeof cur[p] !== "object") {
        cur[p] = {};
      }

      cur = cur[p];
    }

    cur[parts[parts.length - 1]] = value;
  }


  let themePreviewActive = false;
  let themeSelectCommitting = false;


  function restoreCommittedTheme() {
    endThemePreview();
    applyPersistedTheme({
      config: {
        ...(typeof window !== "undefined" ? window.APP_CONFIG : {}),
        light_theme:
          el("ops-light-theme")?.value ||
          window.APP_CONFIG?.light_theme,
        dark_theme:
          el("ops-dark-theme")?.value ||
          window.APP_CONFIG?.dark_theme,
      },
    });
  }


  function maybeApplyUiThemeAfterSave(ui) {
    if (!ui || typeof ui !== "object") return;
    const mode = getThemeControllerMode();
    const themeName =
      mode === "dark" ? ui.dark_theme : ui.light_theme;
    if (themeName) {
      applyThemeForMode(mode, themeName);
    }
  }


  function bindThemeSelectPreview() {
    const pairs = [
      { id: "ops-light-theme", mode: "light" },
      { id: "ops-dark-theme", mode: "dark" },
    ];

    for (const { id, mode: selectMode } of pairs) {
      const select = el(id);
      if (!select) continue;

      function previewTheme(themeName) {
        if (!themeName) return;
        beginThemePreview(themeName);
        themePreviewActive = true;
      }

      select.addEventListener("mousemove", (e) => {
        const opt = e.target;
        if (opt?.tagName !== "OPTION" || !opt.value) return;
        previewTheme(opt.value);
      });

      select.addEventListener("input", () => {
        previewTheme(select.value);
      });

      select.addEventListener("mouseleave", () => {
        if (!themePreviewActive || themeSelectCommitting) return;
        themePreviewActive = false;
        restoreCommittedTheme();
      });

      select.addEventListener("blur", () => {
        if (themeSelectCommitting) return;
        if (!themePreviewActive) return;
        themePreviewActive = false;
        restoreCommittedTheme();
      });

      select.addEventListener("change", async () => {
        themePreviewActive = false;
        themeSelectCommitting = true;
        endThemePreview();

        const themeName = select.value;
        const currentMode = getThemeControllerMode();

        if (selectMode === currentMode) {
          applyThemeForMode(currentMode, themeName);
        } else {
          restoreCommittedTheme();
        }

        dirtyOpsCards.add("ui");

        try {
          await saveOpsCard("ui");
        } finally {
          themeSelectCommitting = false;
        }
      });
    }

    document.querySelectorAll(".theme-mode-option").forEach((opt) => {
      opt.addEventListener("click", () => {
        themePreviewActive = false;
        endThemePreview();
      });
    });
  }


  function populateThemeSelects() {
    const light = el("ops-light-theme");
    const dark = el("ops-dark-theme");

    if (light && !light.dataset.filled) {
      light.innerHTML = LIGHT_THEMES
        .map(
          (t) => `
            <option value="${escapeHTML(t)}">
              ${escapeHTML(t)}
            </option>
          `,
        )
        .join("");

      light.dataset.filled = "1";
    }

    if (dark && !dark.dataset.filled) {
      dark.innerHTML = DARK_THEMES
        .map(
          (t) => `
            <option value="${escapeHTML(t)}">
              ${escapeHTML(t)}
            </option>
          `,
        )
        .join("");

      dark.dataset.filled = "1";
    }
  }


  /**
   * Initialize/reinitialize the StatusBarDensityControl from the
   * current server-side settings tree.
   *
   * This MUST happen after loadOpsSettings() has loaded settingsTree.
   */
  function getStatusBarDensityConfig(config) {
    const density =
      config?.ui?.status_bar_density;

    if (!density || typeof density !== "object") {
      return null;
    }

    return {
      minBlocks: density.min_blocks ?? DEFAULT_CONFIG.minBlocks,
      maxBlocks: density.max_blocks ?? DEFAULT_CONFIG.maxBlocks,
      footprintPx: density.footprint_px ?? DEFAULT_CONFIG.footprintPx,
    };
  }

  function getMaxBlocksFromWidth(
    containerWidth,
    config
  ) {
    if (
      !config ||
      !Number.isFinite(containerWidth) ||
      containerWidth <= 0
    ) {
      return 0;
    }

    const footprintPx =
      Number(config.footprintPx);

    const minBlocks =
      Number(config.minBlocks);

    const maxBlocks =
      Number(config.maxBlocks);

    if (
      !Number.isFinite(footprintPx) ||
      footprintPx <= 0 ||
      !Number.isFinite(minBlocks) ||
      !Number.isFinite(maxBlocks)
    ) {
      return 0;
    }

    const calculated = Math.floor(
      containerWidth / footprintPx
    );

    return Math.max(
      minBlocks,
      Math.min(
        calculated,
        maxBlocks
      )
    );
  }

  function refreshStatusBarDensityPreview(config = null) {
    const previewEl =
      el("ops-status-bar-preview");

    const metaEl =
      el("ops-status-bar-preview-meta");

    if (!previewEl || !metaEl) {
      return;
    }

    const density =
      config ||
      statusBarDensityControl?.getConfig();

    if (!density) {
      previewEl.innerHTML = "";
      metaEl.textContent = "";
      return;
    }

    const width =
      previewEl.clientWidth;

    const blockCount =
      getMaxBlocksFromWidth(
        width,
        density
      );

    previewEl.innerHTML = "";

    previewEl.style.setProperty(
      "--preview-footprint",
      `${density.footprintPx}px`
    );

    for (
      let i = 0;
      i < blockCount;
      i += 1
    ) {
      const block =
        document.createElement("div");

      block.className =
        "ops-status-bar-preview-block";

      previewEl.appendChild(block);
    }

    metaEl.textContent =
      t("width={{width}}px · footprint={{footprint}}px · min={{min}} · max={{max}} · → {{count}} blocks", {
        width,
        footprint: density.footprintPx,
        min: density.minBlocks,
        max: density.maxBlocks,
        count: blockCount,
      });
  }

  function initStatusBarDensityControl(config) {


    const container =
      el("ops-status-bar-density");

    if (!container) {
      return;
    }

    const densityConfig =
      getStatusBarDensityConfig(config);

    if (!densityConfig) {
      container.innerHTML = "";

      statusBarDensityControl?.destroy();

      statusBarDensityControl = null;

      if (statusBarDensityResizeObserver) {
        statusBarDensityResizeObserver.disconnect();
        statusBarDensityResizeObserver = null;
      }

      refreshStatusBarDensityPreview();

      return;
    }

    // Already initialized:
    // only synchronize the configuration.
    if (statusBarDensityControl) {
      statusBarDensityControl.setConfig(
        densityConfig
      );

      refreshStatusBarDensityPreview();

      return;
    }

    statusBarDensityControl =
      createStatusBarDensityControl({
        container,

        minBlocks:
          densityConfig.minBlocks,

        maxBlocks:
          densityConfig.maxBlocks,

        footprintPx:
          densityConfig.footprintPx,

        onPreview: (nextConfig) => {
          refreshStatusBarDensityPreview(
            nextConfig
          );
        },

        onChange: async (nextConfig) => {
          try {
            await enqueueSave(() => service.patchSettings(
              "ui",
              {
                status_bar_density: {
                  min_blocks:
                    nextConfig.minBlocks,

                  max_blocks:
                    nextConfig.maxBlocks,

                  footprint_px:
                    nextConfig.footprintPx,
                },
              }
            ));

            // Keep settingsTree synchronized.
            setByPath(
              settingsTree,
              "ui.status_bar_density",
              {
                min_blocks:
                  nextConfig.minBlocks,

                max_blocks:
                  nextConfig.maxBlocks,

                footprint_px:
                  nextConfig.footprintPx,
              }
            );

            // Density PATCH bumps global generation — refresh token so
            // Maintenance / DND saves do not 409 stale_generation.
            await syncSettingsGeneration();

            showToast(
              t("Status bar density saved"),
              "success"
            );
          } catch (err) {
            showToast(
              err.message ||
              t("Failed to save status bar density"),
              "error"
            );

            // Restore server-side state after failure.
            try {
              const tree =
                await service.getSettings();

              settingsTree =
                tree &&
                  typeof tree === "object"
                  ? tree
                  : settingsTree;

              const restored =
                getStatusBarDensityConfig(
                  settingsTree
                );

              if (restored) {
                statusBarDensityControl.setConfig(
                  restored
                );

                refreshStatusBarDensityPreview();
              }
            } catch (reloadErr) {
              console.error(
                "[settings] failed to restore density config",
                reloadErr
              );
            }
          }
        },
      });

    {
      const initialPreviewWidth = store.getPreviewWidth();

      if (initialPreviewWidth) {
        statusBarDensityControl.setPreviewWidth(initialPreviewWidth);
      }
    }

    if (
      typeof window !== "undefined" &&
      !previewWidthStorageListenerBound
    ) {
      window.addEventListener(
        "storage",
        handlePreviewWidthStorageEvent,
      );
      previewWidthStorageListenerBound = true;
    }

    const previewEl = el(
      "ops-status-bar-preview"
    );

    if (previewEl) {
      statusBarDensityResizeObserver =
        new ResizeObserver(() => {
          refreshStatusBarDensityPreview();
        });

      statusBarDensityResizeObserver.observe(
        previewEl
      );
    }

    refreshStatusBarDensityPreview();
  }

  function destroy() {
    statusBarDensityControl?.destroy();
    statusBarDensityControl = null;

    if (statusBarDensityResizeObserver) {
      statusBarDensityResizeObserver.disconnect();
      statusBarDensityResizeObserver = null;
    }

    if (
      typeof window !== "undefined" &&
      previewWidthStorageListenerBound
    ) {
      window.removeEventListener(
        "storage",
        handlePreviewWidthStorageEvent,
      );
      previewWidthStorageListenerBound = false;
    }

    if (opsNavigationFlushHandler) {
      document.removeEventListener(
        "click",
        opsNavigationFlushHandler,
        true,
      );
      opsNavigationFlushHandler = null;
    }
  }

  // A failing editor must not take the whole settings page down with it.
  function safeAttach(label, attachFn) {
    try {
      attachFn();
    } catch (e) {
      console.warn(`[settings] ${label} attach failed`, e);
    }
  }


  function bindListEditors() {
    // One row per module (logger name / level). The level choices are the ones
    // the page already offers for the console level, so there is a single list
    // (in admin.html).
    safeAttach("Module levels editor", () =>
      moduleLevelsEditor(
        LIST_EDITOR_FIELDS.moduleLevels,
        {
          title: N_("Module log levels"),
          levels: () =>
            Array.from(
              document.querySelectorAll(
                'select[name="checkers.log.console.level"] option',
              ),
            ).map((o) => o.value),
        },
      ),
    );

    // One row per check type (type dropdown / description / send Recovered).
    // The check types come from the server, nothing is listed here.
    safeAttach("Recovery notify editor", () =>
      recoveryNotifyEditor(
        LIST_EDITOR_FIELDS.recoveryNotify,
        {
          title: N_("Recovery notifications"),
          getCheckTypes: () => service.getCheckTypes(),
        },
      ),
    );

    safeAttach("Proxy editor", () =>
      proxyEditor(
        LIST_EDITOR_FIELDS.proxies,
        {
          title: N_("Edit proxies"),
          getProxyUsage: (ids) => service.getProxyUsage(ids),
          applyProxyChanges: async (body) => {
            const result = await service.applyProxyChanges(body);
            settingsTree.checkers = result.checkers || settingsTree.checkers || {};
            showToast(
              result.updated_entities
                ? t("Proxy changes saved; updated {{count}} entities", { count: result.updated_entities })
                : t("Proxy changes saved"),
              "success",
            );
            return result;
          },
          onError: (error) => showToast(error?.message || t("Unable to save proxy changes"), "error"),
        },
      ),
    );

    safeAttach("Docker host editor", () =>
      dockerHostEditor(
        LIST_EDITOR_FIELDS.dockerHosts,
        {
          title: N_("Edit Docker hosts"),
          emptyText: N_("No Docker hosts configured"),
          maxChips: 3,
          testHost: (body) => service.testDockerHost(body),
          onToast: showToast,
          onError: (error) =>
            showToast(error?.message || t("Unable to save Docker hosts"), "error"),
        },
      ),
    );
  }


  function attachScheduleEditors() {
    const scheduleOpts = {
      seconds: false,
      days: true,
      allowOvernight: true,
      // Same API origin as the rest of settings (path prefix / reverse proxy).
      getApiBase: () => apiBase,
      apiBase,
    };
    safeAttach("Maintenance schedule editor", () =>
      attachScheduleEditor(
        LIST_EDITOR_FIELDS.maintenanceSchedules,
        {
          ...scheduleOpts,
          title: N_("Edit maintenance windows"),
        },
      ),
    );

    safeAttach("DND schedule editor", () =>
      attachScheduleEditor(
        LIST_EDITOR_FIELDS.dndSchedules,
        {
          ...scheduleOpts,
          title: N_("Edit DND windows"),
        },
      ),
    );
  }


  function fillOpsForm() {
    populateThemeSelects();

    const form = el("ops-settings-form");

    if (!form) {
      return;
    }

    form.querySelectorAll("[name]").forEach((input) => {
      const path = input.getAttribute("name");
      // Local-only controls (e.g. update-check-mode radios) are not server settings paths.
      if (!path || !path.includes(".")) return;

      const val = getByPath(
        settingsTree,
        path,
      );

      const valueType =
        input.dataset.valueType;

      if (input.type === "checkbox") {
        input.checked = typeof val === "string"
          ? ["1", "true", "yes", "on"].includes(val.trim().toLowerCase())
          : !!val;

      } else if (input.type === "radio") {
        input.checked = val != null && String(val) === String(input.value);

      } else if (valueType === "json") {
        let jsonVal = val;
        // Legacy time_windows: rules absent → synthesise window rules from schedules.
        if (
          jsonVal == null &&
          path.endsWith(".rules") &&
          (path.includes("time_windows.maintenance") ||
            path.includes("time_windows.dnd"))
        ) {
          const schedulesPath = path.replace(/\.rules$/, ".schedules");
          const schedules = getByPath(settingsTree, schedulesPath);
          if (Array.isArray(schedules) && schedules.length) {
            jsonVal = schedules
              .filter(Boolean)
              .map((s, i) => ({
                id: `w-legacy${i}`,
                type: TYPE_TIME_WINDOW,
                schedule: String(s),
              }));
          } else {
            jsonVal = [];
          }
        }
        if (jsonVal == null) {
          input.value = "";
        } else if (typeof jsonVal === "string") {
          input.value = jsonVal;
        } else {
          input.value = JSON.stringify(jsonVal, null, 2);
        }

      } else if (input.tagName === "TEXTAREA") {
        if (Array.isArray(val)) {
          input.value = val.join("\n");

        } else if (val != null) {
          input.value = String(val);

        } else {
          input.value = "";
        }

      } else {
        input.value =
          val != null
            ? String(val)
            : "";
      }
    });


    paintSettingsMetaBar();
    paintTimeWindowSummaries();
    try { paintUpdateSettingsStatus(); } catch (_) {}
  }

  function paintTimeWindowSummaries() {
    function summarize(kind) {
      const box = el(`tw-${kind === "maintenance" ? "maint" : "dnd"}-list`);
      if (!box) return;
      const rulesPath = `time_windows.${kind}.rules`;
      let rules = getByPath(settingsTree, rulesPath);
      if (!Array.isArray(rules)) {
        const schedules = getByPath(settingsTree, `time_windows.${kind}.schedules`) || [];
        rules = (Array.isArray(schedules) ? schedules : []).map((s) => ({
          type: TYPE_TIME_WINDOW,
          schedule: s,
        }));
      }
      const enabled = !!getByPath(settingsTree, `time_windows.${kind}.enabled`);
      if (!rules.length) {
        box.textContent = enabled
          ? t("Enabled · no rules (inactive)")
          : t("Disabled · no rules");
        return;
      }
      const windows = rules.filter((r) => r && canonicalRuleType(r.type) === TYPE_TIME_WINDOW).length;
      const crons = rules.filter((r) => r && canonicalRuleType(r.type) === TYPE_CRON_WINDOW).length;
      const parts = [t("{{n}} schedule(s)", { n: rules.length })];
      if (windows) parts.push(t("{{n}} window(s)", { n: windows }));
      if (crons) parts.push(t("{{n}} Cron", { n: crons }));
      box.textContent = parts.join(" · ");
    }
    summarize("maintenance");
    summarize("dnd");
  }

  function paintSettingsMetaBar() {
    const bar = el("settings-meta-bar");
    if (!bar) return;
    bar.textContent = t(
      "Generation: {{gen}}",
      { gen: settingsTree?._generation ?? "—" },
    );
  }

  function paintSettingsStaticNotes() {
    // Help paragraphs under Proxy / Recovery editors (English source in admin.html).
    document.querySelectorAll("[data-i18n-note]").forEach((node) => {
      const key = node.getAttribute("data-i18n-note");
      if (key) node.textContent = t(key);
    });
  }


  async function loadOpsSettings() {
    try {
      const tree = await service.getSettings();

      settingsTree =
        tree && typeof tree === "object"
          ? tree
          : {};


      try {
        const pub =
          await service.getPublicConfig();

        if (pub?.generation != null) {
          settingsTree._generation =
            pub.generation;
        }

      } catch {
        // Optional.
      }


      /*
       * First populate the normal form.
       */
      fillOpsForm();


      /*
       * Then initialize the independent StatusBarDensityControl
       * from the freshly loaded server configuration.
       */
      // Initialize or synchronize the
      // status bar density component after
      // settingsTree has been loaded.
      initStatusBarDensityControl(
        settingsTree
      );

    } catch (e) {
      console.error(e);

      showToast(
        e.message || t("Failed to load settings"),
        "error",
      );
    }
  }


  function collectNamespaceFromForm(ns) {
    const form = el("ops-settings-form");

    const out = {};

    if (!form) {
      return out;
    }


    form.querySelectorAll("[name]").forEach((input) => {
      const path =
        input.getAttribute("name");

      if (!path.startsWith(`${ns}.`)) {
        return;
      }

      const valueType =
        input.dataset.valueType;

      let value;


      if (input.type === "checkbox") {
        value = input.checked;

      } else if (input.type === "radio") {
        if (!input.checked) {
          return;
        }
        value = input.value;

      } else if (valueType === "json") {
        const text = input.value.trim();

        if (!text) {
          value = null;

        } else {
          try {
            value = JSON.parse(text);
          } catch (err) {
            console.error(
              `Invalid JSON for ${path}:`,
              err,
            );

            throw new Error(
              t("{{path}} contains invalid JSON", { path }),
            );
          }
        }

      } else if (input.tagName === "TEXTAREA") {
        /*
         * Default textarea behavior:
         * one array element per line.
         */
        value = input.value
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);

      } else if (input.type === "number") {
        value =
          input.value === ""
            ? null
            : Number(input.value);

      } else {
        value = input.value;
      }


      const rel =
        path.slice(ns.length + 1);

      setByPath(
        out,
        rel,
        value,
      );
    });


    if (
      ns === "ui" &&
      statusBarDensityControl
    ) {
      const density =
        statusBarDensityControl.getConfig();

      setByPath(
        out,
        "status_bar_density",
        {
          min_blocks:
            density.minBlocks,

          max_blocks:
            density.maxBlocks,

          footprint_px:
            density.footprintPx,
        }
      );
    }

    return out;
  }


  /**
   * Sync local optimistic-concurrency token after any settings namespace write.
   * Generation is global: scheduler / checkers / ui / time_windows / density
   * patches all bump it. Only time_windows sends expected_generation today, so
   * stale local gen surfaces as 409 on the next Maintenance/DND save.
   */
  async function syncSettingsGeneration() {
    try {
      const pub = await service.getPublicConfig();
      if (pub?.generation != null && settingsTree) {
        settingsTree._generation = pub.generation;
      }
    } catch {
      /* next loadOpsSettings() refreshes it */
    }
  }

  /**
   * Settings writes run one at a time. The generation is global (every PATCH bumps it) and the time_windows
   * save must send the one it last saw, so overlapping saves (two cards saving back to back, the
   * density control) used to make the later time_windows request stale: 409 "changed elsewhere". A failed
   * task does not block the ones queued behind it.
   */
  let saveQueue = Promise.resolve();

  function enqueueSave(task) {
    const result = saveQueue.then(task);
    saveQueue = result.catch(() => {});
    return result;
  }


  /**
   * Save Maintenance / DND. The rules are replaced as a whole, so the request carries the generation this page was
   * loaded at: if someone else changed the settings meanwhile the server answers 409 stale_generation and nothing is
   * written (the draft stays in the form). The new generation is read back so a second save is not refused.
   */
  async function patchTimeWindows(body) {
    const expectedGeneration = settingsTree?._generation;
    const result = await service.patchSettings(
      "time_windows",
      body,
      undefined,
      expectedGeneration == null ? {} : { expectedGeneration },
    );
    await syncSettingsGeneration();
    return result;
  }


  // ============================================================
  // Ops save
  // ============================================================

  /** Cards with a save waiting in the queue; that save reads the form when it runs, so it covers later calls too. */
  const queuedCardSaves = new Map();

  function saveOpsCard(name) {
    const waiting = queuedCardSaves.get(name);

    if (waiting) {
      return waiting;
    }

    const run = enqueueSave(() => {
      queuedCardSaves.delete(name);

      return saveOpsCardNow(name);
    });

    queuedCardSaves.set(name, run);

    return run;
  }


  async function saveOpsCardNow(name) {
    const ns =
      OPS_CARD_NS[name] || "scheduler";

    if (ns === "ui") {
      const cronMode = document.querySelector('input[name="ui.update_check.mode"]:checked')?.value === "cron";
      if (cronMode && updateCronMount) {
        await updateCronMount.flush();
        if (!updateCronMount.isValid()) {
          dirtyOpsCards.add(name);
          toast(
            el("update-cron-error")?.textContent || t("Invalid Cron expression."),
            "error",
          );
          return;
        }
      }
    }

    const body =
      collectNamespaceFromForm(ns);


    // Claim the edits this save carries. An edit made while it is in flight sets the flag again and is saved
    // by the next save instead of being cleared with this one.
    dirtyOpsCards.delete(name);

    savingOpsCard = name;


    try {
      if (ns === "time_windows") {
        // patchTimeWindows already syncs generation
        await patchTimeWindows(body);
      } else {
        await service.patchSettings(
          ns,
          body,
        );
        // Global gen advanced; keep token fresh for subsequent time_windows saves
        await syncSettingsGeneration();
      }


      /*
       * Save succeeded.
       */
      showToast(
        t("Saved {{name}}", { name: ns }),
        "success",
      );


      /*
       * Keep local settingsTree synchronized.
       *
       * This is particularly useful for the UI namespace because
       * StatusBarDensityControl also reads/writes from settingsTree.
       */
      if (ns === "ui") {
        Object.assign(
          settingsTree.ui ||= {},
          body,
        );
      }


      if (
        ns === "ui" &&
        typeof window !== "undefined"
      ) {
        window.APP_CONFIG = {
          ...(window.APP_CONFIG || {}),

          light_theme:
            body.light_theme ??
            window.APP_CONFIG?.light_theme,

          dark_theme:
            body.dark_theme ??
            window.APP_CONFIG?.dark_theme,

          default_theme:
            body.default_theme ??
            window.APP_CONFIG?.default_theme,
        };

        maybeApplyUiThemeAfterSave(body);
      }

    } catch (err) {
      // Still unsaved: keeps the navigation guard and the next trigger aware of it.
      dirtyOpsCards.add(name);

      showToast(
        describeScheduleError(err),
        "error",
      );

    } finally {
      savingOpsCard = null;
    }
  }


  async function saveActiveOpsTab(e) {
    e?.preventDefault?.();

    const nsMap = {
      scheduler: "scheduler",
      checkers: "checkers",
      log: "checkers",
      notification: "checkers",
      connection: "checkers",
      maintenance: "time_windows",
      dnd: "time_windows",
      ui: "ui",
    };

    const ns =
      nsMap[activeOps] ||
      "scheduler";


    let body =
      collectNamespaceFromForm(ns);


    /*
     * maintenance and dnd both belong to time_windows,
     * therefore collect the complete namespace.
     */
    if (ns === "time_windows") {
      body =
        collectNamespaceFromForm(
          "time_windows",
        );
    }


    try {
      if (ns === "time_windows") {
        await patchTimeWindows(body);
      } else {
        await service.patchSettings(
          ns,
          body,
        );
      }


      showToast(
        t("Saved {{name}}", { name: ns }),
        "success",
      );


      await loadOpsSettings();


      if (
        ns === "ui" &&
        typeof window !== "undefined"
      ) {
        window.APP_CONFIG = {
          ...(window.APP_CONFIG || {}),

          light_theme:
            body.light_theme ??
            window.APP_CONFIG?.light_theme,

          dark_theme:
            body.dark_theme ??
            window.APP_CONFIG?.dark_theme,

          default_theme:
            body.default_theme ??
            window.APP_CONFIG?.default_theme,
        };

        maybeApplyUiThemeAfterSave(body);
      }

    } catch (err) {
      showToast(
        describeScheduleError(err),
        "error",
      );
    }
  }


  let focusedOpsCard = null;
  let savingOpsCard = null;

  const dirtyOpsCards = new Set();

  const OPS_CARD_NS = {
    scheduler: "scheduler",
    checkers: "checkers",
    log: "checkers",
    notification: "checkers",
    connection: "checkers",
    maintenance: "time_windows",
    dnd: "time_windows",
    ui: "ui",
    update: "ui",
  };

  let opsNavigationFlushHandler = null;


  function hasPendingOpsSaves() {
    return dirtyOpsCards.size > 0;
  }


  /**
   * Await-save all dirty ops cards (e.g. before tab/page navigation).
   * Deduplicates by API namespace so time_windows is not patched twice.
   */
  async function flushPendingOpsSaves() {
    if (dirtyOpsCards.size === 0) {
      return;
    }

    const pending = [...dirtyOpsCards];
    const savedNs = new Set();

    for (const name of pending) {
      if (!dirtyOpsCards.has(name)) {
        continue;
      }

      const ns = OPS_CARD_NS[name] || "scheduler";

      if (savedNs.has(ns)) {
        dirtyOpsCards.delete(name);
        continue;
      }

      savedNs.add(ns);
      await saveOpsCard(name);
    }
  }


  function bindOpsNavigationFlush() {
    if (typeof document === "undefined") {
      return;
    }

    opsNavigationFlushHandler = async (e) => {
      if (!hasPendingOpsSaves()) {
        return;
      }

      const link = e.target.closest("a[href]");
      if (!link || link.target === "_blank") {
        return;
      }

      const href = link.getAttribute("href");
      if (
        !href ||
        href.startsWith("#") ||
        href.startsWith("javascript:")
      ) {
        return;
      }

      let dest;
      try {
        dest = new URL(link.href, window.location.href);
      } catch {
        return;
      }

      if (
        dest.origin === window.location.origin &&
        dest.pathname === window.location.pathname
      ) {
        return;
      }

      e.preventDefault();
      await flushPendingOpsSaves();
      window.location.assign(dest.href);
    };

    document.addEventListener(
      "click",
      opsNavigationFlushHandler,
      true,
    );
  }


  /**
   * A Settings group (General, Monitoring, Alerting, Time Windows) became the visible one. The navigation controller
   * hides the other groups' cards (they stay in the DOM and in the one form, so dirty tracking and saving work across
   * groups); the generic Save path follows the active card, which must be a visible one.
   */
  function showGroup(group) {
    const cards = SETTINGS_GROUP_CARDS[group];
    if (cards && !cards.includes(activeOps)) {
      activeOps = cards[0];
    }
  }


  // ============================================================
  // Templates
  // ============================================================


  // Render a compact mobile-card view from the existing table rows.
  // The table remains the source of truth, so filtering, paging and labels stay in sync.
  function syncMobileCards(tbodyId, cardsId, titleIndex = 1) {
    const body = el(tbodyId);
    const host = el(cardsId);
    if (!body || !host) return;
    const table = body.closest("table");
    const labels = Array.from(table?.querySelectorAll("thead th") || []).map((th) => th.textContent.trim());
    host.innerHTML = "";
    Array.from(body.rows).forEach((row) => {
      const cells = Array.from(row.cells);
      const card = document.createElement("article");
      card.className = "rounded-xl border border-base-content/10 bg-base-100/40 p-3 flex flex-col gap-3";
      if (cells.length === 1 || cells[0]?.colSpan > 1) {
        const empty = document.createElement("div");
        empty.className = "text-center text-muted py-3";
        empty.innerHTML = cells[0]?.innerHTML || "";
        card.append(empty);
        host.append(card);
        return;
      }
      const head = document.createElement("div");
      head.className = "flex items-start justify-between gap-3";
      const title = document.createElement("div");
      title.className = "min-w-0 flex-1 font-semibold break-words";
      title.innerHTML = cells[titleIndex]?.innerHTML || cells[0]?.innerHTML || "";
      head.append(title);
      if (titleIndex !== 0 && cells[0]) {
        const meta = document.createElement("div");
        meta.className = "shrink-0 text-caption text-muted font-mono";
        meta.innerHTML = cells[0].innerHTML;
        head.append(meta);
      }
      card.append(head);
      const details = document.createElement("dl");
      details.className = "grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-2 text-body";
      let actionRow = null;
      cells.forEach((cell, index) => {
        if (index === titleIndex || index === 0) return;
        if (cell.querySelector("button")) {
          const actions = document.createElement("div");
          actions.className = "flex flex-wrap items-center justify-end gap-1 border-t border-base-content/10 pt-2";
          actions.innerHTML = cell.innerHTML;
          actionRow = actions;
          return;
        }
        const dt = document.createElement("dt");
        dt.className = "text-caption text-muted self-start";
        dt.textContent = labels[index] || "";
        const dd = document.createElement("dd");
        dd.className = "min-w-0 break-words";
        dd.innerHTML = cell.innerHTML;
        details.append(dt, dd);
      });
      if (details.childNodes.length) card.append(details);
      if (actionRow) card.append(actionRow);
      host.append(card);
    });
    if (!host.dataset.proxyBound) {
      host.dataset.proxyBound = "1";
      host.addEventListener("click", (event) => {
        const button = event.target.closest("button");
        if (!button) return;
        const originalBody = el(tbodyId);
        const action = button.dataset.action;
        const id = button.dataset.id;
        let selector = "";
        if (action && id != null) {
          const safeId = window.CSS?.escape ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
          selector = `button[data-action="${action}"][data-id="${safeId}"]`;
        } else if (id != null) {
          const cls = Array.from(button.classList).find((value) => value.startsWith("btn-") && !["btn-square", "btn-delete"].includes(value));
          if (cls) {
            const safeId = window.CSS?.escape ? CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
            selector = `button.${cls}[data-id="${safeId}"]`;
          }
        }
        const original = selector ? originalBody?.querySelector(selector) : null;
        if (original && !original.disabled) original.click();
      });
    }
  }

  function renderTemplates() {
    const tbody = el("tpl-tbody");

    if (!tbody) return;

    if (!templates.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="5"
              class="text-center py-6 text-muted">
            ${t("No templates")}
          </td>
        </tr>
      `;

      syncMobileCards("tpl-tbody", "tpl-cards");
      return;
    }


    tbody.innerHTML = templates
      .map((t) => {
        const title =
          t.content?.title ?? "";

        return `
          <tr class="hover">
            <td class="font-mono text-caption text-muted">
              ${t.id}
            </td>

            <td class="font-medium">
              ${escapeHTML(t.name)}
            </td>

            <td class="text-caption truncate max-w-[12rem] text-muted">
              ${escapeHTML(title)}
            </td>

            <td>
              ${badgeOn(t.enabled)}
            </td>

            <td class="text-right whitespace-nowrap">
              <button
                type="button"
                class="btn btn-square w-7 h-7 btn-tpl-edit"
                data-id="${t.id}"
              >
                ${iconEdit()}
              </button>

              <button
                type="button"
                class="btn btn-square w-7 h-7 text-error btn-tpl-del"
                data-id="${t.id}"
              >
                ${iconDelete()}
              </button>
            </td>
          </tr>
        `;
      })
      .join("");
    syncMobileCards("tpl-tbody", "tpl-cards");
  }


  // ============================================================
  // Channels
  // ============================================================

  function renderChannels() {
    const tbody = el("ch-tbody");

    if (!tbody) return;

    if (!channels.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="5"
              class="text-center py-6 text-muted">
            ${t("No channels")}
          </td>
        </tr>
      `;

      syncMobileCards("ch-tbody", "ch-cards");
      return;
    }


    tbody.innerHTML = channels
      .map((c) => {
        return `
          <tr class="hover">
            <td class="font-mono text-caption text-muted">
              ${c.id}
            </td>

            <td class="font-medium">
              ${escapeHTML(c.name)}
            </td>

            <td>
              <span class="badge badge-outline badge-sm">
                ${escapeHTML(c.type)}
              </span>
            </td>

            <td
              class="text-caption font-mono truncate max-w-[14rem]"
              title="${escapeHTML(c.url)}"
            >
              ${escapeHTML(c.url)}
            </td>

            <td>
              ${badgeOn(c.enabled)}
            </td>

            <td class="text-right whitespace-nowrap">
              <button
                type="button"
                class="btn btn-square w-7 h-7 btn-ch-edit"
                data-id="${c.id}"
              >
                ${iconEdit()}
              </button>

              <button
                type="button"
                class="btn btn-square w-7 h-7 text-error btn-ch-del"
                data-id="${c.id}"
              >
                ${iconDelete()}
              </button>
            </td>
          </tr>
        `;
      })
      .join("");
    syncMobileCards("ch-tbody", "ch-cards");
  }


  // ============================================================
  // Notifications
  // ============================================================

  function templateName(id) {
    return (
      templates.find(
        (t) => t.id === id,
      )?.name ||
      `#${id}`
    );
  }


  function channelName(id) {
    return (
      channels.find(
        (c) => c.id === id,
      )?.name ||
      `#${id}`
    );
  }


  /**
   * Prefer nested Out objects; fall back to id lookup.
   */
  function formatTemplateLabels(n) {
    if (
      Array.isArray(n.templates) &&
      n.templates.length
    ) {
      return n.templates
        .map(
          (t) =>
            t.name ||
            `#${t.id}`,
        )
        .join(", ");
    }


    const ids =
      n.template_ids ||
      (
        n.template_id != null
          ? [n.template_id]
          : []
      );


    if (!ids.length) {
      return "—";
    }


    return ids
      .map((id) =>
        templateName(Number(id)),
      )
      .join(", ");
  }


  function formatChannelLabels(n) {
    if (
      Array.isArray(n.channels) &&
      n.channels.length
    ) {
      return n.channels
        .map(
          (c) =>
            c.name ||
            `#${c.id}`,
        )
        .join(", ");
    }


    const ids =
      n.channel_ids ||
      (
        n.channel_id != null
          ? [n.channel_id]
          : []
      );


    if (!ids.length) {
      return "—";
    }


    return ids
      .map((id) =>
        channelName(Number(id)),
      )
      .join(", ");
  }


  function setMultiSelectValues(
    selectEl,
    ids,
  ) {
    if (!selectEl) {
      return;
    }


    const want =
      new Set(
        (ids || []).map(String),
      );


    Array.from(
      selectEl.options,
    ).forEach((opt) => {
      opt.selected =
        want.has(opt.value);
    });
  }


  function getMultiSelectValues(
    selectEl,
  ) {
    if (!selectEl) {
      return [];
    }


    return Array.from(
      selectEl.selectedOptions,
    )
      .map(
        (o) => Number(o.value),
      )
      .filter(
        (n) => Number.isFinite(n),
      );
  }


  function renderNotifications() {
    const tbody = el("ntf-tbody");

    if (!tbody) {
      syncMobileCards("ntf-tbody", "ntf-cards");
      return;
    }


    if (!notifications.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6"
              class="text-center py-6 text-muted">
            ${t("No notifications")}
          </td>
        </tr>
      `;

      return;
    }


    tbody.innerHTML = notifications
      .map((n) => {
        const tplLabel =
          formatTemplateLabels(n);

        const chLabel =
          formatChannelLabels(n);


        return `
          <tr class="hover">
            <td class="font-mono text-caption text-muted">
              ${n.id}
            </td>

            <td class="font-medium">
              ${escapeHTML(n.name)}
            </td>

            <td
              class="text-body max-w-[12rem] truncate"
              title="${escapeHTML(tplLabel)}"
            >
              ${escapeHTML(tplLabel)}
            </td>

            <td
              class="text-body max-w-[14rem] truncate"
              title="${escapeHTML(chLabel)}"
            >
              ${escapeHTML(chLabel)}
            </td>

            <td>
              ${badgeOn(n.enabled)}
            </td>

            <td class="text-right whitespace-nowrap">
              <button
                type="button"
                class="btn btn-square w-7 h-7 btn-ntf-edit"
                data-id="${n.id}"
              >
                ${iconEdit()}
              </button>

              <button
                type="button"
                class="btn btn-square w-7 h-7 text-error btn-ntf-del"
                data-id="${n.id}"
              >
                ${iconDelete()}
              </button>
            </td>
          </tr>
        `;
      })
      .join("");
    syncMobileCards("ntf-tbody", "ntf-cards");
  }


  function fillSelects() {
    const tplSel =
      el("ntf-form-template");

    const chSel =
      el("ntf-form-channel");


    if (tplSel) {
      tplSel.innerHTML = templates
        .map(
          (t) => `
            <option value="${t.id}">
              ${escapeHTML(t.name)}
            </option>
          `,
        )
        .join("");
    }


    if (chSel) {
      chSel.innerHTML = channels
        .map(
          (c) => `
            <option value="${c.id}">
              ${escapeHTML(c.name)}
              (${escapeHTML(c.type)})
            </option>
          `,
        )
        .join("");
    }


    const typeSel =
      el("ch-form-type");


    if (
      typeSel &&
      !typeSel.dataset.ready
    ) {
      typeSel.innerHTML =
        CHANNEL_TYPES
          .map(
            (t) => `
              <option value="${t}">
                ${t}
              </option>
            `,
          )
          .join("");

      typeSel.dataset.ready = "1";
    }
  }


  // ============================================================
  // Modals
  // ============================================================

  function openTplModal(row) {
    editing = {
      kind: "template",
      row,
    };


    el("tpl-modal-title").textContent =
      row
        ? t("Edit template #{{id}}", { id: row.id })
        : t("New Template");


    const form = el("tpl-form");

    form.reset();


    form.elements.namedItem(
      "name",
    ).value =
      row?.name || "";


    form.elements.namedItem(
      "description",
    ).value =
      row?.description || "";


    form.elements.namedItem(
      "enabled",
    ).checked =
      row
        ? !!row.enabled
        : true;


    form.elements.namedItem(
      "content_title",
    ).value =
      row?.content?.title || "";


    form.elements.namedItem(
      "content_body",
    ).value =
      row?.content?.body || "";


    el("tpl-modal")?.showModal?.();
  }


  function openChModal(row) {
    editing = {
      kind: "channel",
      row,
    };


    el("ch-modal-title").textContent =
      row
        ? t("Edit channel #{{id}}", { id: row.id })
        : t("New Channel");


    const form = el("ch-form");

    form.reset();


    form.elements.namedItem(
      "name",
    ).value =
      row?.name || "";


    form.elements.namedItem(
      "type",
    ).value =
      row?.type || "webhook";


    form.elements.namedItem(
      "url",
    ).value =
      row?.url || "";


    form.elements.namedItem(
      "enabled",
    ).checked =
      row
        ? !!row.enabled
        : true;


    el("ch-modal")?.showModal?.();
  }


  async function openNtfModal(row) {
    editing = {
      kind: "notification",
      row,
    };


    fillSelects();


    el("ntf-modal-title").textContent =
      row
        ? t("Edit notification #{{id}}", { id: row.id })
        : t("New Notification");


    const form = el("ntf-form");

    form.reset();


    form.elements.namedItem(
      "name",
    ).value =
      row?.name || "";


    form.elements.namedItem(
      "enabled",
    ).checked =
      row
        ? !!row.enabled
        : true;


    let detail = row;


    if (row?.id != null) {
      try {
        detail =
          await service.getNotification(
            row.id,
          );

      } catch (err) {
        console.warn(
          "[settings] getNotification failed, using list row",
          err,
        );

        detail = row;
      }
    }


    const templateIds =
      Array.isArray(
        detail?.template_ids,
      ) &&
        detail.template_ids.length
        ? detail.template_ids

        : Array.isArray(
          detail?.templates,
        )
          ? detail.templates.map(
            (t) => t.id,
          )

          : detail?.template_id != null
            ? [detail.template_id]

            : [];


    const channelIds =
      Array.isArray(
        detail?.channel_ids,
      ) &&
        detail.channel_ids.length
        ? detail.channel_ids

        : Array.isArray(
          detail?.channels,
        )
          ? detail.channels.map(
            (c) => c.id,
          )

          : detail?.channel_id != null
            ? [detail.channel_id]

            : [];


    setMultiSelectValues(
      el("ntf-form-template"),
      templateIds,
    );


    setMultiSelectValues(
      el("ntf-form-channel"),
      channelIds,
    );


    el("ntf-modal")?.showModal?.();
  }


  // ============================================================
  // Reload
  // ============================================================

  async function reloadAll() {
    try {
      await loadOpsSettings();


      const [
        t,
        c,
        n,
      ] = await Promise.all([
        service.listTemplates(),
        service.listChannels(),
        service.listNotifications(),
      ]);


      templates = t;
      channels = c;
      notifications = n;


      fillSelects();

      renderTemplates();
      renderChannels();
      renderNotifications();


      const counts = {
        "settings-tpl-count":
          templates.length,

        "settings-ch-count":
          channels.length,

        "settings-ntf-count":
          notifications.length,
      };


      for (
        const [id, count]
        of Object.entries(counts)
      ) {
        const node = el(id);

        if (node) {
          node.textContent =
            String(count);
        }
      }

    } catch (e) {
      console.error(e);

      showToast(
        e.message ||
        t("Failed to load settings data"),
        "error",
      );
    }
  }


  // ============================================================
  // Event binding
  // ============================================================

  /** Re-paint Updates card status (and control values) after language change. */
  let paintUpdateSettingsStatus = () => {};
  let updateCronMount = null;

  function bindUpdateSettings() {
    const cronInput = el("update-cron");
    const cronPreset = el("update-cron-preset");
    const cronRow = el("update-cron-row");
    const toast = el("update-toast-enabled");
    const checkButton = el("update-check-now");
    const status = el("update-check-status");
    const modeRadios = [...(document.querySelectorAll('input[name="ui.update_check.mode"]') || [])];
    if (!cronInput || !toast || !checkButton || !modeRadios.length) return;

    const selectedMode = () => modeRadios.find((r) => r.checked)?.value || "cron";

    const syncModeUi = (mode) => {
      if (cronRow) cronRow.classList.toggle("hidden", mode !== "cron");
      cronInput.disabled = mode !== "cron";
      if (cronPreset) cronPreset.disabled = mode !== "cron";
    };

    updateCronMount = mountCronInput({
      input: cronInput,
      preset: cronPreset,
      previewEl: el("update-cron-preview"),
      errorEl: el("update-cron-error"),
      warningEl: el("update-cron-warn"),
      preview: async (cron, signal) => {
        const base = String(apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
        const res = await fetchWithApiAuth(`${base}/api/v1/config/schedule-rules/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "cron_window",
            expression: cron,
            duration_minutes: 1,
          }),
          signal,
        });
        let data = {};
        try {
          data = await res.json();
        } catch (_) {
          data = {};
        }
        if (data && Object.prototype.hasOwnProperty.call(data, "valid")) return data;
        if (!res.ok) return { valid: false, errors: [{ code: "cron_syntax_invalid" }], next: [], warnings: [] };
        return { valid: true, next: Array.isArray(data?.next) ? data.next : [], warnings: [], errors: [] };
      },
    });

    const formatWhen = (ms) => {
      try {
        return new Date(ms).toLocaleString(getLanguage?.() || undefined);
      } catch {
        return new Date(ms).toLocaleString();
      }
    };

    const paint = () => {
      const mode = selectedMode();
      for (const radio of modeRadios) radio.disabled = false;
      syncModeUi(mode);
      const checkedAt = getLastUpdateCheckAt();
      const last = checkedAt
        ? t("Last attempted: {{time}}", { time: formatWhen(checkedAt) })
        : t("No release check attempted yet");
      const error = getLastUpdateCheckError();
      const nextAt = getNextUpdateCheckAt();
      let next;
      if (mode === "system") next = t("Next check: when System Information is opened");
      else if (nextAt) next = t("Next scheduled check: {{time}}", { time: formatWhen(nextAt) });
      else next = t("Next scheduled check: not scheduled");
      const failed = error ? t("Last check failed: {{error}}", { error }) : "";
      const checkStatus = failed
        ? t("{{last}} · {{failed}} · {{next}}", { last, failed, next })
        : t("{{last}} · {{next}}", { last, next });
      const skipped = getSkippedUpdateVersion();
      status.textContent = skipped
        ? `${checkStatus}\n${t("Skipped version: {{version}}", { version: skipped })}`
        : checkStatus;
    };
    paintUpdateSettingsStatus = paint;
    window.addEventListener("ug:update-toast-dismissed", paint);

    for (const radio of modeRadios) {
      radio.addEventListener("change", () => {
        syncModeUi(selectedMode());
      });
    }
    checkButton.addEventListener("click", async () => {
      checkButton.disabled = true;
      status.textContent = t("Checking for updates…");
      try {
        // Prefer the Settings API client (correct api_base_url + auth), not a bare footer fetch.
        if (service?.checkUpdates) {
          const raw = await service.checkUpdates({ force: true, source: "manual" });
          applyUpdateStatusSnapshot?.(raw, { notify: true, ignoreReminder: true });
          refreshUpdateUi();
          const errMsg = raw?.state?.last_error || "";
          const checkedAt = raw?.state?.last_attempt_at || 0;
          status.textContent = errMsg
            ? t("Update check failed: {{error}}", { error: errMsg })
            : (checkedAt
              ? t("Last checked: {{time}}", { time: formatWhen(checkedAt) })
              : t("Unable to check for updates"));
        } else {
          await checkLatestRelease({ force: true, source: "manual" });
          refreshUpdateUi();
          const checkedAt = getLastUpdateCheckAt();
          const error = getLastUpdateCheckError();
          status.textContent = error
            ? t("Update check failed: {{error}}", { error })
            : (checkedAt ? t("Last checked: {{time}}", { time: formatWhen(checkedAt) }) : t("Unable to check for updates"));
        }
      } catch (err) {
        status.textContent = t("Update check failed: {{error}}", { error: err?.message || String(err) });
      } finally {
        checkButton.disabled = false;
        paint();
      }
    });

    // After settings form fill, re-sync mode UI and status from server snapshot.
    paint();
    void (async () => {
      try {
        setUpdateApiBase(apiBase);
        if (service?.getUpdatesStatus) {
          const raw = await service.getUpdatesStatus();
          applyUpdateStatusSnapshot?.(raw);
          if (raw?.policy?.cron) {
            await updateCronMount?.setValue(raw.policy.cron);
          }
        } else {
          await refreshUpdateStatus?.();
        }
      } catch (_) { /* offline / older backend */ }
      paint();
    })();
  }


  function bind() {
    bindListEditors();
    bindUpdateSettings();
    bindThemeSelectPreview();
    bindOpsNavigationFlush();

    // Advanced controls remain in the form while hidden so normal load/save
    // collection and CRUD behavior is unchanged.
    bindAdvancedToggle({ button: el("btn-settings-advanced") });

    /*
     * IMPORTANT:
     *
     * StatusBarDensityControl is NOT initialized here.
     *
     * It depends on settingsTree returned by the API and is
     * initialized by loadOpsSettings().
     */


    // There is no Save button: an edit is saved when it is committed, when focus leaves its card, or when the
    // page or tab is left. A submit (for example Enter in a field) only flushes what is still pending.
    el("ops-settings-form")
      ?.addEventListener(
        "submit",
        (e) => {
          e.preventDefault();
          void flushPendingOpsSaves();
        },
      );


    attachScheduleEditors();




const form =
      el("ops-settings-form");


    if (form) {

      /*
       * Text inputs only emit change on blur; track dirty on input so
       * navigation flush can persist in-flight edits.
       */
      form.addEventListener(
        "input",
        (e) => {
          const field =
            e.target.closest(
              "[name]",
            );

          if (!field) {
            return;
          }

          // Browser-local update prefs are not server settings — do not mark ops cards dirty.
          const path = field.getAttribute("name") || "";
          if (!path.includes(".")) {
            return;
          }

          const card =
            field.closest(
              "[data-ops-card]",
            );

          if (!card) {
            return;
          }

          dirtyOpsCards.add(
            card.dataset.opsCard,
          );
        },
      );

      /*
       * Any form element change.
       *
       * StatusBarDensityControl is not part of this form,
       * so it does not participate in this dirty tracking.
       */
      form.addEventListener(
        "change",
        (e) => {
          const field =
            e.target.closest(
              "[name]",
            );


          if (!field) {
            return;
          }

          // Browser-local update prefs (no server path) — handled by bindUpdateSettings only.
          const fieldName = field.getAttribute("name") || "";
          if (!fieldName.includes(".")) {
            return;
          }

          if (e.detail?.proxyChangesSaved) {
            dirtyOpsCards.delete(field.closest("[data-ops-card]")?.dataset.opsCard);
            return;
          }

          const card =
            field.closest(
              "[data-ops-card]",
            );


          if (!card) {
            return;
          }


          const name =
            card.dataset.opsCard;


          /*
           * List editor changes (schedules, module levels, proxies,
           * recovery notify) are saved immediately when their value
           * is committed.
           */
          if (
            field.matches(
              Object.values(LIST_EDITOR_FIELDS).join(", "),
            )
          ) {
            dirtyOpsCards.add(name);

            saveOpsCard(name);

            return;
          }


          /*
           * Normal form fields:
           * mark card dirty only.
           */
          dirtyOpsCards.add(name);
        },
      );


      /*
       * Card focus tracking.
       */
      form
        .querySelectorAll(
          "[data-ops-card]",
        )
        .forEach((card) => {
          const name =
            card.dataset.opsCard;


          card.addEventListener(
            "focusin",
            () => {
              activeOps = name;
            },
          );


          /*
           * Save dirty card when focus leaves the card.
           */
          card.addEventListener(
            "focusout",
            (e) => {
              const next =
                e.relatedTarget;


              /*
               * Focus is still inside this card.
               */
              if (
                next &&
                card.contains(next)
              ) {
                return;
              }


              /*
               * Nothing changed.
               */
              if (
                !dirtyOpsCards.has(name)
              ) {
                return;
              }


              saveOpsCard(name);
            },
          );
        });
    }


    // ==========================================================
    // App config
    // ==========================================================

    el("btn-config-reload")
      ?.addEventListener(
        "click",
        () => loadAppConfig(),
      );


    el("btn-config-export")
      ?.addEventListener(
        "click",
        async () => {
          const btn =
            el("btn-config-export");


          if (btn) {
            btn.disabled = true;
          }


          try {
            const snap =
              await service.seedExport();


            const blob =
              new Blob(
                [
                  JSON.stringify(
                    snap,
                    null,
                    2,
                  ),
                ],
                {
                  type: "application/json",
                },
              );


            const a =
              document.createElement(
                "a",
              );


            a.href =
              URL.createObjectURL(
                blob,
              );


            a.download =
              "uptime-guard-settings-snapshot.json";


            a.click();


            URL.revokeObjectURL(
              a.href,
            );


            showToast(
              t("Snapshot exported"),
              "success",
            );

          } catch (err) {
            showToast(
              err.message ||
              t("Export failed"),
              "error",
            );

          } finally {
            if (btn) {
              btn.disabled = false;
            }
          }
        },
      );


    el("btn-config-import")
      ?.addEventListener(
        "click",
        async () => {
          const mode =
            el("seed-import-mode")
              ?.value ||
            "merge";


          if (
            !confirm(
              t("Seed Import mode={{mode}}.\n\nmerge=only missing keys; replace=overwrite; empty=only if DB empty.\n\nPaste was replaced by: use last Export file via prompt.", { mode }),
            )
          ) {
            return;
          }


          const raw =
            prompt(
              t("Paste snapshot JSON (from Seed Export), or leave empty to import code defaults merge:"),
            );


          let body = {};


          if (
            raw &&
            raw.trim()
          ) {
            try {
              body =
                JSON.parse(raw);

            } catch {
              showToast(
                t("Invalid JSON"),
                "error",
              );

              return;
            }

          } else {
            body = {
              settings: {},
            };
          }


          const btn =
            el("btn-config-import");


          if (btn) {
            btn.disabled = true;
          }


          try {
            const res =
              await service.seedImport(
                body,
                mode,
              );


            showToast(
              res?.message ||
              t("Imported ({{mode}})", { mode }),
              "success",
            );


            await reloadAll();

          } catch (err) {
            showToast(
              err.message ||
              t("Import failed"),
              "error",
            );

          } finally {
            if (btn) {
              btn.disabled = false;
            }
          }
        },
      );


    // ==========================================================
    // Template buttons
    // ==========================================================

    el("btn-tpl-new")
      ?.addEventListener(
        "click",
        () => openTplModal(null),
      );


    el("btn-ch-new")
      ?.addEventListener(
        "click",
        () => openChModal(null),
      );


    el("btn-ntf-new")
      ?.addEventListener(
        "click",
        () => openNtfModal(null),
      );




    // ==========================================================
    // Template table
    // ==========================================================

    el("tpl-tbody")
      ?.addEventListener(
        "click",
        async (e) => {
          const btn =
            e.target.closest(
              "button",
            );


          if (!btn) {
            return;
          }


          const id =
            Number(btn.dataset.id);


          const row =
            templates.find(
              (x) => x.id === id,
            );


          if (
            btn.classList.contains(
              "btn-tpl-edit",
            )
          ) {
            openTplModal(row);
          }


          if (
            btn.classList.contains(
              "btn-tpl-del",
            )
          ) {
            if (
              !confirm(
                t("Delete template «{{name}}»?", { name: row?.name }),
              )
            ) {
              return;
            }


            try {
              await service.deleteTemplate(
                id,
              );


              showToast(
                t("Template deleted"),
                "success",
              );


              await reloadAll();

            } catch (err) {
              showToast(
                err.message,
                "error",
              );
            }
          }
        },
      );


    // ==========================================================
    // Channel table
    // ==========================================================

    el("ch-tbody")
      ?.addEventListener(
        "click",
        async (e) => {
          const btn =
            e.target.closest(
              "button",
            );


          if (!btn) {
            return;
          }


          const id =
            Number(btn.dataset.id);


          const row =
            channels.find(
              (x) => x.id === id,
            );


          if (
            btn.classList.contains(
              "btn-ch-edit",
            )
          ) {
            openChModal(row);
          }


          if (
            btn.classList.contains(
              "btn-ch-del",
            )
          ) {
            if (
              !confirm(
                t("Delete channel «{{name}}»?", { name: row?.name }),
              )
            ) {
              return;
            }


            try {
              await service.deleteChannel(
                id,
              );


              showToast(
                t("Channel deleted"),
                "success",
              );


              await reloadAll();

            } catch (err) {
              showToast(
                err.message,
                "error",
              );
            }
          }
        },
      );


    // ==========================================================
    // Notification table
    // ==========================================================

    el("ntf-tbody")
      ?.addEventListener(
        "click",
        async (e) => {
          const btn =
            e.target.closest(
              "button",
            );


          if (!btn) {
            return;
          }


          const id =
            Number(btn.dataset.id);


          const row =
            notifications.find(
              (x) => x.id === id,
            );


          if (
            btn.classList.contains(
              "btn-ntf-edit",
            )
          ) {
            openNtfModal(row);
          }


          if (
            btn.classList.contains(
              "btn-ntf-del",
            )
          ) {
            if (
              !confirm(
                t("Delete notification «{{name}}»?", { name: row?.name }),
              )
            ) {
              return;
            }


            try {
              await service.deleteNotification(
                id,
              );


              showToast(
                t("Notification deleted"),
                "success",
              );


              await reloadAll();

            } catch (err) {
              showToast(
                err.message,
                "error",
              );
            }
          }
        },
      );


    // ==========================================================
    // Template form
    // ==========================================================

    el("tpl-form")
      ?.addEventListener(
        "submit",
        async (e) => {
          e.preventDefault();


          const fd =
            new FormData(e.target);


          /*
           * Match NotificationTemplate model:
           * name, description, enabled, content{title,body}
           *
           * Never send id — DB SERIAL assigns it.
           */
          const body = {
            name:
              String(
                fd.get("name") ||
                "",
              ).trim(),

            description:
              String(
                fd.get(
                  "description",
                ) || "",
              ).trim() || null,

            enabled:
              !!e.target.elements
                .namedItem(
                  "enabled",
                ).checked,

            content: {
              title:
                String(
                  fd.get(
                    "content_title",
                  ) || "",
                ),

              body:
                String(
                  fd.get(
                    "content_body",
                  ) || "",
                ),
            },
          };


          if (!body.name) {
            showToast(
              t("name is required"),
              "error",
            );

            return;
          }


          try {
            if (editing.row) {
              await service.updateTemplate(
                editing.row.id,
                body,
              );

            } else {
              await service.createTemplate(
                body,
              );
            }


            el("tpl-modal")
              ?.close?.();


            showToast(
              t("Template saved"),
              "success",
            );


            await reloadAll();

          } catch (err) {
            showToast(
              err.message ||
              t("Save failed"),
              "error",
            );
          }
        },
      );


    // ==========================================================
    // Channel form
    // ==========================================================

    el("ch-form")
      ?.addEventListener(
        "submit",
        async (e) => {
          e.preventDefault();


          const fd =
            new FormData(e.target);


          const body = {
            name:
              String(
                fd.get("name") ||
                "",
              ).trim(),

            type:
              String(
                fd.get("type") ||
                "unknown",
              ),

            url:
              String(
                fd.get("url") ||
                "",
              ).trim(),

            enabled:
              !!e.target.elements
                .namedItem(
                  "enabled",
                ).checked,
          };


          if (
            !body.name ||
            !body.url
          ) {
            showToast(
              t("name and url are required"),
              "error",
            );

            return;
          }


          try {
            if (editing.row) {
              await service.updateChannel(
                editing.row.id,
                body,
              );

            } else {
              await service.createChannel(
                body,
              );
            }


            el("ch-modal")
              ?.close?.();


            showToast(
              t("Channel saved"),
              "success",
            );


            await reloadAll();

          } catch (err) {
            showToast(
              err.message,
              "error",
            );
          }
        },
      );


    // ==========================================================
    // Notification form
    // ==========================================================

    el("ntf-form")
      ?.addEventListener(
        "submit",
        async (e) => {
          e.preventDefault();


          const template_ids =
            getMultiSelectValues(
              el(
                "ntf-form-template",
              ),
            );


          const channel_ids =
            getMultiSelectValues(
              el(
                "ntf-form-channel",
              ),
            );


          const body = {
            name:
              String(
                new FormData(
                  e.target,
                ).get("name") ||
                "",
              ).trim(),

            template_ids,

            channel_ids,

            enabled:
              !!e.target.elements
                .namedItem(
                  "enabled",
                ).checked,
          };


          if (
            !body.name ||
            !template_ids.length ||
            !channel_ids.length
          ) {
            showToast(
              t("name, at least one template and one channel are required"),
              "error",
            );

            return;
          }


          try {
            if (editing.row) {
              await service.updateNotification(
                editing.row.id,
                body,
              );

            } else {
              await service.createNotification(
                body,
              );
            }


            el("ntf-modal")
              ?.close?.();


            showToast(
              t("Notification saved"),
              "success",
            );


            await reloadAll();

          } catch (err) {
            showToast(
              err.message ||
              t("Save failed"),
              "error",
            );
          }
        },
      );


    // ==========================================================
    // Modal cancel
    // ==========================================================

    el("btn-tpl-cancel")
      ?.addEventListener(
        "click",
        () =>
          el(
            "tpl-modal",
          )?.close?.(),
      );


    el("btn-ch-cancel")
      ?.addEventListener(
        "click",
        () =>
          el(
            "ch-modal",
          )?.close?.(),
      );


    el("btn-ntf-cancel")
      ?.addEventListener(
        "click",
        () =>
          el(
            "ntf-modal",
          )?.close?.(),
      );
  }


  // ============================================================
  // Lifecycle
  // ============================================================

  async function start(config = {}) {
    if (config.api_base_url) {
      setApiBase(
        config.api_base_url,
      );
    }
    // Keep update-check fetches on the API host (never the static web origin).
    setUpdateApiBase(config.api_base_url || apiBase);


    bind();

await reloadAll();
  }


  window.addEventListener("ug:languagechange", () => {
    try { paintSettingsMetaBar(); } catch (_) { }
    try { paintTimeWindowSummaries(); } catch (_) { }
    try { paintSettingsStaticNotes(); } catch (_) { }
    try { statusBarDensityControl?.refreshI18nLabels?.(); } catch (_) { }
    try { paintUpdateSettingsStatus(); } catch (_) { }
  });
  // Initial pass for notes that use data-i18n-note
  try { paintSettingsStaticNotes(); } catch (_) { }


  return {
    start,
    reload: reloadAll,
    setApiBase,
    destroy,
    flushPendingOpsSaves,
    hasPendingOpsSaves,
    showGroup,
  };
}
