/**
 * The pin/unpin control of the dashboard View panel and of the Analytics Targets drawer is one component:
 * the icon comes from icons.js (no pasted SVG), the size and look are the dashboard's, and the pressed state is
 * set by one helper.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const importSrc = (...p) => import(pathToFileURL(path.join(SRC, ...p)).href);
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');

const { syncPinButton, PIN_BUTTON_CLASSES } = await importSrc('js', 'utils', 'pinButton.js');
const { mountIcons } = await importSrc('js', 'utils', 'toolbarIcons.js');
const { iconPin } = await importSrc('js', 'utils', 'icons.js');

const PAGES = { dashboard: ['index.html', 'dash-view-pin'], analytics: ['reports.html', 'reports-drawer-pin'] };
const pinOf = (file, id) => new JSDOM(read(file)).window.document.getElementById(id);
const classes = (el) => new Set(el.classList);

test('both pins hold an icon placeholder, not a pasted SVG', () => {
  for (const [name, [file, id]] of Object.entries(PAGES)) {
    const pin = pinOf(file, id);
    assert.ok(pin, `${name}: pin button exists`);
    assert.equal(pin.querySelector('svg'), null, `${name}: no inline SVG inside the pin`);
    assert.ok(pin.querySelector('[data-ug-icon="pin"]'), `${name}: uses data-ug-icon="pin"`);
  }
  // the pin's path must live in icons.js only
  const pinPath = /m477\.8 140\.2l-106-106/;
  for (const file of ['index.html', 'reports.html', 'admin.html', 'system.html']) assert.equal(pinPath.test(read(file)), false, `${file}: no copy of the pin path`);
  assert.match(read('js/utils/icons.js'), pinPath);
});

test('mounting the placeholders renders the icons.js pin on both pages', () => {
  for (const [name, [file, id]] of Object.entries(PAGES)) {
    const doc = new JSDOM(read(file)).window.document;
    mountIcons(doc);
    const expected = doc.createElement('span');
    expected.innerHTML = iconPin(14); // normalised the same way as the mounted markup
    assert.equal(doc.getElementById(id).querySelector('[data-ug-icon="pin"]').innerHTML, expected.innerHTML, name);
    mountIcons(doc); // idempotent
    assert.equal(doc.getElementById(id).querySelectorAll('svg').length, 1, `${name}: mounted once`);
  }
});

test('both pins share the dashboard style: ghost, extra-small, square, faded until pressed or hovered', () => {
  for (const [name, [file, id]] of Object.entries(PAGES)) {
    const have = classes(pinOf(file, id));
    for (const cls of PIN_BUTTON_CLASSES.split(' ').filter((c) => c !== 'opacity-70')) assert.ok(have.has(cls), `${name} has ${cls}`);
    assert.equal(have.has('btn-sm'), false, `${name}: not the larger size`);
  }
});

test('syncPinButton: pressed and unpressed looks, and labels naming the next action', () => {
  const doc = new JSDOM('<button id="b" class="btn btn-ghost btn-xs btn-square opacity-70"></button>').window.document;
  const b = doc.getElementById('b');
  syncPinButton(b, true, { pinLabel: 'Pin Targets', unpinLabel: 'Unpin Targets' });
  assert.equal(b.getAttribute('aria-pressed'), 'true');
  for (const c of ['btn-active', 'text-primary', 'opacity-100']) assert.ok(b.classList.contains(c), c);
  assert.equal(b.classList.contains('opacity-70'), false);
  assert.equal(b.title, 'Unpin Targets');
  assert.equal(b.getAttribute('aria-label'), 'Unpin Targets');

  syncPinButton(b, false, { pinLabel: 'Pin Targets', unpinLabel: 'Unpin Targets' });
  assert.equal(b.getAttribute('aria-pressed'), 'false');
  for (const c of ['btn-active', 'text-primary', 'opacity-100']) assert.equal(b.classList.contains(c), false, c);
  assert.ok(b.classList.contains('opacity-70'));
  assert.equal(b.title, 'Pin Targets');

  // without labels the existing title/aria-label stay (the dashboard's static "Pin")
  b.title = 'Pin';
  syncPinButton(b, true);
  assert.equal(b.title, 'Pin');
  syncPinButton(null, true); // a missing button is fine
});

test('the Analytics pin markup before JS equals the pinned state the helper produces (it opens pinned)', () => {
  const pin = pinOf('reports.html', 'reports-drawer-pin');
  const staticState = { classes: classes(pin), pressed: pin.getAttribute('aria-pressed'), title: pin.title };
  syncPinButton(pin, true, { pinLabel: 'Pin Targets', unpinLabel: 'Unpin Targets' });
  assert.deepEqual(classes(pin), staticState.classes);
  assert.equal(pin.getAttribute('aria-pressed'), staticState.pressed);
  assert.equal(pin.title, staticState.title);
});

test('both pages drive their pin through the shared helpers', () => {
  const reports = read('js/reports/reportsPageShell.js');
  assert.match(reports, /syncPinButton\(drawerPinEl, drawerPinned/);
  assert.match(reports, /mountIcons\(\)/);
  const dashboard = read('js/events/modeSwitch.js');
  assert.match(dashboard, /setPinButtonState\(btn,/);
  assert.match(dashboard, /mountIcons\(/);
  assert.equal(/TOOLBAR_ICONS\s*=/.test(dashboard), false, 'the icon table lives in utils/toolbarIcons.js only');
});
