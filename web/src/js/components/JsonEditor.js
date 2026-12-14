/**
 * JsonEditor
 * ----------------------------------------------------------------
 * Attaches a click-to-open modal JSON editor to any readonly single-line
 * text input. Mirrors the ScheduleEditor interaction pattern.
 *
 * Usage:
 *   <script type="module">
 *     import { attach } from './json-editor.js';
 *     attach('#extra-headers', {
 *       title: "Edit extra headers",
 *       compact: true,
 *       indent: 2,
 *       placeholder: '{\n  "key": "value"\n}',
 *       validate: (value) => (Array.isArray(value) ? "Must be an object, not an array" : null),
 *     });
 *   </script>
 *
 * Options:
 *   title       string    modal heading (default "Edit JSON")
 *   compact     boolean   save minified JSON back to the input (default true).
 *                         false keeps the pretty-printed formatting.
 *   indent      number    spaces used for pretty-print while editing (default 2)
 *   placeholder string    textarea placeholder when the input starts empty
 *   allowEmpty  boolean   if true, an empty field saves back as "" instead of
 *                         requiring valid JSON (default true)
 *   validate    function  (parsedValue) => string | null, extra validation
 *                         beyond "is this valid JSON"
 *
 * NOTE ON STYLING / THEMING:
 * Elements are styled with inline CSS (not class names) so the modal always
 * renders even if this file's classes never got scanned into the host's
 * Tailwind build. To still match the host's active daisyUI theme, actual
 * colors are not hardcoded: on first use (and whenever the theme changes)
 * this module renders a handful of hidden probe elements using daisyUI's
 * *utility* classes (bg-base-100, text-base-content, bg-primary, etc. --
 * these class names are stable across daisyUI v2-v5, only their internal
 * CSS-variable implementation differs) and reads back the browser's
 * resolved colors via getComputedStyle. Those resolved colors are then
 * applied as inline styles. If daisyUI isn't present/active at all, the
 * probe comes back transparent and a neutral dark palette is used instead.
 * A MutationObserver on <html>'s "data-theme"/"class" attributes re-probes
 * and re-applies colors whenever the host switches theme (e.g. light/dark
 * toggle), so the editor keeps following it live.
 */

import { t, N_ } from "../i18n.js";

const DEFAULTS = { title: N_("Edit JSON"), compact: true, indent: 2, placeholder: "", allowEmpty: true, validate: null };

const FONT = "font-family:var(--font-sans);";
const MONO = "font-family:var(--font-mono);";

// Neutral dark palette used only when daisyUI can't be detected at all.
const FALLBACK_THEME = {
  bg: "#0f172a",
  bgInput: "#020617",
  border: "#334155",
  text: "#e2e8f0",
  primary: "#0284c7",
  primaryText: "#ffffff",
  error: "#f87171",
  success: "#4ade80",
};

// ---------- theme probing ----------
let probeContainer = null;

function ensureProbeContainer() {
  if (probeContainer) return probeContainer;
  probeContainer = document.createElement("div");
  probeContainer.setAttribute("aria-hidden", "true");
  probeContainer.style.cssText = "position:fixed;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none;";
  document.body.appendChild(probeContainer);
  return probeContainer;
}

function probeColor(className, prop) {
  const container = ensureProbeContainer();
  const el = document.createElement("div");
  el.className = className;
  container.appendChild(el);
  const value = getComputedStyle(el)[prop];
  container.removeChild(el);
  return value;
}

function isUsableColor(value) {
  return !!value && value !== "rgba(0, 0, 0, 0)" && value !== "transparent";
}

function resolveTheme() {
  const bg = probeColor("bg-base-100", "backgroundColor");
  if (!isUsableColor(bg)) return FALLBACK_THEME; // daisyUI not active -> fall back

  const bgInput = probeColor("bg-base-200", "backgroundColor");
  const border = probeColor("border border-base-300", "borderTopColor");
  const text = probeColor("text-base-content", "color");
  const primary = probeColor("bg-primary", "backgroundColor");
  const primaryText = probeColor("text-primary-content", "color");
  const error = probeColor("text-error", "color");
  const success = probeColor("text-success", "color");

  return {
    bg,
    bgInput: isUsableColor(bgInput) ? bgInput : bg,
    border: isUsableColor(border) ? border : FALLBACK_THEME.border,
    text: isUsableColor(text) ? text : FALLBACK_THEME.text,
    primary: isUsableColor(primary) ? primary : FALLBACK_THEME.primary,
    primaryText: isUsableColor(primaryText) ? primaryText : "#ffffff",
    error: isUsableColor(error) ? error : FALLBACK_THEME.error,
    success: isUsableColor(success) ? success : FALLBACK_THEME.success,
  };
}

let theme = FALLBACK_THEME;

// Inline fallback for buttons/textarea, only used if the real daisyUI
// classes below turn out not to be compiled in this deployment after all.
function btnStyle({ variant = "default", size = "sm", square = false, disabled = false } = {}) {
  let s = `display:inline-flex;align-items:center;justify-content:center;gap:.25rem;border-radius:.5rem;cursor:pointer;line-height:1.2;box-sizing:border-box;${FONT}`;
  s += size === "xs" ? "font-size:var(--text-caption);padding:.2rem .5rem;" : "font-size:var(--text-caption);padding:.35rem .8rem;";
  if (square) s += "padding:.3rem;width:1.75rem;height:1.75rem;";
  if (variant === "primary") s += `border:1px solid ${theme.primary};background:${theme.primary};color:${theme.primaryText};`;
  else if (variant === "ghost") s += `border:1px solid transparent;background:transparent;color:${theme.text};`;
  else if (variant === "outline") s += `border:1px solid ${theme.border};background:transparent;color:${theme.text};`;
  else s += `border:1px solid ${theme.border};background:${theme.bgInput};color:${theme.text};`;
  if (disabled) s += "opacity:.35;cursor:not-allowed;";
  return s;
}

// ---------- shared DOM (built once, reused by every attached input) ----------
let dom = null;

function ensureDom() {
  if (dom) return dom;
  theme = resolveTheme();

  const wrap = document.createElement("div");
  wrap.innerHTML = `
    <div id="je-overlay" style="position:fixed;inset:0;z-index:2147483000;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.6);padding:1.5rem;">
      <div id="je-modal" style="display:flex;flex-direction:column;width:100%;max-width:38rem;border-radius:.75rem;box-shadow:0 25px 50px -12px rgba(0,0,0,.6);padding:1rem;box-sizing:border-box;${FONT}">
        <div style="display:flex;align-items:center;gap:.5rem;">
          <h3 id="je-title" style="font-size:var(--text-title);font-weight:600;margin:0;"></h3>
          <span id="je-status" class="text-success" style="margin-left:auto;${MONO}font-size:var(--text-caption);"></span>
          <button type="button" id="je-close" title="${t("Close")}" class="btn btn-ghost btn-sm btn-square">&#10005;</button>
        </div>

        <textarea id="je-textarea" spellcheck="false" rows="14"
          class="textarea"
          style="margin-top:.5rem;width:100%;flex:1;resize:vertical;${MONO}font-size:var(--text-body);line-height:1.6;box-sizing:border-box;"
        ></textarea>

        <p id="je-error" class="text-error" style="margin:.25rem 0 0;display:none;${MONO}font-size:var(--text-caption);white-space:pre-wrap;"></p>

        <div id="je-footer" style="margin-top:.75rem;display:flex;align-items:center;justify-content:space-between;gap:.5rem;padding-top:.75rem;">
          <button type="button" id="je-format" class="btn btn-outline btn-sm">${t("Format")}</button>
          <div style="margin-left:auto;display:flex;gap:.5rem;">
            <button type="button" id="je-cancel" class="btn btn-ghost btn-sm">${t("Cancel")}</button>
            <button type="button" id="je-save" class="btn btn-primary btn-sm">${t("Save")}</button>
          </div>
        </div>
      </div>
    </div>`;
  document.body.appendChild(wrap);

  dom = {
    overlay: wrap.querySelector("#je-overlay"),
    modal: wrap.querySelector("#je-modal"),
    title: wrap.querySelector("#je-title"),
    status: wrap.querySelector("#je-status"),
    textarea: wrap.querySelector("#je-textarea"),
    error: wrap.querySelector("#je-error"),
    footer: wrap.querySelector("#je-footer"),
    formatBtn: wrap.querySelector("#je-format"),
    cancelBtn: wrap.querySelector("#je-cancel"),
    saveBtn: wrap.querySelector("#je-save"),
    closeBtn: wrap.querySelector("#je-close"),
  };

  applyTheme();
  detectAndPatchComponents();
  bindStaticEvents();
  watchThemeChanges();
  return dom;
}

// The buttons/textarea above rely on real daisyUI classes ("btn",
// "btn-primary", "textarea-bordered", ...) rather than our own inline
// approximation, since those exact class strings are already used
// elsewhere in the host app and should already be compiled. As a safety
// net, verify the primary save button actually rendered a real color; if
// it didn't (this deployment truly never compiled these classes), fall
// back to the same probed-color inline styling used for the modal shell.
let usingRealComponents = true;
function detectAndPatchComponents() {
  const bg = getComputedStyle(dom.saveBtn).backgroundColor;
  usingRealComponents = isUsableColor(bg);
  if (usingRealComponents) return;

  dom.closeBtn.style.cssText = btnStyle({ variant: "ghost", size: "xs", square: true });
  dom.formatBtn.style.cssText = btnStyle({ variant: "outline", size: "xs" });
  dom.cancelBtn.style.cssText = btnStyle({ variant: "ghost" });
  dom.saveBtn.style.cssText = btnStyle({ variant: "primary" });
  dom.textarea.style.background = theme.bgInput;
  dom.textarea.style.color = theme.text;
  dom.textarea.style.border = `1px solid ${theme.border}`;
  dom.textarea.style.borderRadius = ".5rem";
  dom.textarea.style.padding = ".5rem .6rem";
  dom.error.style.color = theme.error;
  dom.status.style.color = theme.success;
}

// Re-applies `theme` to the modal shell's inline style. Called on first
// build and again whenever the host page's theme attribute changes.
function applyTheme() {
  if (!dom) return;
  dom.modal.style.background = theme.bg;
  dom.modal.style.color = theme.text;
  dom.footer.style.borderTop = `1px solid ${theme.border}`;

  // If the real daisyUI button/textarea classes are working, they already
  // follow theme changes on their own via CSS custom properties -- nothing
  // to do. Only the inline fallback needs to be re-applied by hand.
  if (!usingRealComponents) {
    dom.closeBtn.style.cssText = btnStyle({ variant: "ghost", size: "xs", square: true });
    dom.formatBtn.style.cssText = btnStyle({ variant: "outline", size: "xs" });
    dom.cancelBtn.style.cssText = btnStyle({ variant: "ghost" });
    dom.textarea.style.background = theme.bgInput;
    dom.textarea.style.color = theme.text;
    dom.textarea.style.border = `1px solid ${theme.border}`;
    const isValid = !dom.saveBtn.disabled;
    dom.saveBtn.style.cssText = btnStyle({ variant: "primary", disabled: !isValid });
    if (dom.status.textContent) dom.status.style.color = isValid ? theme.success : theme.error;
  }
}

let themeWatcherStarted = false;
function watchThemeChanges() {
  if (themeWatcherStarted) return;
  themeWatcherStarted = true;
  let debounce = null;
  const reapply = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      theme = resolveTheme();
      applyTheme();
    }, 50);
  };
  const observer = new MutationObserver(reapply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
  observer.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] });
}

// ---------- session state (one editor open at a time) ----------
let session = null; // { input, opts }
let debounceTimer = null;

function validateCurrent() {
  const d = ensureDom();
  const text = d.textarea.value;

  if (text.trim() === "") {
    if (session.opts.allowEmpty) {
      setStatus(true, t("empty"));
      return { ok: true, value: "" };
    }
    setStatus(false, t("empty"));
    showError(t("Value is required."));
    return { ok: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    setStatus(false, "invalid");
    showError(err.message);
    return { ok: false };
  }

  if (typeof session.opts.validate === "function") {
    const issue = session.opts.validate(parsed);
    if (issue) {
      setStatus(false, "invalid");
      showError(issue);
      return { ok: false };
    }
  }

  setStatus(true, describeType(parsed));
  hideError();
  return { ok: true, value: parsed };
}

function describeType(value) {
  if (Array.isArray(value)) return t("array · {{count}} item", { count: value.length });
  if (value !== null && typeof value === "object") {
    const n = Object.keys(value).length;
    return t("object · {{count}} key", { count: n });
  }
  return typeof value;
}

function setStatus(valid, label) {
  const d = ensureDom();
  d.status.textContent = valid ? label : "invalid";
  d.saveBtn.disabled = !valid;

  if (usingRealComponents) {
    d.status.classList.toggle("text-success", valid);
    d.status.classList.toggle("text-error", !valid);
  } else {
    d.status.style.color = valid ? theme.success : theme.error;
    d.saveBtn.style.cssText = btnStyle({ variant: "primary", disabled: !valid });
  }
}

function showError(msg) {
  const d = ensureDom();
  d.error.textContent = msg;
  d.error.style.display = "block";
}

function hideError() {
  ensureDom().error.style.display = "none";
}

function bindStaticEvents() {
  const d = dom;

  d.textarea.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(validateCurrent, 150);
  });

  // Tab inserts two spaces instead of moving focus out of the textarea.
  d.textarea.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const { selectionStart: s, selectionEnd: en, value } = d.textarea;
    d.textarea.value = value.slice(0, s) + "  " + value.slice(en);
    d.textarea.selectionStart = d.textarea.selectionEnd = s + 2;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(validateCurrent, 150);
  });

  d.formatBtn.addEventListener("click", () => {
    const result = validateCurrent();
    if (result.ok && result.value !== "") {
      d.textarea.value = JSON.stringify(result.value, null, session.opts.indent);
    }
  });

  d.closeBtn.addEventListener("click", closeModal);
  d.cancelBtn.addEventListener("click", closeModal);
  d.saveBtn.addEventListener("click", saveModal);
  d.overlay.addEventListener("mousedown", (e) => {
    if (e.target === d.overlay) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && session) closeModal();
  });
}

// ---------- modal lifecycle ----------
function openModal(input, opts) {
  const d = ensureDom();
  // Colors can drift from the theme's actual state between opens (e.g. the
  // host switched theme while this editor was never opened yet); re-probe
  // on every open so it's never stale.
  theme = resolveTheme();
  applyTheme();

  session = { input, opts };

  d.title.textContent = t(opts.title);
  d.textarea.placeholder = opts.placeholder;

  let initial = input.value || "";
  try {
    if (initial.trim() !== "") initial = JSON.stringify(JSON.parse(initial), null, opts.indent);
  } catch {
    /* leave raw text as-is so the user can fix the syntax error */
  }
  d.textarea.value = initial;

  validateCurrent();
  d.overlay.style.display = "flex";
  requestAnimationFrame(() => d.textarea.focus());
}

function closeModal() {
  ensureDom().overlay.style.display = "none";
  session = null;
}

function saveModal() {
  if (!session) return;
  const result = validateCurrent();
  if (!result.ok) return;

  const { input, opts } = session;
  input.value =
    result.value === "" ? "" : opts.compact ? JSON.stringify(result.value) : JSON.stringify(result.value, null, opts.indent);
  // Fire both events: some dirty-tracking / save logic listens for "input"
  // (fires on every value change), others for "change" (historically fires
  // on blur). Programmatic .value assignment triggers neither natively, so
  // both are dispatched explicitly to cover either listener style.
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  closeModal();
}

// ---------- public API ----------
function attach(target, options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const els = typeof target === "string" ? Array.from(document.querySelectorAll(target)) : [target];
  els.forEach((el) => {
    if (!el || el.dataset.jeAttached === "1") return;
    el.dataset.jeAttached = "1";
    el.readOnly = true;
    el.style.cursor = "pointer";
    el.title = el.title || t("Click to edit");
    el.addEventListener("click", () => openModal(el, opts));
    el.addEventListener("focus", () => {
      el.blur();
      openModal(el, opts);
    });
  });
}

const JsonEditor = { attach };
if (typeof window !== "undefined") window.JsonEditor = JsonEditor;

export { attach };
export default JsonEditor;