/**
 * utils/lazyModule.js: memoized dynamic import, retry after failure, silent prefetch.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const { lazyModule } = await import(pathToFileURL(path.join(SRC, 'utils/lazyModule.js')).href);

const flush = () => new Promise((r) => setImmediate(r));

test('the loader runs once and every caller shares the result', async () => {
  let calls = 0;
  const mod = lazyModule(async () => ({ n: ++calls }));
  const [a, b] = await Promise.all([mod.load(), mod.load()]);
  assert.equal(calls, 1);
  assert.strictEqual(a, b);
  assert.strictEqual(await mod.load(), a, 'later calls reuse the loaded module');
});

test('a failed load is reported, not cached: the next call retries', async () => {
  let calls = 0;
  const errors = [];
  const mod = lazyModule(
    async () => {
      if (++calls === 1) throw new Error('chunk 404');
      return { ok: true };
    },
    { onError: (e) => errors.push(e.message) }
  );

  await assert.rejects(mod.load(), /chunk 404/);
  assert.deepEqual(errors, ['chunk 404'], 'onError sees the failure once');

  assert.deepEqual(await mod.load(), { ok: true });
  assert.equal(calls, 2);
  assert.equal(errors.length, 1, 'a successful retry does not report again');
});

test('concurrent callers of a failing load each get the rejection', async () => {
  const errors = [];
  const mod = lazyModule(async () => { throw new Error('boom'); }, { onError: (e) => errors.push(e.message) });
  const results = await Promise.allSettled([mod.load(), mod.load()]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
});

test('prefetch waits, then loads quietly; failures are neither thrown nor reported', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const errors = [];
  const mod = lazyModule(async () => { calls++; throw new Error('offline'); }, { onError: (e) => errors.push(e) });

  mod.prefetch();
  await flush();
  assert.equal(calls, 0, 'nothing loads before the delay, so boot-time requests are not competed with');

  t.mock.timers.tick(3000);
  await flush();
  assert.equal(calls, 1, 'loads after the delay');
  assert.deepEqual(errors, [], 'prefetch failures are silent');

  // ...and the failed prefetch does not poison a later real load
  const retry = lazyModule(async () => ({ ok: 1 }));
  retry.prefetch();
  t.mock.timers.tick(3000);
  await flush();
  assert.deepEqual(await retry.load(), { ok: 1 });
});

test('a prefetched module is reused by load() without a second import', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const mod = lazyModule(async () => ({ n: ++calls }));
  mod.prefetch();
  t.mock.timers.tick(3000);
  await flush();
  assert.deepEqual(await mod.load(), { n: 1 });
  assert.equal(calls, 1);
});
