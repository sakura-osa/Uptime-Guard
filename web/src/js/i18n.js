/**
 * Uptime Guard i18n runtime — built on i18next.
 *
 * Stack
 * -----
 * - i18next                       (core: lookup, interpolation, CLDR plurals, fallback)
 * - i18next-browser-languagedetector (localStorage -> navigator detection)
 * - A ~15-line fetch backend plugin that lazily loads /locales/<lng>.json
 *   (only the active language + the "en" fallback are ever downloaded).
 *
 * Both libraries are vendored under ./vendor (the frontend has no bundler).
 * Refresh them with `npm run vendor:i18n` (see web/scripts/vendor-i18n.mjs).
 *
 * Key model
 * ---------
 * Natural-language keys ("Save", "{{count}} checks"): keySeparator and
 * nsSeparator are disabled so punctuation inside a key is safe. English is the
 * source of truth (locales/en.json). Plurals use the i18next v4 JSON format
 * (`key_one` / `key_other` ... selected through Intl.PluralRules).
 *
 * Public API (unchanged for existing call sites)
 * ----------------------------------------------
 *   initI18n()                    idempotent; await before first render
 *   t(key, options?, fallback?)   also t(key, fallbackString)
 *   setLanguage(code)             persists the explicit choice in localStorage
 *   getLanguage() / getSupportedLanguages() / getMissingKeys()
 *   onLanguageChange(cb)          subscribe; also fires window "ug:languagechange"
 *
 * DOM layer
 * ---------
 * - `data-i18n="Key"`                     -> textContent
 * - `data-i18n="[title]Key;[placeholder]Key2;Text key"`  (attribute targets)
 * - `data-i18n-opts='{"count":3}'`        -> interpolation options
 * - `data-i18n-ignore`                    -> subtree is never touched
 * - Legacy literal matching: text nodes / title / aria-label / placeholder / alt /
 *   data-tip whose exact English text is a key in en.json are translated
 *   automatically. Every node/attribute remembers its English source, so
 *   language switches are lossless and app-side updates are never clobbered.
 */
import i18next from "./vendor/i18next.js";
import LanguageDetector from "./vendor/i18nextBrowserLanguageDetector.js";
import { takeEarlyResponse } from "./api/earlyRequests.js";

const STORAGE_KEY = "UG_Language";
const LOCALE_BASE = "/locales";
const FALLBACK_LANGUAGE = "en";
const DOM_ATTRS = ["title", "aria-label", "placeholder", "alt", "data-tip"];
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "CODE", "PRE", "TEXTAREA", "NOSCRIPT"]);

/** Filled from locales/manifest.json (single source of truth for the language list). */
const LOCALES = { en: { label: "English", nativeLabel: "English", dir: "ltr" } };

// Browser language tags that should map onto a differently-named catalogue.
const LANGUAGE_ALIASES = {
  "zh-hk": "zh-TW",
  "zh-mo": "zh-TW",
  "zh-hant": "zh-TW",
  "zh-sg": "zh-CN",
  "zh-hans": "zh-CN",
  "ja-jp": "ja",
  "jp": "ja",
};


/**
 * Inline SVG circular flags (emoji regional indicators often render as
 * "us"/"cn"/"tw" text on Linux servers / minimal font stacks).
 * Sized to match theme-controller btn-sm btn-square icon (~1rem).
 */
const FLAG_SVG = {
  en: `<svg viewBox="0 0 32 32" class="h-full w-full" aria-hidden="true">
  <clipPath id="ug-flag-clip-en"><circle cx="16" cy="16" r="15.2"/></clipPath>
  <g clip-path="url(#ug-flag-clip-en)">
    <rect width="32" height="32" fill="#B22234"/>
    <path fill="#fff" d="M0 3.7h32v3.7H0zm0 7.4h32v3.7H0zm0 7.4h32v3.7H0zm0 7.4h32v3.7H0z"/>
    <rect width="14" height="17" fill="#3C3B6E"/>
  </g>
  <circle cx="16" cy="16" r="15.4" fill="none" stroke="currentColor" stroke-opacity=".15"/>
</svg>`,

  "zh-CN": `<svg viewBox="0 0 32 32" class="h-full w-full" aria-hidden="true">
  <clipPath id="ug-flag-clip-cn"><circle cx="16" cy="16" r="15.2"/></clipPath>
  <g clip-path="url(#ug-flag-clip-cn)">
    <rect width="32" height="32" fill="#DE2910"/>
    <polygon fill="#FFDE00" points="8,4 9.2,7.6 13,7.6 10,9.8 11.2,13.4 8,11.2 4.8,13.4 6,9.8 3,7.6 6.8,7.6"/>
  </g>
  <circle cx="16" cy="16" r="15.4" fill="none" stroke="currentColor" stroke-opacity=".15"/>
</svg>`,

  "zh-TW": `<svg viewBox="0 0 32 32" class="h-full w-full" aria-hidden="true">
  <clipPath id="ug-flag-clip-tw"><circle cx="16" cy="16" r="15.2"/></clipPath>
  <g clip-path="url(#ug-flag-clip-tw)">
    <rect width="32" height="32" fill="#FE0000"/>
    <rect width="16" height="16" fill="#000095"/>
    <circle cx="8" cy="8" r="4.2" fill="#fff"/>
    <circle cx="8" cy="8" r="2.4" fill="#000095"/>
  </g>
  <circle cx="16" cy="16" r="15.4" fill="none" stroke="currentColor" stroke-opacity=".15"/>
</svg>`,
  ja: `<svg viewBox="0 0 32 32" class="h-full w-full" aria-hidden="true">
  <clipPath id="ug-flag-clip-ja"><circle cx="16" cy="16" r="15.2"/></clipPath>
  <g clip-path="url(#ug-flag-clip-ja)">
    <rect width="32" height="32" fill="#fff"/>
    <circle cx="16" cy="16" r="6.4" fill="#BC002D"/>
  </g>
  <circle cx="16" cy="16" r="15.4" fill="none" stroke="currentColor" stroke-opacity=".15"/>
</svg>`,

};

/** Circular flag badge matching theme-controller btn-sm btn-square footprint. */
function flagBadge(code, { sizeClass = "h-4 w-4" } = {}) {
  const svg = FLAG_SVG[code];
  if (!svg) {
    return `<span class="inline-flex items-center justify-center ${sizeClass} rounded-full overflow-hidden shrink-0 text-muted" aria-hidden="true">
      <svg viewBox="0 0 32 32" class="h-full w-full" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="16" cy="16" r="13"/><ellipse cx="16" cy="16" rx="6" ry="13"/><path d="M3 16h26M5 9h22M5 23h22"/>
      </svg>
    </span>`;
  }
  // 保持 clipPath id 唯一
  const uid = `f${Math.random().toString(36).slice(2, 8)}`;
  const html = svg
    .replace(/ug-flag-clip-en/g, `${uid}-en`)
    .replace(/ug-flag-clip-cn/g, `${uid}-cn`)
    .replace(/ug-flag-clip-tw/g, `${uid}-tw`)
    .replace(/ug-flag-clip-ja/g, `${uid}-ja`);
  return `<span class="inline-flex items-center justify-center ${sizeClass} rounded-full overflow-hidden shrink-0" aria-hidden="true">${html}</span>`;
}

const MISSING_KEYS = new Set();
const SOURCE_KEYS = new Set(); // keys of en.json, used by the legacy literal matcher
let language = FALLBACK_LANGUAGE;
let initPromise = null;
let observer = null;
const changeListeners = new Set();

const localeCodes = () => Object.keys(LOCALES);

export function getSupportedLanguages() {
  return localeCodes().map((code) => ({ code, ...LOCALES[code] }));
}

export function getLanguage() {
  return language;
}

export function getMissingKeys() {
  return [...MISSING_KEYS];
}

/** Escape hatch for advanced use (formatters, getFixedT, ...). */
export const i18n = i18next;

export function onLanguageChange(callback) {
  changeListeners.add(callback);
  return () => changeListeners.delete(callback);
}

// ---------------------------------------------------------------------------
// Backend + language detection
// ---------------------------------------------------------------------------

/** Minimal i18next backend plugin: GET /locales/<lng>.json. */
const FetchBackend = {
  type: "backend",
  init() { },
  read(lng, _ns, callback) {
    // "no-cache" = always revalidate (ETag) so a new release never serves stale strings.
    takeEarlyResponse(`locale:${lng}`)
      .then((early) => early ?? fetch(`${LOCALE_BASE}/${lng}.json`, { cache: "no-cache" }))
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => callback(null, data))
      .catch((error) => {
        console.warn(`[i18n] Failed to load ${lng} resources:`, error);
        callback(error, false);
      });
  },
};

/** Map a detected browser tag (zh-HK, zh-Hant-TW, en-GB ...) to a supported catalogue code. */
function normalizeDetected(code) {
  if (!code || typeof code !== "string") return code;
  const supported = localeCodes();
  const parts = code.toLowerCase().split("-");
  // Try the full tag first, then progressively drop the last subtag (zh-hant-tw -> zh-hant -> zh).
  for (let n = parts.length; n >= 1; n -= 1) {
    const candidate = parts.slice(0, n).join("-");
    const exact = supported.find((c) => c.toLowerCase() === candidate);
    if (exact) return exact;
    const alias = LANGUAGE_ALIASES[candidate];
    if (alias && LOCALES[alias]) return alias;
  }
  const base = parts[0];
  const sameBase = supported.find((c) => c.toLowerCase().startsWith(`${base}-`));
  return sameBase || code;
}

async function loadManifest() {
  try {
    // index.html already requested the manifest while this bundle was loading.
    const response =
      (await takeEarlyResponse("manifest")) ??
      (await fetch(`${LOCALE_BASE}/manifest.json`, { cache: "no-cache" }));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = await response.json();
    if (manifest && manifest.languages && typeof manifest.languages === "object") {
      for (const key of Object.keys(LOCALES)) delete LOCALES[key];
      Object.assign(LOCALES, manifest.languages);
      if (!LOCALES[FALLBACK_LANGUAGE]) {
        LOCALES[FALLBACK_LANGUAGE] = { label: "English", nativeLabel: "English", dir: "ltr" };
      }
    }
  } catch (error) {
    console.warn("[i18n] Failed to load locale manifest, falling back to English only:", error);
  }
}

// ---------------------------------------------------------------------------
// t()
// ---------------------------------------------------------------------------

function formatPlain(text, options) {
  return String(text).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, name) =>
    options && Object.prototype.hasOwnProperty.call(options, name) ? String(options[name]) : match
  );
}

/**
 * Marks a string as a translation key WITHOUT translating it (gettext's N_).
 * Use it for module-level constants, then call t(constant) where it is shown:
 *   const LABELS = { up: N_("Up") };   ...   t(LABELS.up)
 * The extractor and linter treat N_("...") exactly like t("...").
 */
export const N_ = (key) => key;

/**
 * Translate a key. Signatures (i18next-style plus the legacy fallback forms):
 *   t(key)
 *   t(key, { count, ...vars })
 *   t(key, fallbackString)
 *   t(key, options, fallbackString)
 */
export function t(key, optionsOrFallback, maybeFallback) {
  const options =
    optionsOrFallback && typeof optionsOrFallback === "object" && !Array.isArray(optionsOrFallback)
      ? optionsOrFallback
      : {};
  const fallback = typeof optionsOrFallback === "string" ? optionsOrFallback : maybeFallback;
  if (key == null || key === "") return fallback ?? "";

  if (!i18next.isInitialized) return formatPlain(fallback ?? key, options);

  const result = i18next.t(key, fallback !== undefined ? { ...options, defaultValue: fallback } : options);
  if (typeof window !== "undefined" && window.UG_I18N_DEBUG) debugLookup(key, options);
  return typeof result === "string" ? result : String(result ?? key);
}

function debugLookup(key, options) {
  const exists = i18next.exists(key, { ...options, lng: language, fallbackLng: [] });
  if (exists) return;
  const missingEverywhere = !i18next.exists(key, { ...options, lng: FALLBACK_LANGUAGE, fallbackLng: [] });
  const id = `${language}:${key}`;
  if (MISSING_KEYS.has(id)) return;
  MISSING_KEYS.add(id);
  console.warn(
    missingEverywhere
      ? `[i18n] Key missing from every catalogue: ${JSON.stringify(key)}`
      : `[i18n] Untranslated in ${language} (using English): ${JSON.stringify(key)}`
  );
}

// ---------------------------------------------------------------------------
// DOM layer
// ---------------------------------------------------------------------------

// Pre-paint translation (js/i18nPre.js): the active dictionary is saved after each successful init / language change.
const PRE_CACHE_KEY = "UG_I18N_PRE";
const PRE_HINT_KEY = "UG_I18N_HINT"; // read in <head>; tells the page to wait a few ms for i18nPre.js

function languageSignature() {
  try {
    return localStorage.getItem(STORAGE_KEY) || (navigator.languages || [navigator.language]).join(",");
  } catch {
    return "";
  }
}

/** Saves the active non-English dictionary for the next page load; clears it for English. Runs when idle. */
function persistPreTranslation() {
  const run = () => {
    try {
      if (language === FALLBACK_LANGUAGE) {
        localStorage.removeItem(PRE_CACHE_KEY);
        localStorage.removeItem(PRE_HINT_KEY);
        return;
      }
      const dict = i18next.getResourceBundle(language, "translation");
      if (!dict) return;
      const payload = JSON.stringify({
        lng: language,
        dir: LOCALES[language]?.dir === "rtl" ? "rtl" : "ltr",
        sig: languageSignature(),
        dict,
      });
      if (localStorage.getItem(PRE_CACHE_KEY) !== payload) localStorage.setItem(PRE_CACHE_KEY, payload);
      localStorage.setItem(PRE_HINT_KEY, language);
    } catch {
      // storage full / unavailable: the page simply translates after load, as before
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 2000 });
  else setTimeout(run, 200);
}

const textState = new WeakMap(); // Text node -> { source, applied }
const attrState = new WeakMap(); // Element   -> Map(attr -> { source, applied })

function rebuildSourceKeys() {
  SOURCE_KEYS.clear();
  const bundle = i18next.getResourceBundle(FALLBACK_LANGUAGE, "translation") || {};
  for (const key of Object.keys(bundle)) SOURCE_KEYS.add(key);
}

function isLegacyKey(text) {
  return SOURCE_KEYS.has(text);
}

function translateTextNode(node) {
  if (!node || node.nodeType !== Node.TEXT_NODE) return;
  const parent = node.parentElement;
  if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest("[data-i18n-ignore]")) return;

  let state = textState.get(node);
  if (!state) {
    // Translated before paint by js/i18nPre.js: keep its original English as the source.
    const early = window.__ugPre?.text.get(node);
    if (early && node.nodeValue === early.applied) {
      state = { source: early.source, applied: early.applied };
      textState.set(node, state);
    }
  }
  // First sighting, or the app rewrote the node since we last touched it: re-capture the source.
  if (!state || node.nodeValue !== state.applied) {
    state = { source: node.nodeValue, applied: node.nodeValue };
    textState.set(node, state);
  }
  const raw = state.source;
  const trimmed = raw.trim();
  if (!trimmed || !isLegacyKey(trimmed)) return;

  const start = raw.indexOf(trimmed);
  const next = raw.slice(0, start) + t(trimmed) + raw.slice(start + trimmed.length);
  if (node.nodeValue !== next) node.nodeValue = next;
  state.applied = next;
}

function translateAttribute(element, attr, explicitKey) {
  if (!element.hasAttribute(attr)) return;
  let map = attrState.get(element);
  if (!map) attrState.set(element, (map = new Map()));
  const current = element.getAttribute(attr);
  let state = map.get(attr);
  if (!state) {
    const early = window.__ugPre?.attr.get(element)?.get(attr);
    if (early && early.applied === current) {
      state = { source: early.source, applied: early.applied };
      map.set(attr, state);
    }
  }
  if (!state || current !== state.applied) {
    state = { source: current, applied: current };
    map.set(attr, state);
  }
  const key = explicitKey || state.source;
  if (!key || (!explicitKey && !isLegacyKey(key))) return;
  const next = t(key, parseOptions(element));
  if (current !== next) element.setAttribute(attr, next);
  state.applied = next;
}

function parseOptions(element) {
  const raw = element.getAttribute("data-i18n-opts");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Parse `[attr]key;[attr2]key2;text key` (loc-i18next style).
 * A spec with no `[attr]` target at all is ONE plain key, so a sentence containing ";" is not torn apart.
 */
function parseDataI18n(spec) {
  const raw = String(spec);
  if (!/(^|;)\s*\[[\w:-]+\]/.test(raw)) return [{ attr: null, key: raw.trim() }];
  const targets = [];
  for (const part of raw.split(";")) {
    const piece = part.trim();
    if (!piece) continue;
    const m = piece.match(/^\[([\w:-]+)\]([\s\S]*)$/);
    if (m) targets.push({ attr: m[1], key: m[2].trim() });
    else targets.push({ attr: null, key: piece });
  }
  return targets;
}

function translateElement(element) {
  if (!(element instanceof Element) || element.hasAttribute("data-i18n-ignore") || SKIP_TAGS.has(element.tagName)) return;

  if (element.hasAttribute("data-i18n")) {
    const options = parseOptions(element);
    for (const { attr, key } of parseDataI18n(element.getAttribute("data-i18n"))) {
      if (attr) {
        if (!element.hasAttribute(attr)) element.setAttribute(attr, key);
        translateAttribute(element, attr, key);
      } else {
        const original = element.getAttribute("data-i18n-default") || element.textContent || key;
        if (!element.hasAttribute("data-i18n-default")) element.setAttribute("data-i18n-default", original);
        const next = t(key, options, original);
        if (element.textContent !== next) element.textContent = next;
      }
    }
  }

  for (const attr of DOM_ATTRS) translateAttribute(element, attr);

  for (const child of element.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) translateTextNode(child);
    else if (child.nodeType === Node.ELEMENT_NODE) translateElement(child);
  }
}

/** <title> lives in <head>, outside the observed <body>: translate it explicitly. */
let titleState = null;
function translateDocumentTitle() {
  const el = document.querySelector("head > title");
  if (!el) return;
  if (!titleState || el.textContent !== titleState.applied) {
    titleState = { source: el.textContent.trim(), applied: el.textContent };
  }
  const next = isLegacyKey(titleState.source) ? t(titleState.source) : titleState.applied;
  if (el.textContent !== next) el.textContent = next;
  titleState.applied = next;
}

/**
 * Text of an element as originally written (English source), ignoring any translation the DOM layer applied.
 * Use it when code needs to capture a label once and re-translate it later (e.g. sortable table headers).
 */
export function getSourceText(element) {
  let out = "";
  const visit = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const state = textState.get(node);
      out += state && node.nodeValue === state.applied ? state.source : node.nodeValue;
    } else {
      node.childNodes.forEach(visit);
    }
  };
  visit(element);
  return out;
}

function startObserver() {
  if (observer) observer.disconnect();
  let queued = new Set();
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    const batch = queued;
    queued = new Set();
    for (const target of batch) {
      if (!target.isConnected) continue;
      if (target.nodeType === Node.TEXT_NODE) translateTextNode(target);
      else translateElement(target);
    }
  };
  observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "characterData") queued.add(mutation.target);
      else if (mutation.type === "attributes") queued.add(mutation.target);
      else for (const node of mutation.addedNodes) queued.add(node);
    }
    if (!scheduled && queued.size) {
      scheduled = true;
      queueMicrotask(flush);
    }
    // installControls()/updateLanguageControls() are NOT called here: they mutate the
    // observed tree and would feed the observer back into itself.
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [...DOM_ATTRS, "data-i18n"],
  });
}


function updateLanguageControls() {
  document.querySelectorAll("[data-ug-language-select]").forEach((select) => {
    select.value = language;
    select.setAttribute("aria-label", t("Language", {}, "Language"));
    select.title = t("Switch language", {}, "Switch language");
  });
  // Settings panel label: "Language" / "选择语言" / "選擇語言" in the active language
  document.querySelectorAll("[data-ug-language-settings] [data-ug-language-label], [data-ug-language-settings] > label").forEach((label) => {
    label.textContent = t("Language", {}, "Language");
  });
  document.querySelectorAll("[data-ug-language-menu]").forEach((menu) => {
    const current = menu.querySelector("[data-ug-language-current]");
    if (current) current.textContent = LOCALES[language]?.nativeLabel || language;
    // Menu title row: translated "Language" for the *selected* locale
    const heading = menu.querySelector("[data-ug-language-heading], .menu-title");
    if (heading) heading.textContent = t("Language", {}, "Language");
    // Trigger shows current language flag (circular, theme-button size)
    const trigger = menu.querySelector("[data-ug-language-button]");
    if (trigger) {
      trigger.innerHTML = flagBadge(language, { sizeClass: "h-4 w-4" });
      trigger.title = t("Switch language", {}, "Switch language");
      trigger.setAttribute("aria-label", t("Switch language", {}, "Switch language"));
    }
    menu.querySelectorAll("[data-ug-language-option]").forEach((option) => {
      const selected = option.dataset.ugLanguageOption === language;
      option.setAttribute("aria-checked", selected ? "true" : "false");
      // Match the primary menu's selected-item treatment: highlight the active
      // option instead of showing a checkmark.
      // Same selected treatment as theme-mode-option / main nav.
      option.classList.toggle("bg-base-content/20", selected);
      option.classList.toggle("font-semibold", selected);
    });
  });
}




function makeLanguageSelect({ className = "select select-bordered select-xs w-auto max-w-40" } = {}) {
  const select = document.createElement("select");
  select.className = className;
  select.setAttribute("data-ug-language-select", "");
  select.setAttribute("data-i18n-ignore", "");
  for (const locale of getSupportedLanguages()) {
    const option = document.createElement("option");
    option.value = locale.code;
    option.textContent = locale.nativeLabel;
    select.append(option);
  }
  select.addEventListener("change", () => setLanguage(select.value));
  return select;
}

export function createLanguageMenu() {
  const wrapper = document.createElement("details");
  wrapper.className = "dropdown dropdown-bottom dropdown-end relative z-[120]";
  wrapper.setAttribute("data-ug-language-menu", "");
  wrapper.setAttribute("data-i18n-ignore", "");

  const trigger = document.createElement("summary");
  // Same footprint as theme mode trigger: btn-ghost btn-sm btn-square
  trigger.className = "btn btn-ghost btn-sm btn-square list-none";
  trigger.setAttribute("data-ug-language-button", "");
  trigger.setAttribute("aria-label", t("Switch language", {}, "Switch language"));
  trigger.title = t("Switch language", {}, "Switch language");
  trigger.innerHTML = flagBadge(language, { sizeClass: "h-4 w-4" });

  const list = document.createElement("ul");
  list.className =
    "dropdown-content menu bg-base-100 rounded-box z-[11000] w-44 p-2 shadow-sm";
  list.setAttribute("role", "menu");

  const heading = document.createElement("li");
  heading.className = "menu-title text-caption";
  heading.setAttribute("data-ug-language-heading", "");
  // "Language" / "选择语言" / "選擇語言" for the *currently selected* language
  heading.textContent = t("Language", {}, "Language");
  list.append(heading);

  for (const locale of getSupportedLanguages()) {
    const item = document.createElement("li");
    const option = document.createElement("button");
    option.type = "button";
    option.dataset.ugLanguageOption = locale.code;
    option.setAttribute("role", "menuitemradio");
    option.className = "flex items-center gap-2";

    const flagWrap = document.createElement("span");
    flagWrap.innerHTML = flagBadge(locale.code, { sizeClass: "h-4 w-4" });
    const flag = flagWrap.firstElementChild || flagWrap;

    const label = document.createElement("span");
    label.textContent = locale.nativeLabel;

    option.append(flag, label);

    // Use pointerdown (not click). On iOS Safari / mobile Chrome, focusing a
    // <summary>/<details> then tapping a menu button fires focusout with
    // relatedTarget=null *before* click; the old handler closed the menu and
    // the click never reached setLanguage. pointerdown runs first and is reliable
    // on both desktop and touch.
    option.addEventListener("pointerdown", (event) => {
      // Only primary button / touch; ignore right-click etc.
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      wrapper.open = false;
      void setLanguage(locale.code);
    });
    item.append(option);
    list.append(item);
  }

  // Close when focus truly leaves the dropdown. On mobile, relatedTarget is often
  // null during a control tap — ignore those so we don't steal the interaction.
  // (Language option closes itself via pointerdown above.)
  wrapper.addEventListener("focusout", (event) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget && wrapper.contains(nextTarget)) return;
    // Mobile taps frequently report relatedTarget === null while the pointer is
    // still inside the menu; do not close in that case.
    if (!nextTarget) return;

    queueMicrotask(() => {
      if (!wrapper.contains(document.activeElement)) {
        wrapper.open = false;
      }
    });
  });

  // Click outside (capture) — works when focusout is a no-op on touch.
  const onPointerDownOutside = (event) => {
    if (!wrapper.open) return;
    if (wrapper.contains(event.target)) return;
    wrapper.open = false;
  };
  document.addEventListener("pointerdown", onPointerDownOutside, true);
  // Mark for potential cleanup if the control is ever torn down.
  wrapper._ugLangOutside = onPointerDownOutside;

  // Allow Escape to close the menu and return focus to the trigger.
  wrapper.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;

    wrapper.open = false;
    trigger.focus();
    event.preventDefault();
    event.stopPropagation();
  });

  wrapper.append(trigger, list);
  return wrapper;
}

export function destroyLanguageMenu(menu) {
  if (!menu?._ugLangOutside) return;
  document.removeEventListener("pointerdown", menu._ugLangOutside, true);
  delete menu._ugLangOutside;
}



function installControls() {
  const header = document.querySelector(".dashboard-header");
  const right = header?.lastElementChild;
  if (right && !right.querySelector("[data-ug-language-menu]")) {
    right.prepend(createLanguageMenu());
  }
  const settingsPanel = document.getElementById("panel-settings");
  if (settingsPanel) {
    // Preferred: admin.html declares a [data-ug-language-settings] slot inside the Appearance card
    // (first form-control); only the <select> is injected, styled like its sibling selects.
    const slot = settingsPanel.querySelector("[data-ug-language-settings]");
    if (slot && !slot.querySelector("[data-ug-language-select]")) {
      const select = makeLanguageSelect({ className: "select select-bordered select-sm w-full mt-1" });
      const note = slot.querySelector("[data-i18n-note]");
      if (note) slot.insertBefore(select, note);
      else slot.append(select);
    } else if (!slot) {
      // Fallback for pages without the slot: a standalone row at the top of the settings panel.
      const wrapper = document.createElement("div");
      wrapper.className =
        "flex items-center justify-between gap-3 rounded-lg border border-base-content/10 bg-base-100/40 px-3 py-2 mb-3";
      wrapper.setAttribute("data-ug-language-settings", "");
      wrapper.setAttribute("data-i18n-ignore", "");
      const label = document.createElement("label");
      label.className = "text-body font-medium";
      label.setAttribute("data-ug-language-label", "");
      label.textContent = t("Language", {}, "Language");
      wrapper.append(label, makeLanguageSelect());
      settingsPanel.prepend(wrapper);
    }
  }

}


function applyLanguage(lng) {
  language = lng;
  persistPreTranslation();
  document.documentElement.lang = lng;
  document.documentElement.dir = i18next.dir(lng) === "rtl" || LOCALES[lng]?.dir === "rtl" ? "rtl" : "ltr";
  if (document.body) {
    translateElement(document.body);
    translateDocumentTitle();
    updateLanguageControls();
  }
}

/** Switch language (loads the catalogue on demand) and persist the explicit choice. */
export async function setLanguage(nextLanguage) {
  if (!Object.prototype.hasOwnProperty.call(LOCALES, nextLanguage) || nextLanguage === language) return;
  await initI18n();
  try {
    localStorage.setItem(STORAGE_KEY, nextLanguage);
  } catch {
    // storage unavailable (private mode) – language still switches for this session
  }
  await i18next.changeLanguage(nextLanguage);
  document.querySelectorAll("[data-ug-language-menu]").forEach((menu) => {
    menu.open = false;
  });
}

async function doInit() {
  await loadManifest();
  await i18next
    .use(LanguageDetector)
    .use(FetchBackend)
    .init({
      fallbackLng: FALLBACK_LANGUAGE,
      supportedLngs: localeCodes(),
      load: "currentOnly",
      ns: ["translation"],
      defaultNS: "translation",
      // Natural-language keys: punctuation inside a key must never be parsed.
      keySeparator: false,
      nsSeparator: false,
      interpolation: { escapeValue: false }, // call sites escape when building HTML
      returnNull: false,
      detection: {
        order: ["localStorage", "navigator"],
        lookupLocalStorage: STORAGE_KEY,
        caches: [], // only an explicit user choice is persisted (see setLanguage)
        convertDetectedLanguage: normalizeDetected,
      },
    });

  rebuildSourceKeys();
  language = i18next.resolvedLanguage || FALLBACK_LANGUAGE;

  i18next.on("languageChanged", (lng) => {
    applyLanguage(i18next.resolvedLanguage || lng);
    window.dispatchEvent(new CustomEvent("ug:languagechange", { detail: { language } }));
    for (const callback of changeListeners) {
      try {
        callback(language);
      } catch (error) {
        console.error("[i18n] onLanguageChange listener failed:", error);
      }
    }
  });

  document.documentElement.lang = language;
  document.documentElement.dir = LOCALES[language]?.dir === "rtl" ? "rtl" : "ltr";
  translateElement(document.body);
  translateDocumentTitle();
  installControls();
  updateLanguageControls();
  startObserver();
  persistPreTranslation();
  return { t, setLanguage, getLanguage, getSupportedLanguages, getMissingKeys, onLanguageChange, i18n };
}

export function initI18n() {
  if (!initPromise) initPromise = doInit();
  return initPromise;
}
