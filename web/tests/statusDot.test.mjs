/**
 * Status dots (docs/Status & Color System.md sections 8-9): static, shape-coded, one colour vocabulary shared
 * with the status bar, and no infinite animation anywhere in the dashboard components.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');
const mod = (...p) => import(pathToFileURL(path.join(SRC, 'js', ...p)).href);

let STATUS;
let renderStatusDot;
let DOT_STYLE;
let getDotStatus;
let getGroupDotStatus;
let renderGroupHeader;
let renderEntitySurface;
let doc;

const parse = (html) => new JSDOM(`<body>${html}</body>`).window.document;

before(async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/', pretendToBeVisual: true });
  const w = dom.window;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent', 'HTMLElement']) {
    globalThis[k] = w[k];
  }
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, String(url));
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  doc = w.document;
  const i18n = await mod('i18n.js');
  await i18n.initI18n();
  await i18n.setLanguage('en');
  ({ STATUS } = await mod('config', 'constants.js'));
  ({ renderStatusDot, DOT_STYLE } = await mod('utils', 'statusDot.js'));
  ({ getDotStatus, getGroupDotStatus } = await mod('services', 'dataService.js'));
  ({ renderGroupHeader } = await mod('components', 'GroupHeader.js'));
  ({ renderEntitySurface } = await mod('components', 'EntitySurface.js'));
});

const dot = (status, opts) => parse(renderStatusDot(status, opts)).querySelector('svg');
/** The colour the dot paints with: its theme class, or the base-content tier from its inline style. */
const toneOf = (svg) => svg.getAttribute('style')?.match(/base-content\) (\d+)%/)?.[0] ? `base-content/${svg.getAttribute('style').match(/base-content\) (\d+)%/)[1]}` : svg.getAttribute('class').match(/text-([a-z]+)/)[1];
const shapeOf = (svg) => svg.querySelector('g').firstElementChild.tagName.toLowerCase();

// ---- state -> shape / colour ---------------------------------------------------------

test('each monitoring state has its own shape and the doc colour', () => {
  const expect = {
    NORMAL: ['circle', 'text-success'],
    ABNORMAL: ['path', 'text-error'], // triangle
    CHANGE_DETECTED: ['path', 'text-warning'], // diamond
    MAINTENANCE: ['rect', 'text-info'],
  };
  for (const [name, [tag, tone]] of Object.entries(expect)) {
    const svg = dot(STATUS[name]);
    assert.equal(shapeOf(svg), tag, name);
    assert.equal(toneOf(svg), tone.replace('text-', ''), name);
  }
  const d = (s) => dot(s).querySelector('path').getAttribute('d');
  assert.notEqual(d(STATUS.ABNORMAL), d(STATUS.CHANGE_DETECTED), 'abnormal and change must differ in silhouette');
});

test('paused, muted, DND and unknown are neutral rings without a glyph of their own', () => {
  for (const name of ['PAUSED', 'MUTED', 'DND', 'UNKNOWN']) {
    const svg = dot(STATUS[name]);
    assert.equal(shapeOf(svg), 'circle', name);
    assert.equal(svg.querySelector('circle').getAttribute('fill'), 'none', `${name} is hollow`);
    assert.match(toneOf(svg), /^base-content\/\d+$/, name);
  }
  const tier = (s) => Number(toneOf(dot(s)).split('/')[1]);
  assert.ok(tier(STATUS.UNKNOWN) < tier(STATUS.PAUSED), 'unknown is lighter than paused (doc section 12)');
});

test('control states never use a monitoring colour (rule 4 / rule 6)', () => {
  for (const name of ['PAUSED', 'MUTED', 'DND']) {
    assert.doesNotMatch(toneOf(dot(STATUS[name])), /^(success|error|warning|info)$/, name);
  }
});

test('missing or unknown status renders as UNKNOWN, never as healthy', () => {
  for (const bad of [null, undefined, 'x', 99, NaN]) {
    const svg = dot(bad);
    assert.equal(svg.getAttribute('data-status-dot'), String(STATUS.UNKNOWN), String(bad));
  }
});

test('halo is kept for normal / abnormal / change, not for the others', () => {
  for (const [name, halo] of [['NORMAL', true], ['ABNORMAL', true], ['CHANGE_DETECTED', true], ['MAINTENANCE', false]]) {
    const g = dot(STATUS[name]).querySelector('g');
    assert.equal(g.hasAttribute('stroke-opacity'), halo, name);
  }
});

test('accessible label comes from the status label', () => {
  assert.equal(dot(STATUS.ABNORMAL).getAttribute('aria-label'), 'Abnormal');
  assert.equal(dot(STATUS.CHANGE_DETECTED).getAttribute('aria-label'), 'Change Detected');
  assert.equal(dot(STATUS.NORMAL).getAttribute('role'), 'img');
});

test('group dots are always squares and keep the state colour', () => {
  for (const name of ['NORMAL', 'ABNORMAL', 'CHANGE_DETECTED', 'MAINTENANCE', 'UNKNOWN']) {
    const svg = dot(STATUS[name], { group: true });
    assert.equal(shapeOf(svg), 'rect', name);
  }
  assert.equal(toneOf(dot(STATUS.ABNORMAL, { group: true })), 'error');
});

// ---- one colour vocabulary with the status bar ----------------------------------------

test('dot tones use the same tokens as the status bar for every status', () => {
  const bar = read('js/components/StatusBar.js');
  const cfg = bar.slice(bar.indexOf('const STATUS_CONFIG'), bar.indexOf('function createEmptyStatusBar'));
  for (const [name, status] of Object.entries(STATUS)) {
    // skip the commented-out historical entries
    const m = cfg.match(new RegExp(`^\\s*\\[STATUS\\.${name}\\]: \\{[^}]*?colorClass: "bg-([a-z-]+)(?:/(\\d+))?`, 'm'));
    assert.ok(m, `${name} is configured in the status bar`);
    const [, token, opacity] = m;
    const style = DOT_STYLE[status];
    assert.equal(style.token, token, `${name}: bar uses ${token}, dot uses ${style.token}`);
    if (token === 'base-content') {
      assert.equal(String(style.opacity), opacity, `${name}: neutral tier matches (${opacity})`);
    } else {
      assert.equal(style.opacity, undefined, `${name}: coloured states are not faded`);
    }
  }
});

test('status bar: MUTED is a subdued control state like DND, not yellow (doc sections 7 and 12)', () => {
  const bar = read('js/components/StatusBar.js');
  const cfg = bar.slice(bar.indexOf('const STATUS_CONFIG'), bar.indexOf('function createEmptyStatusBar'));
  const muted = cfg.match(/^\s*\[STATUS\.MUTED\]: \{[^}]*\}/m)[0];
  assert.doesNotMatch(muted, /warning/);
  assert.match(muted, /bg-base-content\/30/);
});

// ---- resolvers ------------------------------------------------------------------------

const item = (...statuses) => ({ d: { blocks: statuses.map((status) => ({ status })) } });

test('getDotStatus is the status of the latest block, null without data', () => {
  assert.equal(getDotStatus([{ status: 0 }, { status: 1 }]), STATUS.NORMAL);
  assert.equal(getDotStatus([]), null);
  assert.equal(getDotStatus(null), null);
  assert.equal(getDotStatus([{ status: 'x' }]), null);
});

test('muting or DND never hides the real state: the dot follows the stored monitoring status', () => {
  // the backend stores the monitoring status; a muted abnormal target still has status ABNORMAL
  assert.equal(getDotStatus([{ status: STATUS.ABNORMAL }]), STATUS.ABNORMAL);
});

test('group precedence: abnormal > change > maintenance > normal; control states are ignored', () => {
  const g = getGroupDotStatus;
  assert.equal(g([item(1), item(0), item(4)]), STATUS.ABNORMAL);
  assert.equal(g([item(1), item(4), item(2)]), STATUS.CHANGE_DETECTED);
  assert.equal(g([item(1), item(2)]), STATUS.MAINTENANCE);
  assert.equal(g([item(1), item(6)]), STATUS.NORMAL, 'normal + muted');
  assert.equal(g([item(0), item(6), item(3)]), STATUS.ABNORMAL, 'abnormal + muted + dnd');
  assert.equal(g([item(6), item(3), item(5)]), null, 'only control states');
  assert.equal(g([{ d: { blocks: [] } }, {}]), null);
});

// ---- rendered components ---------------------------------------------------------------

test('entity surface renders the dot inside its unchanged host sizes', () => {
  const html = (showTargetIcon) =>
    renderEntitySurface({
      key: 'k', name: 'Target', uptime: 99, statusDotHtml: renderStatusDot(STATUS.ABNORMAL),
      showTargetIcon, iconUrl: showTargetIcon ? '/i.png' : '', statusBarId: 's1', timeSpan: '6h',
    });
  const withIcon = parse(html(true));
  const badge = withIcon.querySelector('.indicator-item');
  assert.ok(badge.className.includes('w-2') && badge.className.includes('h-2'), '8 px badge on the icon');
  assert.ok(badge.querySelector('svg[data-status-dot="0"]'));

  const without = parse(html(false));
  const host = without.querySelector('svg[data-status-dot]').parentElement;
  assert.ok(host.className.includes('w-3') && host.className.includes('h-3'), '12 px dot without icon');
});

test('group header renders the group dot in its unchanged host sizes (icon badge and no-icon variants)', () => {
  const group = { id: 1, name: 'G', tags: '' };
  const items = [{ item: { entity_id: 1, name: 'a' }, d: { blocks: [{ status: STATUS.CHANGE_DETECTED }] } }];
  const render = (showGroupIcon) => {
    globalThis.window.APP_CONFIG = { ui: { show_group_icon: showGroupIcon } };
    try {
      return parse(renderGroupHeader(group, items, {}));
    } finally {
      delete globalThis.window.APP_CONFIG;
    }
  };

  for (const [showIcon, hostSize] of [[true, 'w-2'], [false, 'w-2.5']]) {
    const svg = render(showIcon).querySelector('svg[data-status-dot]');
    assert.ok(svg, `group dot rendered (icon=${showIcon})`);
    assert.equal(svg.getAttribute('data-status-dot'), String(STATUS.CHANGE_DETECTED));
    assert.ok(svg.parentElement.className.split(' ').includes(hostSize), `${hostSize} host (icon=${showIcon})`);
    assert.notEqual(svg.querySelector('rect'), null, 'group dots are squares');
  }
});

// ---- no infinite animation in the dashboard code -------------------------------------

function walk(dir, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) { if (f.name !== 'vendor') walk(p, out); } else if (/\.(js|html)$/.test(f.name)) out.push(p);
  }
  return out;
}

test('no animate-pulse in the dashboard scripts (an infinite animation keeps the browser rendering 60 fps)', () => {
  const offenders = walk(path.join(SRC, 'js')).filter((f) => fs.readFileSync(f, 'utf8').includes('animate-pulse'));
  assert.deepEqual(offenders.map((f) => path.relative(ROOT, f)), []);
});

test('old class-string dot helpers are gone', () => {
  for (const f of walk(path.join(SRC, 'js'))) {
    const s = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(s, /getStatusDot|getGroupStatusDot|statusDotClass/, path.relative(ROOT, f));
  }
});
