/**
 * Action-bar rules (design: Information Architecture & Navigation Design, "Page action bars").
 * The buttons at the top right of every page / tab follow one rule:
 *
 *   type        look                                            where
 *   primary     btn-primary btn-sm                              at most one per bar, always last
 *   secondary   btn-outline btn-sm (destructive: + btn-error)   between Refresh and the primary
 *   utility     btn-ghost btn-sm (Refresh; icon-only: + btn-square)
 *   toggle      btn-ghost + aria-pressed (+ btn-active when on) outside the action cluster
 *   size        btn-sm in a bar, btn-xs for micro controls; never the default size
 *
 *   Refresh     first button of its bar, and only where the data changes without the user's action and is not
 *               polled: Notification History, Data Management, System. Tabs that reload when entered have none.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const doc = (file) => new JSDOM(fs.readFileSync(path.join(SRC, file), 'utf8')).window.document;
const admin = doc('admin.html');
const system = doc('system.html');

const REFRESH_IDS = ['ne-refresh', 'dm-refresh', 'refresh-system-info'];

/** [label, document, id of one button of the bar]; the bar is that button's parent. */
const BARS = [
  ['Targets', admin, 'btn-new'],
  ['Groups', admin, 'btn-group-new'],
  ['Notification History', admin, 'ne-refresh'],
  ['Data Management', admin, 'dm-refresh'],
  ['System', system, 'refresh-system-info'],
];

const variantOf = (b) => ['primary', 'outline', 'ghost', 'error'].filter((v) => b.classList.contains(`btn-${v}`));
const barButtons = (docu, id) => [...docu.getElementById(id).parentElement.querySelectorAll(':scope > button')];

for (const [label, docu, id] of BARS) {
  test(`${label}: every button is a primary, outline or ghost small button`, () => {
    for (const b of barButtons(docu, id)) {
      assert.ok(b.classList.contains('btn-sm'), `${b.id} is btn-sm`);
      assert.equal(b.classList.contains('btn-md') || b.classList.contains('btn-lg') || b.classList.contains('btn-xs'), false, `${b.id}: no other size`);
      const v = variantOf(b);
      const ok =
        (v.length === 1 && v[0] === 'primary') ||
        (v.includes('outline') && v.every((x) => ['outline', 'error'].includes(x))) ||
        (v.length === 1 && v[0] === 'ghost' && (REFRESH_IDS.includes(b.id) || b.hasAttribute('aria-pressed')));
      assert.ok(ok, `${b.id} (${v.join('+') || 'default'}) breaks the type rule: ghost is for Refresh and toggles only`);
    }
  });

  test(`${label}: at most one primary button, and it is last`, () => {
    const buttons = barButtons(docu, id);
    const primaries = buttons.filter((b) => b.classList.contains('btn-primary'));
    assert.ok(primaries.length <= 1);
    if (primaries.length) assert.equal(buttons.at(-1), primaries[0]);
  });

  test(`${label}: Refresh, when present, is the first button`, () => {
    const buttons = barButtons(docu, id);
    const refresh = buttons.filter((b) => REFRESH_IDS.includes(b.id));
    assert.ok(refresh.length <= 1);
    if (refresh.length) assert.equal(buttons[0], refresh[0]);
  });
}

test('Refresh exists only where the data changes by itself and is not polled', () => {
  const all = [];
  for (const [file, docu] of [['admin.html', admin], ['system.html', system], ['reports.html', doc('reports.html')], ['index.html', doc('index.html')]]) {
    for (const b of docu.querySelectorAll('button')) {
      if (b.closest('dialog, .modal')) continue;
      if (/^\s*Refresh\s*$/.test(b.textContent)) all.push(`${file}#${b.id}`);
    }
  }
  assert.deepEqual(all.sort(), ['admin.html#dm-refresh', 'admin.html#ne-refresh', 'system.html#refresh-system-info']);
  for (const id of ['btn-refresh', 'btn-group-refresh', 'btn-settings-refresh', 'btn-ntf-panel-refresh']) {
    assert.equal(admin.getElementById(id), null, `${id} was removed (the tab reloads when entered)`);
  }
});

test('Data Management: Lock, Pause monitoring and Preview cleanup are secondary (outline) actions', () => {
  for (const id of ['dm-lock', 'dm-maint-toggle', 'dm-pol-preview']) {
    const b = admin.getElementById(id);
    assert.ok(b.classList.contains('btn-outline') && !b.classList.contains('btn-ghost'), id);
  }
});

test('System: Refresh comes before Copy diagnostics, which is an outline action', () => {
  const [first, second] = barButtons(system, 'refresh-system-info');
  assert.equal(first.id, 'refresh-system-info');
  assert.equal(second.id, 'copy-system-info');
  assert.ok(second.classList.contains('btn-outline'));
});

test('Settings: the Advanced toggle is a toggle (aria-pressed) with the caption, not in an action cluster', () => {
  const advanced = admin.getElementById('btn-settings-advanced');
  assert.ok(advanced.hasAttribute('aria-pressed'));
  assert.ok(advanced.parentElement.contains(admin.getElementById('settings-meta-bar')));
  assert.equal(advanced.parentElement.querySelectorAll(':scope > button').length, 1);
});

test('Notification Setup: the three "+ New" buttons are the only buttons, all primary and small', () => {
  const panel = admin.getElementById('panel-notifications');
  const buttons = [...panel.querySelectorAll('button')].filter((b) => !b.closest('table'));
  assert.deepEqual(buttons.map((b) => b.id), ['btn-tpl-new', 'btn-ch-new', 'btn-ntf-new'].sort((a, b) => buttons.map((x) => x.id).indexOf(a) - buttons.map((x) => x.id).indexOf(b)));
  for (const b of buttons) assert.ok(b.classList.contains('btn-primary') && b.classList.contains('btn-sm'), b.id);
});

test('Dashboard header: every control is a ghost, small, square icon button (order is pinned by recheck.controls.test)', async () => {
  const boot = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent', 'HTMLElement']) globalThis[k] = boot.window[k];
  Object.defineProperty(globalThis, 'navigator', { value: boot.window.navigator, configurable: true });
  const { createControlButtons } = await import(pathToFileURL(path.join(SRC, 'js', 'components', 'HeaderControls.js')).href);
  for (const mode of ['toggle', 'split']) {
    const wrap = boot.window.document.createElement('div');
    wrap.innerHTML = createControlButtons({ mode });
    const buttons = [...wrap.querySelectorAll('button')];
    assert.ok(buttons.length >= 3, mode);
    for (const b of buttons) {
      assert.equal(b.getAttribute('class'), 'btn btn-ghost btn-sm btn-square', `${mode}: ${b.dataset.action}`);
    }
  }
});

test('the pin buttons are toggles: ghost, extra-small, aria-pressed', () => {
  for (const [file, id] of [['index.html', 'dash-view-pin'], ['reports.html', 'reports-drawer-pin']]) {
    const pin = doc(file).getElementById(id);
    assert.ok(pin.hasAttribute('aria-pressed') && pin.classList.contains('btn-ghost') && pin.classList.contains('btn-xs'), file);
  }
});
