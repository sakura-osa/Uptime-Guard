/**
 * Structural checks for the Settings → Appearance card (admin.html).
 * (No browser here: this pins the DOM order that produces the requested layout.)
 *
 *   Language            Light theme
 *   Dark theme          Default theme mode
 *   Default view mode   Drag click guard
 *   Filter Mode         Status bar density     <- same grid row, tops aligned
 *   toggle              (density spans two rows)
 *   toggle ...
 *
 * DOM order is Filter Mode → Status bar density → toggles, so in the single-column (narrow) layout the
 * toggles always come last.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src', 'admin.html'), 'utf8');
const doc = new JSDOM(html).window.document;
const card = doc.getElementById('ops-card-ui');
const grid = card.querySelector(':scope > .grid');
const cells = [...grid.children];

test('Settings keeps logging fields in the Log card, which belongs to the General group', () => {
  const generalTab = doc.querySelector('[data-section="settings"][data-nav-tab="general"]');
  const logCard = doc.querySelector('[data-ops-card="log"]');
  const checkersCard = doc.querySelector('[data-ops-card="checkers"]');
  assert.ok(generalTab, 'General navigation tab exists');
  assert.equal(doc.querySelectorAll('.settings-ops-tab').length, 0, 'the old scroll-to-card tab row is gone');
  assert.ok(logCard, 'Log settings card exists');
  assert.ok(checkersCard, 'Checkers settings card exists');

  for (const name of [
    'checkers.log.level',
    'checkers.log.file.level',
    'checkers.log.console.level',
    'checkers.log.module_levels',
  ]) {
    assert.ok(logCard.querySelector(`[name="${name}"]`), `${name} belongs to Log`);
    assert.equal(checkersCard.querySelector(`[name="${name}"]`), null, `${name} is not in Checkers`);
  }

  const settingsApp = fs.readFileSync(path.join(ROOT, 'src', 'js', 'admin', 'settingsApp.js'), 'utf8');
  assert.equal((settingsApp.match(/log: "checkers"/g) || []).length, 2,
    'Log tab and autosave both map to the existing checkers namespace');
});

test('the Appearance card is a single two-column grid', () => {
  assert.ok(grid, 'grid exists');
  assert.equal(card.querySelectorAll(':scope > .grid').length, 1, 'no second grid below the selects');
  assert.match(grid.className, /sm:grid-cols-2/);
});

test('Language is the first cell and Light theme the second', () => {
  assert.ok(cells[0].hasAttribute('data-ug-language-settings'));
  assert.ok(cells[0].querySelector('[data-ug-language-label]'));
  assert.ok(cells[1].querySelector('[name="ui.light_theme"]'));
});

test('the language slot carries no name= (never saved to config) and is excluded from DOM auto-translation', () => {
  assert.equal(cells[0].querySelector('[name]'), null);
  assert.ok(cells[0].hasAttribute('data-i18n-ignore'));
});

test('DOM order Filter Mode → Status bar density → toggles (toggles last when the grid collapses to one column)', () => {
  const [filterCell, densityCell, togglesCell] = cells.slice(-3);
  assert.equal(filterCell.querySelector('select').getAttribute('name'), 'ui.filter_mode');
  assert.ok(densityCell.querySelector('#ops-status-bar-density'), 'density is the cell after Filter Mode');
  assert.ok(togglesCell.querySelectorAll('input[type="checkbox"]').length >= 10, 'toggles are the last cell');
  assert.equal(grid.lastElementChild, togglesCell);
});

test('wide layout: density spans two rows so the toggles sit directly under Filter Mode', () => {
  const densityCell = cells[cells.length - 2];
  assert.match(densityCell.className, /sm:row-span-2/);
  assert.equal(cells.length, 9, '6 selects/inputs + Filter Mode + density + toggles');
});

test('all other selects/inputs keep their position and names', () => {
  const names = [...grid.querySelectorAll('[name]')].map((n) => n.getAttribute('name'));
  for (const expected of ['ui.light_theme', 'ui.dark_theme', 'ui.default_theme', 'ui.default_view_mode', 'ui.drag_click_guard_ms', 'ui.filter_mode', 'ui.show_group_icon', 'ui.latency.show_label']) {
    assert.ok(names.includes(expected), `${expected} still present`);
  }
  assert.equal(new Set(names).size, names.length, 'no duplicated field names');
});

test('DND Exempt column headers use the short "column" context in both tables', () => {
  const ths = [...doc.querySelectorAll('th[data-sort="dnd_exempt"]')];
  assert.equal(ths.length, 2);
  for (const th of ths) assert.equal(th.getAttribute('data-i18n-context'), 'column');
  // the filter labels above the tables use the same short wording as the headers
  const filterLabels = [...doc.querySelectorAll('.label .text-caption[data-i18n="DND Exempt"]')];
  assert.equal(filterLabels.length, 2);
  for (const label of filterLabels) assert.equal(JSON.parse(label.getAttribute('data-i18n-opts')).context, 'column');
});

test('LatencyChartModal wraps chart + legend in the same card section used by the reports view', () => {
  const js = fs.readFileSync(path.join(ROOT, 'src', 'js', 'components', 'LatencyChartModal.js'), 'utf8');
  const m = js.match(/<section class="reports-view-chart[^"]*">([\s\S]*?)<\/section>/);
  assert.ok(m, 'section present');
  assert.ok(m[1].includes('data-role="chart"') && m[1].includes('data-role="legend"'));
});


test('Advanced settings are hidden by default without disabling or removing form fields', () => {
  const button = doc.getElementById('btn-settings-advanced');
  const form = doc.getElementById('ops-settings-form');
  assert.ok(button, 'Advanced button exists');
  assert.equal(doc.getElementById('btn-settings-refresh'), null, 'Settings has no Refresh (entering the section reloads it)');
  assert.ok(button.parentElement.contains(doc.getElementById('settings-meta-bar')), 'the mode toggle sits with the caption, not in an action cluster');
  assert.equal(button.getAttribute('aria-pressed'), 'false');

  const names = [
    'ui.drag_click_guard_ms',
    'ui.filter_mode',
    'ui.show_group_icon',
    'ui.show_target_icon',
    'ui.enable_multi_mode',
    'ui.enable_compact_mode',
    'ui.enable_relaxed_mode',
    'ui.enable_aggregate_mode',
    'ui.group_default_expanded',
    'ui.compact_show_statusbar',
    'ui.status_bar_merge_same_status',
    'ui.latency.show_sparkline',
    'ui.latency.default_expanded',
    'ui.latency.show_label',
    'checkers.retry_count',
    'checkers.retry_delay',
    'checkers.log.module_levels',
    'checkers.max_alert_count',
    'checkers.alert_reopen_interval',
    'checkers.min_consecutive_failures',
    'checkers.recovery_notify',
    'scheduler.max_blocks',
  ];

  assert.ok(form, 'settings form exists');
  for (const name of names) {
    const field = form.querySelector(`[name="${name}"]`);
    assert.ok(field, `${name} remains in the settings form`);
    assert.equal(field.disabled, false, `${name} is not disabled while hidden`);
    assert.ok(field.closest('[data-advanced-setting]')?.classList.contains('hidden'),
      `${name} is hidden by its advanced wrapper`);
  }

  const density = doc.querySelector('#ops-card-ui [data-advanced-setting] #ops-status-bar-density');
  assert.ok(density, 'status bar density is hidden with advanced settings');
  assert.equal(doc.querySelectorAll('#ops-card-connection [data-advanced-setting]').length, 0,
    'Connection has no advanced-only controls');
});

test('Maintenance and DND enabled descriptions render below their toggle labels', () => {
  for (const [cardId, fieldName] of [
    ['ops-card-maintenance', 'time_windows.maintenance.enabled'],
    ['ops-card-dnd', 'time_windows.dnd.enabled'],
  ]) {
    const card = doc.getElementById(cardId);
    const toggle = card.querySelector(`[name="${fieldName}"]`);
    const label = toggle.closest('label');
    const wrapper = label.parentElement;
    const description = label.nextElementSibling;
    assert.ok(description?.matches('p[data-i18n-note]'), `${fieldName} description is a paragraph after the label`);
    assert.equal(label.querySelector('[data-i18n-note]'), null, `${fieldName} description is not inside the toggle label`);
    assert.equal(wrapper.classList.contains('sm:col-span-2'), true, `${fieldName} description spans the card width`);
  }
});


test('Settings generation is displayed beside the Operational settings caption', () => {
  const header = doc.getElementById('panel-settings').querySelector(':scope > div');
  const caption = header.querySelector('[data-i18n="Operational settings"]');
  const generation = header.querySelector('#settings-meta-bar');
  assert.ok(caption, 'Operational settings caption exists');
  assert.ok(generation, 'generation metadata exists');
  assert.equal(caption.parentElement, generation.parentElement, 'generation is on the same row as the caption');
  assert.equal(doc.querySelectorAll('#settings-meta-bar').length, 1);
});

test('Checker toggles are side by side with descriptions below each toggle', () => {
  const grid = doc.querySelector('#ops-card-checkers > .grid');
  const ssl = grid.querySelector('[name="checkers.content_checker.http_ignore_ssl"]');
  const tls = grid.querySelector('[name="checkers.tls.enabled"]');
  for (const toggle of [ssl, tls]) {
    const label = toggle.closest('label');
    const wrapper = label.parentElement;
    assert.ok(wrapper.classList.contains('form-control'));
    assert.ok(label.nextElementSibling?.matches('p[data-i18n-note]'),
      'description is a paragraph below its toggle label');
    assert.equal(label.querySelector('[data-i18n-note]'), null,
      'description is outside the toggle label');
  }
  assert.equal(ssl.closest('.form-control').nextElementSibling, tls.closest('.form-control'),
    'checker toggles occupy adjacent grid cells');
  assert.match(grid.className, /sm:grid-cols-2/);
});
