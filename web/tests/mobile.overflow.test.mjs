/**
 * Mobile horizontal overflow: source-level invariants for the CSS that keeps the dashboard inside a phone screen.
 * Layout itself needs a real browser: tests/browser/mobile_overflow.py (mobile emulation, deliberate overflow,
 * the scheduler tooltips). These tests pin the two things that were wrong and are easy to revert by accident.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const css = fs.readFileSync(path.join(SRC, 'css', 'input.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');

/** Declarations of the first rule whose selector is exactly `selector` (comments stripped). */
function rule(selector) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const at = stripped.search(new RegExp(`(^|[\\s}])${selector.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&')}\\s*\\{`, 'm'));
  assert.ok(at >= 0, `rule ${selector} exists`);
  const open = stripped.indexOf('{', at);
  return stripped.slice(open + 1, stripped.indexOf('}', open));
}

test('the root guard uses `html:root` with !important, so daisyUI\'s :root:not(span) overflow rule cannot beat it', () => {
  // daisyUI sets `:root:not(span) { overflow: var(--page-overflow) }` (0,1,1) after this file. A plain
  // `html { overflow-x: ... }` (0,0,1) never applied: the old `overflow-x: clip` there was dead code.
  const decl = rule('html:root');
  assert.match(decl, /overflow-x:\s*hidden\s*!important/);
});

test('no plain `html { overflow-x }` rule is left behind (it would look like a guard but never apply)', () => {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of stripped.matchAll(/(^|[\s}])html\s*\{([^}]*)\}/g)) {
    assert.doesNotMatch(m[2], /overflow-x/, `html { ${m[2].trim()} }`);
  }
});

test('the root guard is `hidden`: `clip` does not stop mobile Chrome from widening the layout viewport', () => {
  assert.doesNotMatch(rule('html:root'), /overflow-x:\s*clip/);
});

test('end-aligned tooltip bubble: right edge on the trigger, grows leftwards, never wider than the screen', () => {
  const decl = rule('.tooltip.tooltip-bottom.ug-tip-end > .tooltip-content');
  // daisyUI's rules live in a later cascade layer (utilities > daisyui.*), so only !important overrides them
  assert.match(decl, /inset:\s*var\(--tt-off\)\s+0\s+auto\s+auto\s*!important/);
  assert.match(decl, /transform:\s*translateY\(var\(--tt-pos,\s*-0\.25rem\)\)\s*!important/, 'vertical offset only');
  assert.doesNotMatch(decl, /translateX/);
  assert.match(decl, /max-width:\s*min\(20rem,\s*calc\(100vw\s*-\s*2rem\)\)\s*!important/);
});

test('the viewport meta tag stays device-width', () => {
  assert.match(indexHtml, /<meta\s+name="viewport"\s+content="[^"]*width=device-width/);
});
