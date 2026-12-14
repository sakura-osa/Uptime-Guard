/**
 * lifecycle/refreshLifecycle.js: the dashboard poll period follows scheduler.interval live
 * (changing it in Settings must not need a page reload).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const { createRefreshLifecycle } = await import(pathToFileURL(path.join(SRC, 'lifecycle/refreshLifecycle.js')).href);

function setup(initialInterval) {
  const armed = [];     // periods (ms) passed to setInterval
  const cleared = [];
  let nextId = 1;
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms) => { armed.push(ms); return nextId++; };
  globalThis.clearInterval = (id) => { cleared.push(id); };
  let interval = initialInterval;
  let timer = null;
  const store = {
    getGlobalInterval: () => interval,
    getRefreshTimer: () => timer,
    setRefreshTimer: (t) => { timer = t; },
    clearRefreshTimer: () => { if (timer != null) globalThis.clearInterval(timer); timer = null; },
  };
  const lifecycle = createRefreshLifecycle({ store, load: async () => {}, refreshStatusBars: () => {} });
  return {
    lifecycle, armed, cleared,
    setInterval: (v) => { interval = v; },
    restore() { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; },
  };
}

test('the poll period is the scheduler interval (no halving), falling back to 60 s', () => {
  const t = setup(180);
  try {
    t.lifecycle.startAutoRefresh();
    assert.deepEqual(t.armed, [180_000]);
    const bad = setup(0);
    try { bad.lifecycle.startAutoRefresh(); assert.deepEqual(bad.armed, [60_000]); } finally { t.restore(); }
  } finally { t.restore(); }
});

test('calling startAutoRefresh again with an unchanged interval keeps the running timer', () => {
  const t = setup(60);
  try {
    t.lifecycle.startAutoRefresh();
    t.lifecycle.startAutoRefresh();
    t.lifecycle.startAutoRefresh();
    assert.deepEqual(t.armed, [60_000], 'armed once: the countdown is not reset on every data tick');
    assert.deepEqual(t.cleared, []);
  } finally { t.restore(); }
});

test('a changed scheduler.interval re-arms the timer with the new period', () => {
  const t = setup(60);
  try {
    t.lifecycle.startAutoRefresh();
    t.setInterval(30);
    t.lifecycle.startAutoRefresh();
    assert.deepEqual(t.armed, [60_000, 30_000]);
    assert.equal(t.cleared.length, 1, 'the old timer was cleared');
  } finally { t.restore(); }
});

test('stopAutoRefresh forgets the armed period, so the next start arms again', () => {
  const t = setup(60);
  try {
    t.lifecycle.startAutoRefresh();
    t.lifecycle.stopAutoRefresh();
    t.lifecycle.startAutoRefresh();
    assert.deepEqual(t.armed, [60_000, 60_000]);
  } finally { t.restore(); }
});
