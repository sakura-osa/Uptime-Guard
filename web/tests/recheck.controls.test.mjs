/**
 * Regression: per-target / per-group recheck controls, HeaderControls order,
 * and card hover-action flags.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('constants export card action visibility flags (default false)', () => {
  const src = read('src/js/config/constants.js');
  for (const name of [
    'AGGREGATE_ROW_ACTIONS_ALWAYS_VISIBLE',
    'AGGREGATE_CARD_ACTIONS_ALWAYS_VISIBLE',
    'COMPACT_CARD_ACTIONS_ALWAYS_VISIBLE',
    'RELAXED_CARD_ACTIONS_ALWAYS_VISIBLE',
  ]) {
    assert.match(src, new RegExp(`export const ${name}\\s*=\\s*false`));
  }
});

test('HeaderControls split mode order is new-target then mute|unmute|pause|resume then recheck', () => {
  const src = read('src/js/components/HeaderControls.js');
  const splitStart = src.indexOf('function createSplitButtons');
  assert.ok(splitStart > 0);
  const splitBody = src.slice(splitStart, src.indexOf('/* ------------------------------------------------------------------', splitStart));
  const muteIdx = splitBody.indexOf('data-action="mute"');
  const unmuteIdx = splitBody.indexOf('data-action="unmute"');
  const pauseIdx = splitBody.indexOf('data-action="pause"');
  const resumeIdx = splitBody.indexOf('data-action="resume"');
  assert.ok(muteIdx >= 0 && unmuteIdx > muteIdx);
  assert.ok(pauseIdx > unmuteIdx && resumeIdx > pauseIdx);

  const createStart = src.indexOf('export function createControlButtons');
  const createBody = src.slice(createStart, src.indexOf('function createToggleButtons'));
  const newTargetCall = createBody.indexOf('createNewTargetButton()');
  const modeCall = createBody.indexOf('createSplitButtons()');
  const recheckBtn = createBody.indexOf('data-action="recheck"');
  assert.ok(newTargetCall >= 0 && newTargetCall < modeCall, 'new target must come before mute');
  assert.ok(modeCall >= 0 && recheckBtn > modeCall, 'recheck must come after mute/pause buttons');
  assert.match(src, /iconNewTarget/);
  assert.match(src, /data-action="new-target"/);
});

test('ControlToggles renders a recheck button after pause', () => {
  const src = read('src/js/components/ControlToggles.js');
  assert.match(src, /iconRecheck/);
  assert.match(src, /data-action="recheck"/);
  assert.match(src, /data-recheck-spin/);
  const pauseIdx = src.lastIndexOf('data-action="toggle-check-enabled"');
  const recheckIdx = src.lastIndexOf('data-action="recheck"');
  assert.ok(recheckIdx > pauseIdx, 'recheck button must follow pause in markup');
});

test('recheck event module binds scoped recheck and per-entity completion', () => {
  const src = read('src/js/events/recheck.js');
  assert.match(src, /export function bindRecheckControls/);
  assert.match(src, /export function setRecheckBusy/);
  assert.match(src, /export async function recheckEntitiesIndividually/);
  assert.match(src, /export function collectGroupMemberIds/);
  assert.match(src, /export function collectAllEntityRecheckIds/);
  assert.match(src, /refreshAfterRecheck/);
  assert.match(src, /showLoading:\s*false/);
  assert.doesNotMatch(src, /reload\(\{\s*showLoading:\s*false,\s*light:\s*true/);
});

test('bindAllEvents wires getCheckService and reload into bindRecheckControls', () => {
  const src = read('src/js/events/index.js');
  assert.match(src, /bindRecheckControls/);
  assert.match(src, /getCheckService/);
  assert.match(src, /bindRecheckControls\(\{[\s\S]*?reload/);
});

test('header recheck triggers silent reload after success (no light dim)', () => {
  const src = read('src/js/components/headerControlsBinding.js');
  assert.match(src, /reload\s*=\s*null/);
  assert.match(src, /showLoading:\s*false/);
  assert.doesNotMatch(src, /reload\(\{\s*showLoading:\s*false,\s*light:\s*true/);
});

test('header recheck uses per-entity recheck and keeps header busy until all settle', () => {
  const src = read('src/js/components/headerControlsBinding.js');
  assert.match(src, /recheckEntitiesIndividually/);
  assert.match(src, /collectAllEntityRecheckIds/);
  assert.match(src, /loadFilteredEntityIds/);
});

test('EntitySurface uses card ALWAYS_VISIBLE flags for name actions', () => {
  const src = read('src/js/components/EntitySurface.js');
  assert.match(src, /AGGREGATE_CARD_ACTIONS_ALWAYS_VISIBLE/);
  assert.match(src, /COMPACT_CARD_ACTIONS_ALWAYS_VISIBLE/);
  assert.match(src, /RELAXED_CARD_ACTIONS_ALWAYS_VISIBLE/);
  assert.match(src, /entity-surface-name-actions/);
  assert.match(src, /entity-surface-name-actions--collapsed/);
  assert.match(src, /entity-surface-name-actions--always/);
  assert.match(src, /iconMoreSmall/);
  // Whole controls bar (including mute/pause/recheck) is composed into the
  // expandedActionsInner cluster that is rendered inside the expanded slot.
  assert.match(src, /const expandedActionsInner[\s\S]*?\$\{controlsHtml/);
  assert.match(src, /entity-surface-actions-expanded[\s\S]*?\$\{expandedActionsInner\}/);
});

test('locales include group recheck strings', () => {
  for (const loc of ['en.json', 'zh-CN.json', 'zh-TW.json']) {
    const data = JSON.parse(read(`src/locales/${loc}`));
    for (const key of [
      'Recheck group',
      'Rechecking group…',
      'Re-Check triggered for group',
      'No targets in this group',
    ]) {
      assert.equal(typeof data[key], 'string', `${loc} missing ${key}`);
      assert.ok(data[key].length > 0);
    }
  }
});
