/**
 * Dashboard Alerts card: stats model, history links, and the stats strip layout
 * (maintenance / DND icons under the Targets / Notify icons, no Schedulers card).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const mod = (...p) => import(pathToFileURL(path.join(SRC, 'js', ...p)).href);

let buildAlertsStats;
let computeDashboardStats;
let notificationHistoryHref;
let renderDashboardStats;
let parse;

const SUMMARY = { sent: 12, failed: 2, blocked: 3, throttled: 9, hours: 6, truncated: false };
const META = {
  maintenance_details: { enabled: true, schedules: ['Sun 02:00-04:00'] },
  dnd_details: { enabled: false, schedules: [] },
};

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
    const file = path.join(SRC, url);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  const i18n = await mod('i18n.js');
  await i18n.initI18n();
  await i18n.setLanguage('en');
  ({ buildAlertsStats, computeDashboardStats } = await mod('utils', 'dashboardStats.js'));
  ({ notificationHistoryHref } = await mod('utils', 'notificationHistoryLink.js'));
  ({ renderDashboardStats } = await mod('components', 'DashboardStats.js'));
  parse = (html) => {
    const d = new JSDOM(`<body>${html}</body>`).window.document;
    return d;
  };
});

// ---- stats model -------------------------------------------------------------

test('alerts: no summary means not ready, not zero', () => {
  assert.deepEqual(buildAlertsStats(null), { ready: false, sent: 0, failed: 0, blocked: 0, hours: null, truncated: false });
  assert.equal(buildAlertsStats(undefined).ready, false);
  assert.equal(buildAlertsStats('x').ready, false);
});

test('alerts: counts are taken from the summary and sanitised', () => {
  assert.deepEqual(buildAlertsStats(SUMMARY), { ready: true, sent: 12, failed: 2, blocked: 3, hours: 6, truncated: false });
  const odd = buildAlertsStats({ sent: -4, failed: 'x', blocked: 2.9, hours: 0, truncated: 'yes' });
  assert.deepEqual(odd, { ready: true, sent: 0, failed: 0, blocked: 2, hours: null, truncated: false });
  assert.equal(buildAlertsStats({ ...SUMMARY, truncated: true }).truncated, true);
});

test('computeDashboardStats exposes alerts and stays pure without a summary', () => {
  assert.equal(computeDashboardStats([], META).alerts.ready, false);
  assert.equal(computeDashboardStats([], META, SUMMARY).alerts.sent, 12);
});

// ---- history links -----------------------------------------------------------

test('history href carries status, reason class and the timespan', () => {
  assert.equal(
    notificationHistoryHref({ status: 'failed', hours: 6 }),
    '/admin.html?section=administration&tab=notifications&view=history&status=failed&hours=6',
  );
  assert.equal(
    notificationHistoryHref({ status: 'suppressed', reason_class: 'blocked', hours: 12 }),
    '/admin.html?section=administration&tab=notifications&view=history&status=suppressed&reason_class=blocked&hours=12',
  );
});

test('history href drops empty or invalid filters', () => {
  const base = '/admin.html?section=administration&tab=notifications&view=history';
  assert.equal(notificationHistoryHref(), base);
  assert.equal(notificationHistoryHref({ hours: 0 }), base);
  assert.equal(notificationHistoryHref({ hours: 'abc', status: '' }), base);
});

// ---- stats strip layout ------------------------------------------------------

function strip(summary = SUMMARY, meta = META) {
  return parse(renderDashboardStats(computeDashboardStats([], meta, summary)));
}
const cardOf = (doc, title) =>
  [...doc.querySelectorAll('.stat-title')].find((n) => n.textContent.trim().startsWith(title))?.closest('div.p-3');

test('strip has six cards in order and no Schedulers card', () => {
  const doc = strip();
  const titles = [...doc.querySelectorAll('.stat-title')].map((n) => n.textContent.trim());
  assert.deepEqual(titles, ['Targets', 'Notify', 'Alerts · 6h', 'Change Detect', 'Abnormal', 'Health']);
  assert.ok(!doc.body.textContent.includes('Schedulers'));
});

test('maintenance icon sits under the Targets icon with the schedule tooltip', () => {
  const card = cardOf(strip(), 'Targets');
  const badge = card.querySelector('[data-dash-ignore]');
  assert.ok(badge, 'badge present');
  assert.match(badge.textContent, /Maintenance scheduler: ON/);
  assert.match(badge.textContent, /Sun 02:00-04:00/);
  assert.ok(badge.querySelector('.text-info'), 'ON tone');
  // stacked after the shield, in the same right-hand column
  assert.equal(badge.parentElement.querySelectorAll('svg').length, 2);
});

test('DND icon sits under the Notify icon, faint while its scheduler is off', () => {
  const card = cardOf(strip(), 'Notify');
  const badge = card.querySelector('[data-dash-ignore]');
  assert.ok(badge);
  assert.match(badge.textContent, /DND scheduler: OFF/);
  assert.ok(badge.querySelector('.text-faint'));
});

test('icon column is out of flow, so the sub-line keeps the full card width (regression: clipped chips)', () => {
  // Stacking two icons in a flex column made it reserve width next to the text and clipped
  // "40 Attention" / "0 DND Exempt". The column must not take part in the row layout.
  const doc = strip();
  for (const title of ['Targets', 'Notify']) {
    const card = cardOf(doc, title);
    const column = card.querySelector('[data-dash-ignore]').parentElement;
    assert.match(column.className, /\babsolute\b/, `${title}: icon column is absolutely positioned`);
    const content = card.querySelector('.stat-desc').closest('.overflow-hidden');
    assert.ok(content, `${title}: text block clips overflow itself`);
    assert.match(content.className, /-mx-3/, `${title}: text block spans the card padding like the card did`);
  }
});

test('every rich tooltip in the stats strip is end-aligned (a centred bubble at a card edge overflows a phone)', () => {
  // The bubble is laid out even while invisible, so one centred over an icon near the right edge widens the
  // layout viewport on mobile (measured: +43 px at 390 px). New tooltips in this strip must opt in to ug-tip-end.
  const doc = strip();
  const hosts = [...doc.querySelectorAll('#dash-stats .tooltip-content, .tooltip-content')].map((n) => n.parentElement);
  assert.ok(hosts.length >= 2, 'the maintenance and DND tooltips are rendered');
  for (const host of hosts) {
    assert.ok(host.classList.contains('ug-tip-end'), `tooltip host "${host.className}" lacks ug-tip-end`);
    assert.ok(host.classList.contains('tooltip-bottom'), 'the end-aligned rule is for bottom placement');
  }
});

test('Notify keeps its On / Muted / DND Exempt filter chips', () => {
  const card = cardOf(strip(), 'Notify');
  const keys = [...card.querySelectorAll('[data-dash-filter-status]')].map((n) => n.getAttribute('data-dash-filter-status'));
  assert.deepEqual(keys, ['notify_on', 'muted', 'dnd_exempt']);
});

test('scheduler tooltips are not clipped by their cards', () => {
  const doc = strip();
  for (const title of ['Targets', 'Notify']) {
    const cls = cardOf(doc, title).className;
    assert.match(cls, /overflow-visible/, title);
    assert.doesNotMatch(cls, /overflow-hidden/, title);
  }
});

// ---- Alerts card -------------------------------------------------------------

test('Alerts card: sent headline and failed / blocked links into the history page', () => {
  const card = cardOf(strip(), 'Alerts');
  const links = [...card.querySelectorAll('a')].map((a) => [a.textContent.trim(), a.getAttribute('href')]);
  const base = '/admin.html?section=administration&tab=notifications&view=history';
  assert.deepEqual(links, [
    ['12', `${base}&status=sent&hours=6`],
    ['2 Failed', `${base}&status=failed&hours=6`],
    ['3 Blocked', `${base}&status=suppressed&reason_class=blocked&hours=6`],
  ]);
  assert.ok(card.querySelector('.stat-value').className.includes('text-warning'), 'failures tint the headline');
  assert.equal(card.hasAttribute('data-dash-filter-status'), false, 'not a list filter');
});

test('Alerts card: healthy window is green, zero counts are muted', () => {
  const ok = cardOf(strip({ ...SUMMARY, failed: 0, blocked: 0 }), 'Alerts');
  assert.ok(ok.querySelector('.stat-value').className.includes('text-success'));
  assert.ok(ok.querySelectorAll('.stat-desc a')[0].className.includes('text-muted'));
  assert.ok(ok.querySelectorAll('.stat-desc a')[1].className.includes('text-muted'));
});

test('Alerts card: before the first load it shows a dash and no links', () => {
  const card = cardOf(strip(null), 'Alerts');
  assert.equal(card.querySelector('.stat-value').textContent.trim(), '—');
  assert.equal(card.querySelectorAll('a').length, 0);
  assert.match(card.getAttribute('title'), /unavailable/);
});

test('Alerts card: a window longer than retention is flagged', () => {
  const card = cardOf(strip({ ...SUMMARY, truncated: true }), 'Alerts');
  assert.match(card.querySelector('.stat-title').textContent, /\*/);
  assert.match(card.getAttribute('title'), /retention is shorter/);
});
