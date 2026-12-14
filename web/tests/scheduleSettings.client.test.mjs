/**
 * Maintenance / DND settings client: optimistic concurrency, structured errors, no /time-windows client any more.
 * Pure modules: no DOM needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
const { createApiClient } = await load('api/client.js');
const { createEndpoints } = await load('api/endpoints.js');
const { describeScheduleError, isStaleGeneration } = await load('utils/scheduleErrors.js');
const { canonicalRuleType, TYPE_TIME_WINDOW, TYPE_CRON_WINDOW } = await load('utils/scheduleRuleTypes.js');

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function api(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, endpoints: createEndpoints(createApiClient({ baseUrl: 'http://api.test:8087', fetchImpl })) };
}

test('patchSettings sends expected_generation only when given', async () => {
  const { endpoints, calls } = api(() => json({ ok: 1 }));
  await endpoints.patchSettings('time_windows', { dnd: { enabled: false, rules: [] } });
  await endpoints.patchSettings('time_windows', { dnd: { enabled: false, rules: [] } }, undefined, { expectedGeneration: 7 });
  assert.equal(calls[0].url, 'http://api.test:8087/api/v1/config/settings/time_windows');
  assert.equal(calls[1].url, 'http://api.test:8087/api/v1/config/settings/time_windows?expected_generation=7');
  assert.equal(calls[1].init.method, 'PATCH');
});

test('the /time-windows client functions are gone', () => {
  const { endpoints } = api(() => json({}));
  for (const name of ['listTimeWindows', 'createTimeWindow', 'deleteTimeWindow', 'patchTimeWindow']) {
    assert.equal(endpoints[name], undefined, name);
  }
});

test('a structured API error keeps its detail so the code can be mapped', async () => {
  const detail = { code: 'stale_generation', expected: 3, current: 5 };
  const { endpoints } = api(() => json({ detail }, 409));
  await assert.rejects(
    () => endpoints.patchSettings('time_windows', {}, undefined, { expectedGeneration: 3 }),
    (err) => {
      assert.equal(err.status, 409);
      assert.deepEqual(err.detail, detail);
      assert.equal(isStaleGeneration(err), true);
      return true;
    },
  );
});

test('error codes become localized messages; unknown ones fall back to the error text', () => {
  const err = (detail, message = 'boom') => Object.assign(new Error(message), { detail });
  assert.match(describeScheduleError(err({ code: 'stale_generation' })), /changed elsewhere/);
  assert.match(describeScheduleError(err({ code: 'rules_required_when_enabled' })), /At least one rule is required/);
  assert.equal(
    describeScheduleError(err({ code: 'cron_too_frequent', min_interval_minutes: 15 })),
    'Triggers must be at least 15 minutes apart.',
  );
  assert.equal(describeScheduleError(err({ code: 'duration_too_long', max: 10080 })), 'Duration is too long (maximum 10080 minutes).');
  assert.equal(describeScheduleError(err({ code: 'something_new' }, 'raw message')), 'raw message');
  assert.equal(describeScheduleError(new Error('plain failure')), 'plain failure');
  assert.equal(isStaleGeneration(err({ code: 'cron_syntax_invalid' })), false);
});

test('legacy rule type names map to the stored names', () => {
  assert.equal(canonicalRuleType('window'), TYPE_TIME_WINDOW);
  assert.equal(canonicalRuleType('cron'), TYPE_CRON_WINDOW);
  assert.equal(canonicalRuleType('time_window'), TYPE_TIME_WINDOW);
  assert.equal(canonicalRuleType('cron_window'), TYPE_CRON_WINDOW);
});


// ---- guards found by reviewing a merge of this feature ------------------------------------------------------
import fs from 'node:fs';
const read = (rel) => fs.readFileSync(path.resolve(SRC, '..', '..', rel), 'utf8');
test('every settings save that can carry Maintenance / DND goes through the generation check', () => {
  const src = read('src/js/admin/settingsApp.js');
  // A PATCH with a variable namespace must be the else-branch of the time_windows special case; the literal ones are
  // the other namespaces or the helper itself.
  const calls = [...src.matchAll(/service\.patchSettings\(\s*(["\w]+)\s*,/g)];
  assert.ok(calls.length >= 4, 'the call sites are still found'); // density, time_windows helper, two card saves
  for (const m of calls) {
    const arg = m[1];
    const before = src.slice(Math.max(0, m.index - 220), m.index);
    if (arg === '"time_windows"') {
      assert.match(before, /async function patchTimeWindows/, 'a literal time_windows PATCH lives only in patchTimeWindows');
    } else if (arg === 'ns') {
      assert.match(before, /ns === "time_windows"/, `a PATCH of a variable namespace must branch on time_windows:\n${before.slice(-160)}`);
    } else {
      assert.match(arg, /^"(scheduler|checkers|ui)"$/, `unexpected namespace ${arg}`);
    }
  }
});
test('the Maintenance / DND value holders declare their value type once (json)', () => {
  const html = read('src/admin.html');
  const holders = [...html.matchAll(/<textarea[^>]*name="time_windows\.(?:maintenance|dnd)\.rules"[^>]*>/g)];
  assert.equal(holders.length, 2);
  for (const [tag] of holders) {
    assert.equal((tag.match(/data-value-type=/g) || []).length, 1, tag);
    assert.match(tag, /data-value-type="json"/);
  }
  for (const [tag] of html.matchAll(/<(?:textarea|input|select)\b[^>]*>/g)) {
    const names = [...tag.matchAll(/\s([a-z][a-z0-9-]*)=/g)].map((x) => x[1]);
    assert.equal(new Set(names).size, names.length, `duplicate attribute in ${tag.slice(0, 120)}`);
  }
});
