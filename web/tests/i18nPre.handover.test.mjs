/**
 * A page translated by js/i18nPre.js is taken over by i18n.js without losing the English source:
 * switching to English restores the original text exactly, and the dictionary cache follows the language.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const PRE = fs.readFileSync(path.join(SRC, 'js', 'i18nPre.js'), 'utf8');
const zh = JSON.parse(fs.readFileSync(path.join(SRC, 'locales', 'zh-CN.json'), 'utf8'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let w; let d; let i18n;

before(async () => {
  const dom = new JSDOM(`<!doctype html><html class="i18n-pending"><head><title>Uptime Guard</title></head><body>
    <nav id="crumb">Dashboard</nav><h1 id="h">Save</h1>
    <button id="b" title="Pause" data-i18n="[aria-label]Close;Resume">Resume</button></body></html>`, { url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only' });
  w = dom.window; d = w.document;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent']) globalThis[k] = w[k];
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, url);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  // A previous visit in Chinese left a dictionary behind; this page view is translated before i18n.js starts.
  w.localStorage.setItem('UG_Language', 'zh-CN');
  w.localStorage.setItem('UG_I18N_PRE', JSON.stringify({ lng: 'zh-CN', dir: 'ltr', sig: 'zh-CN', dict: zh }));
  w.eval(PRE);
  i18n = await import(pathToFileURL(path.join(SRC, 'js', 'i18n.js')).href);
});

test('before i18n.js runs the static markup is already Chinese and the page is visible', () => {
  assert.equal(d.getElementById('crumb').textContent, zh.Dashboard);
  assert.equal(d.documentElement.classList.contains('i18n-pending'), false);
});

test('i18n.js adopts the pre-translated nodes: Chinese stays, then English is restored exactly', async () => {
  await i18n.initI18n();
  assert.equal(i18n.getLanguage(), 'zh-CN');
  assert.equal(d.getElementById('crumb').textContent, zh.Dashboard);
  assert.equal(d.getElementById('b').getAttribute('title'), zh.Pause);

  await i18n.setLanguage('en');
  assert.equal(d.getElementById('crumb').textContent, 'Dashboard');
  assert.equal(d.getElementById('h').textContent, 'Save');
  assert.equal(d.getElementById('b').getAttribute('title'), 'Pause');
  assert.equal(d.getElementById('b').getAttribute('aria-label'), 'Close');
  assert.equal(d.getElementById('b').textContent, 'Resume');

  await i18n.setLanguage('zh-CN');
  assert.equal(d.getElementById('crumb').textContent, zh.Dashboard);
  assert.equal(d.getElementById('b').getAttribute('title'), zh.Pause);
});

test('the dictionary cache follows the language: saved for Chinese, removed for English', async () => {
  await i18n.setLanguage('zh-CN');
  await wait(400);
  const saved = JSON.parse(w.localStorage.getItem('UG_I18N_PRE'));
  assert.equal(saved.lng, 'zh-CN');
  assert.equal(saved.sig, 'zh-CN');
  assert.equal(saved.dict.Dashboard, zh.Dashboard);
  assert.equal(w.localStorage.getItem('UG_I18N_HINT'), 'zh-CN');

  await i18n.setLanguage('en');
  await wait(400);
  assert.equal(w.localStorage.getItem('UG_I18N_PRE'), null);
  assert.equal(w.localStorage.getItem('UG_I18N_HINT'), null);
});
