/**
 * Pre-paint translation: js/i18nPre.js (static markup, from the dictionary cached by i18n.js) and its hand-over to i18n.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const PRE = fs.readFileSync(path.join(SRC, 'js', 'i18nPre.js'), 'utf8');
const zh = JSON.parse(fs.readFileSync(path.join(SRC, 'locales', 'zh-CN.json'), 'utf8'));

const MARKUP = `<nav id="crumb">Dashboard</nav>
  <button id="b" title="Pause" data-i18n="[aria-label]Close;Resume">Resume</button>
  <h1 id="h">  Save  </h1>
  <span id="ign" data-i18n-ignore>Save</span>
  <input id="q" placeholder="Save">
  <span id="rich" data-i18n="Dashboard">Dashboard</span>
  <script id="s">var Save = 1;</script>
  <p id="unknown">Some text that is not a key</p>`;

function page({ cache, lang = 'zh-CN', languages = ['en-US'], markup = MARKUP } = {}) {
  const dom = new JSDOM(`<!doctype html><html class="i18n-pending"><head></head><body>${markup}</body></html>`, { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window;
  if (lang) w.localStorage.setItem('UG_Language', lang);
  if (cache !== undefined) w.localStorage.setItem('UG_I18N_PRE', typeof cache === 'string' ? cache : JSON.stringify(cache));
  Object.defineProperty(w.navigator, 'languages', { value: languages, configurable: true });
  const run = () => w.eval(PRE);
  return { w, d: w.document, run, $: (id) => w.document.getElementById(id) };
}

const goodCache = (extra = {}) => ({ lng: 'zh-CN', dir: 'ltr', sig: 'zh-CN', dict: zh, ...extra });

test('translates text, data-i18n, attributes and placeholders; skips ignored, script and unknown text', () => {
  const t = page({ cache: goodCache() });
  t.run();
  assert.equal(t.$('crumb').textContent, zh['Dashboard']);
  assert.equal(t.$('h').textContent, `  ${zh['Save']}  `, 'surrounding whitespace is kept');
  assert.equal(t.$('b').getAttribute('title'), zh['Pause']);
  assert.equal(t.$('b').getAttribute('aria-label'), zh['Close']);
  assert.equal(t.$('b').textContent, zh['Resume']);
  assert.equal(t.$('rich').textContent, zh['Dashboard']);
  assert.equal(t.$('q').getAttribute('placeholder'), zh['Save']);
  assert.equal(t.$('ign').textContent, 'Save');
  assert.equal(t.$('s').textContent, 'var Save = 1;');
  assert.equal(t.$('unknown').textContent, 'Some text that is not a key');
  assert.equal(t.d.documentElement.lang, 'zh-CN');
});

test('the hidden class is always removed, and every changed text/attribute is registered with its English source', () => {
  const t = page({ cache: goodCache() });
  t.run();
  assert.equal(t.d.documentElement.classList.contains('i18n-pending'), false);
  const node = t.$('crumb').firstChild;
  const registered = t.w.__ugPre.text.get(node);   // created inside jsdom: compare fields, not the object
  assert.equal(registered.source, 'Dashboard');
  assert.equal(registered.applied, zh['Dashboard']);
  assert.equal(t.w.__ugPre.attr.get(t.$('b')).get('title').source, 'Pause');
  assert.equal(t.$('b').getAttribute('data-i18n-default'), 'Resume', 'the English default is kept for i18n.js');
});

test('without a usable cache nothing changes and the page is still revealed', () => {
  const cases = {
    'no cache': page({}),
    'corrupt JSON': page({ cache: '{not json' }),
    'cache is English': page({ cache: goodCache({ lng: 'en' }) }),
    'saved for another language choice': page({ cache: goodCache({ sig: 'zh-TW' }) }),
    'no dictionary': page({ cache: { lng: 'zh-CN', sig: 'zh-CN' } }),
  };
  for (const [name, t] of Object.entries(cases)) {
    t.run();
    assert.equal(t.$('crumb').textContent, 'Dashboard', name);
    assert.equal(t.d.documentElement.classList.contains('i18n-pending'), false, `${name}: revealed`);
  }
});

test('the cache is matched against the navigator language when the user never chose one', () => {
  const t = page({ lang: null, languages: ['zh-CN', 'en'], cache: goodCache({ sig: 'zh-CN,en' }) });
  t.run();
  assert.equal(t.$('crumb').textContent, zh['Dashboard']);
  const other = page({ lang: null, languages: ['fr-FR'], cache: goodCache({ sig: 'zh-CN,en' }) });
  other.run();
  assert.equal(other.$('crumb').textContent, 'Dashboard', 'browser language changed: cache not used');
});

test('strings with {{placeholders}} are left for i18n.js', () => {
  const t = page({ cache: goodCache({ dict: { Dashboard: 'Hello {{name}}' } }) });
  t.run();
  assert.equal(t.$('crumb').textContent, 'Dashboard');
});

test('works on a large static page quickly (admin.html-sized)', () => {
  const big = Array.from({ length: 4000 }, (_, i) => `<div><label>Save</label><span>Resume</span><i>${i}</i></div>`).join('');
  const t = page({ cache: goodCache(), markup: big });
  const start = process.hrtime.bigint();
  t.run();
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(ms < 400, `translating 4000 blocks took ${ms.toFixed(0)} ms in jsdom`);
  assert.equal(t.d.querySelector('label').textContent, zh['Save']);
});
