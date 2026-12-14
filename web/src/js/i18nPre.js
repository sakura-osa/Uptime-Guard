/*
 * Pre-paint translation of the page's STATIC markup (header, breadcrumb, filter bar, form labels ...).
 *
 * Why: every page ships English markup and js/i18n.js translates it only after the app bundle has been downloaded
 * and run, so a non-English user saw English for a second or two on every navigation. Waiting for the bundle before
 * showing the page (visibility:hidden until i18n is ready) fixes the flash but delays first paint by the whole
 * bundle download, and blanks the page if initialization fails.
 *
 * This script needs no network: i18n.js saves the active language's dictionary in localStorage after each
 * successful init (UG_I18N_PRE) and this script, running synchronously at the end of <body>, applies it before the
 * first paint. The page is hidden (html.i18n-pending, set in <head>) only until this script finishes, which is
 * a few milliseconds, and only when a non-English dictionary is cached. With no cache (first visit) nothing is
 * hidden and nothing changes: i18n.js translates later, as before.
 *
 * Contract with i18n.js: every node/attribute changed here is registered in window.__ugPre with its original
 * English text, so i18n.js keeps the real source and can switch to another language later.
 *
 * Plain ES5, no dependencies: in production builds this file is inlined into the HTML (scripts/bundle.mjs).
 */
(function () {
  var root = document.documentElement;
  try {
    var raw = localStorage.getItem("UG_I18N_PRE");
    if (!raw) return;
    var cache = JSON.parse(raw);
    var stored = localStorage.getItem("UG_Language");
    var sig = stored || (navigator.languages || [navigator.language]).join(",");
    // Only use a dictionary that was saved for the language this browser would pick now.
    if (!cache || cache.sig !== sig || !cache.dict || !cache.lng || cache.lng === "en") return;

    var dict = cache.dict;
    var has = Object.prototype.hasOwnProperty;
    var SKIP = { SCRIPT: 1, STYLE: 1, CODE: 1, PRE: 1, TEXTAREA: 1, NOSCRIPT: 1 };
    var ATTRS = ["title", "aria-label", "placeholder", "alt", "data-tip"];
    var pre = (window.__ugPre = { text: new WeakMap(), attr: new WeakMap() });

    // Strings with {{placeholders}} are left to i18n.js (it has the values).
    function lookup(key) {
      if (!has.call(dict, key)) return null;
      var v = dict[key];
      return typeof v === "string" && v.indexOf("{{") < 0 ? v : null;
    }

    function translateAttr(el, attr, explicitKey) {
      if (!el.hasAttribute(attr) && !explicitKey) return;
      var current = el.getAttribute(attr);
      var key = explicitKey || (current || "").trim();
      var next = key && lookup(key);
      if (next == null || next === current) return;
      if (explicitKey && current == null) el.setAttribute(attr, key); // same as i18n.js: seed with the key first
      var map = pre.attr.get(el);
      if (!map) pre.attr.set(el, (map = new Map()));
      map.set(attr, { source: explicitKey ? el.getAttribute(attr) : current, applied: next });
      el.setAttribute(attr, next);
    }

    function dataI18n(el) {
      var spec = el.getAttribute("data-i18n");
      if (el.hasAttribute("data-i18n-options")) return false; // interpolation: leave to i18n.js
      if (!/(^|;)\s*\[[\w:-]+\]/.test(spec)) {
        var key = spec.trim();
        var next = lookup(key);
        if (next == null) return false;
        if (!el.hasAttribute("data-i18n-default")) el.setAttribute("data-i18n-default", el.textContent || key);
        if (el.textContent !== next) el.textContent = next;
        return true; // children were replaced
      }
      var parts = spec.split(";");
      var textDone = false;
      for (var i = 0; i < parts.length; i++) {
        var piece = parts[i].trim();
        if (!piece) continue;
        var m = /^\[([\w:-]+)\](.*)$/.exec(piece);
        if (m) translateAttr(el, m[1], m[2].trim());
        else if (lookup(piece) != null) {
          if (!el.hasAttribute("data-i18n-default")) el.setAttribute("data-i18n-default", el.textContent || piece);
          el.textContent = lookup(piece);
          textDone = true;
        }
      }
      return textDone;
    }

    function walk(el) {
      if (SKIP[el.tagName] || el.hasAttribute("data-i18n-ignore")) return;
      var replaced = el.hasAttribute("data-i18n") ? dataI18n(el) : false;
      for (var a = 0; a < ATTRS.length; a++) translateAttr(el, ATTRS[a]);
      if (replaced) return;
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 1) walk(n);
        else if (n.nodeType === 3) {
          var text = n.nodeValue;
          var trimmed = text.trim();
          if (!trimmed) continue;
          var next = lookup(trimmed);
          if (next == null) continue;
          var start = text.indexOf(trimmed);
          var out = text.slice(0, start) + next + text.slice(start + trimmed.length);
          pre.text.set(n, { source: text, applied: out });
          n.nodeValue = out;
        }
      }
    }

    root.lang = cache.lng;
    root.dir = cache.dir === "rtl" ? "rtl" : "ltr";
    walk(document.body);
  } catch (e) {
    /* never block the page: i18n.js translates later exactly as before */
  } finally {
    root.classList.remove("i18n-pending");
  }
})();
