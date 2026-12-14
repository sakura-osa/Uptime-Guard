/**
 * utils/hoverState.js + the stylesheet contract: `HOST:has(.T:hover)` rules were replaced by marker classes set
 * from JS (the :has() rules cost a third of every refresh's style recalculation).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { HOVER_TRIGGERS, markersFor, createHoverState } = await import(pathToFileURL(path.join(WEB, 'src/js/utils/hoverState.js')).href);
const { rewriteTooltipHas } = await import(pathToFileURL(path.join(WEB, 'scripts/post-css.mjs')).href);

function page() {
  const dom = new JSDOM(`<!doctype html><body>
    <div class="entity-entry" id="entry"><div class="entity-row dash-row" id="row">
      <div class="name-actions" id="actions"><button id="btn">edit</button></div>
      <div class="status-container" id="bar"><div class="tooltip" id="tip"></div></div>
    </div></div>
    <div class="entity-entry" id="other"><div class="dash-row" id="otherRow"><div class="name-actions" id="otherActions"></div></div></div></body>`);
  const d = dom.window.document;
  Object.defineProperty(dom.window.Element.prototype, 'matches', { value: dom.window.Element.prototype.matches });
  return { dom, d, $: (id) => d.getElementById(id) };
}

test('markers go on every row/card above a hovered trigger, for nested triggers too', () => {
  const { $ } = page();
  const m = markersFor($('tip'), 'h');
  assert.deepEqual([...m.get($('row'))].sort(), ['ug-h-status-container', 'ug-h-tooltip']);
  assert.deepEqual([...m.get($('entry'))].sort(), ['ug-h-status-container', 'ug-h-tooltip']);
  assert.equal(m.has($('other')), false, 'other rows are untouched');
  assert.equal(m.has($('tip')), false, 'a trigger is not its own host (:has() looks at descendants)');
});

test('hover and focus add and remove the marker classes', () => {
  const { dom, d, $ } = page();
  const state = createHoverState(d);
  state.install();
  const ev = (type, target, related = null) => { const e = new dom.window.Event(type, { bubbles: true }); Object.defineProperty(e, 'relatedTarget', { value: related }); target.dispatchEvent(e); };

  ev('pointerover', $('btn'));
  assert.ok($('row').classList.contains('ug-h-name-actions'));
  assert.ok($('entry').classList.contains('ug-h-name-actions'));

  ev('pointerout', $('btn'), $('bar')); // moves from the actions to the status bar
  assert.ok(!$('row').classList.contains('ug-h-name-actions'));
  assert.ok($('row').classList.contains('ug-h-status-container'));

  ev('pointerout', $('bar'), null); // leaves the page
  assert.equal([...$('row').classList].filter((c) => c.startsWith('ug-')).length, 0);
  assert.equal([...$('entry').classList].filter((c) => c.startsWith('ug-')).length, 0);

  $('btn').focus();
  ev('focusin', $('btn'));
  assert.ok($('row').classList.contains('ug-f-name-actions'));
  $('btn').blur();
  ev('focusout', $('btn'));
});

test('the stylesheet has no :has() hover rules left, and only uses markers the script sets', () => {
  const css = fs.readFileSync(path.join(WEB, 'src/css/input.css'), 'utf8');
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(code.split('\n').filter((l) => /:has\(/.test(l)).length, 0, ':has() is expensive here, see utils/hoverState.js');
  const used = new Set([...css.matchAll(/\.ug-[hf]-([a-z-]+)/g)].map((m) => m[1]));
  assert.ok(used.size > 0);
  for (const name of used) assert.ok(HOVER_TRIGGERS.includes(name), `marker for .${name} has no trigger in hoverState.js`);
  // Specificity: the old `:has(.T:hover)` counted as two classes, so each marker is written twice.
  assert.equal([...css.matchAll(/\.(ug-[hf]-[a-z-]+)\.\1(?![a-z-])/g)].length, [...css.matchAll(/\.ug-[hf]-[a-z-]+/g)].length / 2);
});

test('post-css replaces DaisyUI\'s tooltip :has() branch by a class, and leaves other CSS alone', () => {
  const css = '.tooltip:is([data-tip]:not([data-tip=""]),:has(.tooltip-content:not(:empty))){a:b}.x:has(>input){c:d}';
  const { css: out, replaced } = rewriteTooltipHas(css);
  assert.equal(replaced, 1);
  assert.equal(out, '.tooltip:is([data-tip]:not([data-tip=""]),.has-tooltip-content){a:b}.x:has(>input){c:d}');
  assert.equal(rewriteTooltipHas('.y{z:1}').replaced, 0);
});

test('rich tooltips in DashboardStats carry the class the rewritten selector needs', () => {
  const src = fs.readFileSync(path.join(WEB, 'src/js/components/DashboardStats.js'), 'utf8');
  const hosts = src.match(/class="tooltip [^"]*"[^>]*>\s*<div class="tooltip-content/g) ?? [];
  // One shared template (schedulerBadge) renders both the maintenance and the DND tooltip.
  assert.equal(hosts.length, 1);
  for (const h of hosts) assert.match(h, /has-tooltip-content/);
  const all = [...src.matchAll(/(?<![-\w])tooltip-content/g)].length;
  assert.equal(all, 1, 'a new .tooltip-content user must also get has-tooltip-content');
});

test('resync re-applies markers after a re-render rewrote the class attributes', () => {
  const { dom, d, $ } = page();
  const state = createHoverState(d);
  state.install();
  const ev = (type, target) => { const e = new dom.window.Event(type, { bubbles: true }); target.dispatchEvent(e); };
  ev('pointerover', $('btn'));
  assert.ok($('row').classList.contains('ug-h-name-actions'));
  $('row').className = 'entity-row dash-row'; // what a morph / re-render does to the class attribute
  $('entry').className = 'entity-entry';
  // jsdom has no :hover; emulate the pointer still being over the button
  const real = d.querySelectorAll.bind(d);
  d.querySelectorAll = (sel) => (sel === ':hover' ? [$('btn')] : real(sel));
  state.resync();
  assert.ok($('row').classList.contains('ug-h-name-actions'));
  assert.ok($('entry').classList.contains('ug-h-name-actions'));
});
