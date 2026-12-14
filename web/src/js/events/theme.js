/**
 * Theme mode across dashboard + admin + reports.
 *
 * Persisted selection (one key, one of 4 explicit values, or unset):
 *   localStorage[UG_ThemeSelection] = "light" | "dark" | "system" | "auto" | (absent)
 *
 * - "light" / "dark"  — fixed, user-picked. Stays until changed again.
 * - "system"          — follows the OS/browser color-scheme preference
 *                        (prefers-color-scheme), live.
 * - "auto"            — switches between light/dark by local time of day
 *                        (approximate sunrise/sunset), live.
 * - unset             — no personal preference yet: follow the site's
 *                        `ui.default_theme` (Settings → Appearance) live,
 *                        whatever type it is. If the admin changes the
 *                        site default later, users with no selection of
 *                        their own pick that up automatically.
 *
 * The 4-option menu in the header (see bindTheme) is the only way a
 * selection gets written — picking any of the 4 options is always an
 * explicit, sticky choice. There's no separate "explicit override" flag:
 * the presence/absence of UG_ThemeSelection *is* the signal, which is
 * what makes the system/auto ↔ manual relationship simple and standard
 * (same model as GitHub's Appearance settings / VS Code's theme sync).
 *
 * Concrete DaisyUI theme name for light/dark comes from site config:
 *   light_theme / dark_theme
 */

import { t } from "../i18n.js";
import {
  THEME_STORAGE_KEY,
  THEME_MODE_STORAGE_KEY,
  THEME_MODE_EXPLICIT_STORAGE_KEY,
  THEME_SELECTION_STORAGE_KEY,
  THEME_EFFECTIVE_STORAGE_KEY,
  AUTO_DAY_START_HOUR,
  AUTO_NIGHT_START_HOUR,

} from "../config/constants.js";

export const FALLBACK_LIGHT = "corporate";
export const FALLBACK_DARK = "dim";

const MODES = ["light", "dark", "system", "auto"];
const MODE_LABELS = { light: "Light", dark: "Dark", system: "System", auto: "Auto" };
const modeLabel = (m) => t(MODE_LABELS[m] || m);

// Auto mode has no geolocation to compute a real sunrise/sunset, so it
// approximates "day" as this local (browser-timezone) hour range.
// const AUTO_DAY_START_HOUR = 6;
// const AUTO_NIGHT_START_HOUR = 18;

function computeSystemMode() {
  try {
    if (typeof window !== "undefined" && window.matchMedia) {
      return window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
    }
  } catch {
    /* ignore */
  }
  return "light";
}

function computeAutoMode() {
  try {
    const hour = new Date().getHours();
    return hour >= AUTO_DAY_START_HOUR && hour < AUTO_NIGHT_START_HOUR
      ? "light"
      : "dark";
  } catch {
    return "light";
  }
}

/** Resolve "light"|"dark"|"system"|"auto" to a concrete light/dark mode. */
function resolveDynamicMode(selection) {
  if (selection === "system") return computeSystemMode();
  if (selection === "auto") return computeAutoMode();
  return selection === "dark" ? "dark" : "light";
}

function readSelection() {
  try {
    const v = localStorage.getItem(THEME_SELECTION_STORAGE_KEY);
    return MODES.includes(v) ? v : null;
  } catch {
    return null;
  }
}

function writeSelection(selection) {
  try {
    if (MODES.includes(selection)) {
      localStorage.setItem(THEME_SELECTION_STORAGE_KEY, selection);
    }
  } catch {
    /* ignore */
  }
}

/**
 * One-time migration from the older two-key scheme this project shipped
 * briefly (UG_ThemeMode + UG_ThemeModeExplicit) into the single
 * UG_ThemeSelection key. Safe to run on every load: no-ops once migrated.
 */
function migrateLegacySelection() {
  try {
    if (localStorage.getItem(THEME_SELECTION_STORAGE_KEY)) return;
    const wasExplicit =
      localStorage.getItem(THEME_MODE_EXPLICIT_STORAGE_KEY) === "1";
    const legacyMode = localStorage.getItem(THEME_MODE_STORAGE_KEY);
    if (wasExplicit && (legacyMode === "light" || legacyMode === "dark")) {
      localStorage.setItem(THEME_SELECTION_STORAGE_KEY, legacyMode);
    }
    localStorage.removeItem(THEME_MODE_EXPLICIT_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function writeStoredThemeName(theme) {
  try {
    if (theme) localStorage.setItem(THEME_STORAGE_KEY, String(theme));
  } catch {
    /* ignore */
  }
}

/**
 * @param {object|null|undefined} config
 */
export function resolveThemePair(config) {
  const cfg = config || {};
  const light =
    (cfg.light_theme && String(cfg.light_theme).trim()) || FALLBACK_LIGHT;
  const dark =
    (cfg.dark_theme && String(cfg.dark_theme).trim()) || FALLBACK_DARK;
  const modeRaw = String(cfg.default_theme || "light").trim().toLowerCase();
  const defaultMode = MODES.includes(modeRaw) ? modeRaw : "light";
  return { light, dark, defaultMode };
}

export function setDocumentTheme(theme) {
  if (typeof document === "undefined" || !theme) return;
  document.documentElement.setAttribute("data-theme", String(theme));
}

/** Live-preview any concrete theme name (used while hovering a theme-name select). */
export function beginThemePreview(themeName) {
  if (!themeName) return;
  setDocumentTheme(String(themeName));
}

/** No-op kept for API compatibility (no DaisyUI theme-controller input exists anymore). */
export function endThemePreview() {
  /* nothing to restore — see beginThemePreview */
}

/** Current effective light/dark mode, independent of any DOM control. */
export function getThemeControllerMode() {
  const cfg =
    (typeof window !== "undefined" ? window.APP_CONFIG : null) || {};
  const { defaultMode } = resolveThemePair(cfg);
  migrateLegacySelection();
  const selection = readSelection();
  return resolveDynamicMode(selection || defaultMode);
}

/**
 * Apply a concrete theme name for a given light/dark mode (used when
 * previewing/committing a specific DaisyUI theme *name*, not a mode
 * selection — the mode itself is unchanged by this call).
 */
export function applyThemeForMode(mode, themeName) {
  if (mode !== "light" && mode !== "dark") return;
  if (!themeName) return;
  setDocumentTheme(String(themeName));
  writeStoredThemeName(String(themeName));
}

/**
 * Resolve the effective mode (personal selection, else live site default)
 * and apply the matching concrete theme.
 */
export function applyPersistedTheme(opts = {}) {
  const config =
    opts.config ||
    (typeof window !== "undefined" ? window.APP_CONFIG : null) ||
    {};

  migrateLegacySelection();

  const { light, dark, defaultMode } = resolveThemePair(config);
  const selection = readSelection();
  const effectiveSelection = selection || defaultMode;
  const mode = resolveDynamicMode(effectiveSelection);
  const theme = mode === "dark" ? dark : light;

  setDocumentTheme(theme);
  writeStoredThemeName(theme);

  return {
    theme,
    light,
    dark,
    defaultMode,
    selection,
    effectiveSelection,
    mode,
    isDynamic: effectiveSelection === "system" || effectiveSelection === "auto",
  };
}

/**
 * Keep a "system"/"auto" effective selection live: reapply as the OS
 * preference or time-of-day changes. Torn down (see bindTheme) the
 * moment the user picks a fixed light/dark mode from the menu.
 */
function bindDynamicMode({ effectiveSelection, light, dark, onChange } = {}) {
  if (typeof window === "undefined") return () => {};

  function reapply() {
    const mode = resolveDynamicMode(effectiveSelection);
    const theme = mode === "dark" ? dark : light;
    setDocumentTheme(theme);
    writeStoredThemeName(theme);
    onChange?.();
  }

  const unbinders = [];

  if (effectiveSelection === "system" && window.matchMedia) {
    let mql = null;
    try {
      mql = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      mql = null;
    }
    if (mql) {
      const handler = () => reapply();
      if (mql.addEventListener) mql.addEventListener("change", handler);
      else if (mql.addListener) mql.addListener(handler); // legacy Safari
      unbinders.push(() => {
        if (mql.removeEventListener) mql.removeEventListener("change", handler);
        else if (mql.removeListener) mql.removeListener(handler);
      });
    }
  }

  if (effectiveSelection === "auto") {
    const intervalId = setInterval(reapply, 60 * 1000);
    unbinders.push(() => clearInterval(intervalId));
  }

  return function unbindDynamic() {
    unbinders.forEach((fn) => fn());
  };
}

/**
 * Remember which icon the trigger shows: the html attribute drives the CSS that picks it before JS runs
 * (`html[data-theme-selection]` rules in input.css) and the storage key lets the next page load do the same.
 */
function rememberEffectiveSelection(selection) {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme-selection", selection);
  try {
    localStorage.setItem(THEME_EFFECTIVE_STORAGE_KEY, selection);
  } catch {
    /* storage is optional */
  }
}

/**
 * Bind the 4-option theme menu (.theme-mode-option / .theme-mode-icon,
 * see admin.html/index.html/reports.html) if present in `root`.
 */
function bindThemeModeMenu({ root, onSelect } = {}) {
  const scope = root || (typeof document !== "undefined" ? document : null);
  if (!scope) return { paint() {}, unbind() {} };

  const options = [...scope.querySelectorAll(".theme-mode-option")];
  const icons = [...scope.querySelectorAll(".theme-mode-icon")];
  const trigger = scope.querySelector(".theme-mode-trigger");

  let lastSelection = null;

  function paint(effectiveSelection) {
    lastSelection = effectiveSelection;
    rememberEffectiveSelection(effectiveSelection);
    for (const opt of options) {
      const match = opt.dataset.themeMode === effectiveSelection;
      opt.classList.toggle("bg-base-content/20", match);
      opt.classList.toggle("font-semibold", match);
    }
    for (const icon of icons) {
      icon.classList.toggle("hidden", icon.dataset.iconFor !== effectiveSelection);
    }
    if (trigger) {
      trigger.title = t("Theme: {{mode}}", { mode: modeLabel(effectiveSelection) });
    }
  }

  // The trigger's title is text produced with t(); write it again when the language changes.
  const onLanguageChange = () => {
    if (lastSelection) paint(lastSelection);
  };
  if (typeof window !== "undefined") window.addEventListener("ug:languagechange", onLanguageChange);

  const handlers = [];
  for (const opt of options) {
    const handler = (event) => {
      event.preventDefault();
      onSelect?.(opt.dataset.themeMode);
      (scope.activeElement || document.activeElement)?.blur?.();
    };
    opt.addEventListener("click", handler);
    handlers.push([opt, handler]);
  }

  return {
    paint,
    unbind() {
      if (typeof window !== "undefined") window.removeEventListener("ug:languagechange", onLanguageChange);
      for (const [opt, handler] of handlers) {
        opt.removeEventListener("click", handler);
      }
    },
  };
}

/**
 * Wire up the whole theme mode experience for a page: apply the initial
 * theme, bind the 4-option menu (if present), and keep system/auto live.
 *
 * @param {object} [opts]
 * @param {ReturnType<import('../state/store.js').createStore>} [opts.store]
 * @param {object} [opts.config]
 * @param {ParentNode} [opts.root] - scope to find `.theme-mode-*` elements in
 */
export function bindTheme({ store = null, config = null, root = null } = {}) {
  if (typeof document === "undefined") return () => {};

  const scope = root || document;
  const cfg =
    config ||
    (typeof window !== "undefined" ? window.APP_CONFIG : null) ||
    {};

  const pair = resolveThemePair(cfg);
  let light = pair.light;
  let dark = pair.dark;
  if (store?.getThemeLight) {
    const d = store.getThemeLight();
    if (d.lightTheme) light = String(d.lightTheme).trim() || light;
    if (d.darkTheme) dark = String(d.darkTheme).trim() || dark;
  }
  if (cfg.light_theme) light = String(cfg.light_theme).trim() || light;
  if (cfg.dark_theme) dark = String(cfg.dark_theme).trim() || dark;

  const mergedConfig = { ...cfg, light_theme: light, dark_theme: dark };

  let dynamicUnbind = () => {};

  function setupDynamic(state) {
    dynamicUnbind();
    dynamicUnbind = state.isDynamic
      ? bindDynamicMode({
          effectiveSelection: state.effectiveSelection,
          light: state.light,
          dark: state.dark,
          onChange: () => menu.paint(state.effectiveSelection),
        })
      : () => {};
  }

  const menu = bindThemeModeMenu({
    root: scope,
    onSelect: (selection) => {
      writeSelection(selection);
      const applied = applyPersistedTheme({ config: mergedConfig });
      menu.paint(applied.effectiveSelection);
      setupDynamic(applied);
      if (store?.saveTheme) store.saveTheme(applied.theme);
    },
  });

  const initial = applyPersistedTheme({ config: mergedConfig });
  menu.paint(initial.effectiveSelection);
  setupDynamic(initial);

  return function unbind() {
    dynamicUnbind();
    menu.unbind();
  };
}
