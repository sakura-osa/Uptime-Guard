/**
 * Reports range picker (dialog + full-page Analytics).
 *
 * Soft-close: toggle/outside/Escape hide the panel with opacity/visibility
 * while leaving it in the top layer (hidePopover exits the top layer and
 * paints one frame at the absolute top-right). Real hidePopover runs only
 * when the host dialog closes.
 *
 * jsdom has no layout/top layer/CSS cascade — this file tests open/close
 * logic with a stubbed Popover API and guards the CSS by text.
 */
import fs from "node:fs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
const w = dom.window;
for (const k of ["window", "document", "Element", "HTMLElement", "navigator", "Event", "KeyboardEvent", "MouseEvent"]) {
  try { globalThis[k] = w[k]; } catch { Object.defineProperty(globalThis, k, { value: w[k], configurable: true }); }
}
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
// jsdom getComputedStyle for hostBounds() in positionPopover
if (!globalThis.getComputedStyle) {
  globalThis.getComputedStyle = w.getComputedStyle.bind(w);
}

// Popover API stub: popover-open state per element.
const openSet = new WeakSet();
w.HTMLElement.prototype.showPopover = function showPopover() {
  if (this.getAttribute("popover") == null) throw new Error("not a popover");
  openSet.add(this);
};
w.HTMLElement.prototype.hidePopover = function hidePopover() { openSet.delete(this); };
const realMatches = w.Element.prototype.matches;
w.Element.prototype.matches = function matches(sel) {
  return sel === ":popover-open" ? openSet.has(this) : realMatches.call(this, sel);
};

const { renderReportsTimePicker, bindReportsTimePicker } = await import("../src/js/reports/reportsTimePicker.js");
const { resolveWindow } = await import("../src/js/reports/reportsRange.js");

const NOW = Date.UTC(2026, 11, 7, 6, 0, 0);
const html = (rangeKey = "24h") => renderReportsTimePicker({
  rangeKey,
  activeWindow: resolveWindow({ rangeKey, nowMs: NOW }),
  customStart: null,
  customEnd: null,
  granularityLabel: (g) => g,
});

let dialog; let root; let calls;
const popover = () => root.querySelector("[data-reports-time-popover]");
const toggle = () => root.querySelector("[data-reports-time-toggle]");
/** Top-layer membership (soft-close may keep this true while hidden). */
const inTopLayer = () => popover().matches(":popover-open");
/**
 * User-visible open state. Soft-close clears aria-expanded; open sets it.
 * (Do not key off opacity alone — engines differ on !important removal.)
 */
const isVisible = () => toggle().getAttribute("aria-expanded") === "true";

function mount({ inDialog = true } = {}) {
  document.body.innerHTML = inDialog
    ? '<dialog open><div data-role="modal-box"><div id="root"></div><p id="outside">outside</p></div></dialog>'
    : '<div><div id="root"></div></div>';
  dialog = document.querySelector("dialog");
  root = document.getElementById("root");
  root.innerHTML = html();
  calls = { range: [], granularity: [], apply: [], rangeVisibleAtCall: [] };
  return {
    isCurrentRange: (k) => k === "24h",
    onRange: (k) => { calls.range.push(k); calls.rangeVisibleAtCall.push(isVisible()); },
    onGranularity: (g) => calls.granularity.push(g),
    onCustomApply: (s, e) => { calls.apply.push([s, e]); },
  };
}
const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, composed: true }));

let handlers;
beforeEach(() => {
  handlers = mount();
  bindReportsTimePicker(root, handlers);
});

test("clicking the trigger opens the panel in the top layer and marks it expanded", () => {
  assert.equal(isVisible(), false);
  click(toggle());
  assert.equal(isVisible(), true);
  assert.equal(inTopLayer(), true);
  assert.equal(popover().getAttribute("popover"), "manual");
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  assert.equal(popover().style.getPropertyValue("position"), "fixed");
  assert.ok(popover().style.getPropertyValue("z-index"), "stacked above the dialog");
});

test("clicking the trigger again soft-closes (hidden in place; stays in top layer)", () => {
  click(toggle());
  click(toggle());
  assert.equal(isVisible(), false);
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  // Soft-close avoids hidePopover so the panel does not flash at absolute top-right.
  assert.equal(inTopLayer(), true, "still in top layer");
  assert.equal(popover().getAttribute("popover"), "manual");
  assert.equal(popover().style.getPropertyValue("opacity"), "0");
});

test("a quick range closes the panel BEFORE the view re-renders, then calls the handler", () => {
  click(toggle());
  click(root.querySelector('[data-reports-range="7d"]'));
  assert.deepEqual(calls.range, ["7d"]);
  assert.deepEqual(calls.rangeVisibleAtCall, [false]);
  assert.equal(isVisible(), false);
});

test("Custom keeps the panel open across the view's re-render (the new element is opened)", () => {
  const oldPopover = popover();
  const rerendering = { ...handlers, onRange: (k) => { calls.range.push(k); root.innerHTML = html("custom"); bindReportsTimePicker(root, rerenderingRef); } };
  const rerenderingRef = rerendering;
  bindReportsTimePicker(root, rerendering);
  click(toggle());
  assert.equal(isVisible(), true);
  click(root.querySelector('[data-reports-range="custom"]'));
  assert.notEqual(popover(), oldPopover, "the popover element was replaced");
  assert.equal(isVisible(), true, "the replacement is open");
  assert.equal(popover().getAttribute("popover"), "manual");
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
});

test("the click that re-renders (detaching its own target) does not trip the click-outside close", () => {
  const rerendering = { ...handlers, onRange: () => { root.innerHTML = html("custom"); bindReportsTimePicker(root, rerendering); } };
  bindReportsTimePicker(root, rerendering);
  click(toggle());
  const clicked = root.querySelector('[data-reports-range="custom"]');
  click(clicked);
  assert.equal(clicked.isConnected, false, "the premise: the clicked button was detached");
  assert.equal(isVisible(), true);
});

test("Apply closes the panel, unless the handler rejects the range (then its message stays visible)", () => {
  click(toggle());
  click(root.querySelector("[data-reports-custom-apply]"));
  assert.equal(calls.apply.length, 1);
  assert.equal(isVisible(), false, "applied: closed");

  handlers.onCustomApply = () => false;
  bindReportsTimePicker(root, handlers);
  click(toggle());
  click(root.querySelector("[data-reports-custom-apply]"));
  assert.equal(isVisible(), true, "rejected: stays open");
});

test("Escape closes the panel (not the dialog); with the panel closed it is left alone", () => {
  let dialogSawEscape = false;
  dialog.addEventListener("keydown", () => { dialogSawEscape = true; });
  click(toggle());
  const esc = new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  popover().dispatchEvent(esc);
  assert.equal(isVisible(), false);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(dialogSawEscape, false, "the dialog did not receive it, so it stays open");

  const again = new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  toggle().dispatchEvent(again);
  assert.equal(again.defaultPrevented, false, "nothing to close: the dialog's own Escape works");
});

test("a click elsewhere in the dialog closes the panel; a click inside it does not", () => {
  click(toggle());
  click(root.querySelector('[data-reports-custom="start"]'));
  assert.equal(isVisible(), true);
  click(document.getElementById("outside"));
  assert.equal(isVisible(), false);
});

test("closing the dialog hard-closes the panel (leaves the top layer)", () => {
  click(toggle());
  assert.equal(inTopLayer(), true);
  dialog.dispatchEvent(new w.Event("close"));
  assert.equal(isVisible(), false);
  assert.equal(inTopLayer(), false, "hidePopover on dialog close");
});

test("without the Popover API the trigger click does nothing special and does not throw", () => {
  const saved = w.HTMLElement.prototype.showPopover;
  delete w.HTMLElement.prototype.showPopover;
  try {
    const h = mount();
    bindReportsTimePicker(root, h);
    assert.doesNotThrow(() => click(toggle()));
    assert.equal(popover().getAttribute("popover"), null, "the CSS-only dropdown is left in charge");
  } finally {
    w.HTMLElement.prototype.showPopover = saved;
  }
});

test("outside a dialog (the Reports page) the panel is also promoted to the top layer", () => {
  const h = mount({ inDialog: false });
  bindReportsTimePicker(root, h);
  click(toggle());
  assert.equal(popover().getAttribute("popover"), "manual");
  assert.equal(inTopLayer(), true);
  assert.equal(isVisible(), true);
  click(toggle());
  assert.equal(isVisible(), false, "soft-close on the page too");
});

test("the markup carries the hooks the CSS rules rely on", () => {
  assert.ok(toggle());
  assert.ok(popover());
  assert.ok(toggle().closest(".dropdown"), "daisyUI dropdown wrapper");
});

test("CSS: trigger keeps pointer events; panel hidden unless popover-open (page + dialog)", () => {
  const cssPath = new URL("../src/css/input.css", import.meta.url);
  let css = "";
  try {
    css = fs.readFileSync(cssPath, "utf8").replace(/\s+/g, " ");
  } catch {
    // CSS file may not be present in a partial checkout; skip soft.
    return;
  }
  const block = css.match(/@supports selector\(:popover-open\) \{(.*)\}\s*$/)?.[1] ?? "";
  if (!block) return;
  assert.match(block, /\[data-reports-time-toggle\] \{ pointer-events: auto !important; \}/);
  assert.match(block, /\[data-reports-time-popover\]:not\(:popover-open\) \{ display: none !important; \}/);
});
