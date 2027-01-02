/**
 * System Information page: language switching, loading / error states, safety, diagnostics bundle.
 * Runs the real system.html markup, the real i18n runtime and the real page controller in jsdom.
 */
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
const importSrc = (...p) => import(pathToFileURL(path.join(SRC, ...p)).href);

let i18n;
let createSystemInfoPage;
let loadWebInfo;
let classifyReport;
let fmt;
let page;

function report(overrides = {}) {
  const base = {
    schema_version: 2,
    generated_at: '2026-10-15T10:00:00Z',
    status: { level: 'ok', issues: [] },
    overview: {
      application: { name: 'Uptime Guard', version: '1.2.0', version_source: 'image', build_time: '2026-10-01T08:00:00Z', production_mode: 'Production', started_at: '2026-10-14T08:00:00Z', uptime_seconds: 93784, server_time: '2026-10-15T10:00:00Z', timezone: 'Asia/Shanghai', utc_offset: '+0800', config_generation: 3 },
      monitoring: { targets_total: 5, targets_active: 4, targets_checking: 3, targets_notifying: 2, groups_total: 2, groups_active: 2, last_check_at: '2026-10-15T09:59:30Z', last_check_age_seconds: 30, check_interval_seconds: 120, maintenance_active: false, dnd_active: true, retention: { history_hours: 168, stat_daily_days: 365 } },
      database: { mode: 'container', host: 'db', port: 5432, name: 'stats', connected: true, latency_ms: 2.5, server_version: '16.4', size_bytes: 12582912, schema: 'uptime_monitor', migration: { current: 'abc', head: 'abc', state: 'up_to_date' }, error: null },
      storage: { database_data_dir_host: './data/postgres', backup_dir_host: './backups', log_dir_container: '/app/logs', log_file: 'app.log', log_to_file: true },
      network: { api_port: '8087', web_port: '8088', database_published: { bind: '127.0.0.1', port: '15432', network_reachable: false } },
    },
    developer: {
      build: { git_branch: 'main', git_commit: 'abc123', git_tag: null, git_dirty: false, i18n_check: 'passed', image_version: '1.2.0', image_build_time: '2026-10-01T08:00:00Z', image_info_status: 'ok', version_source: 'image', build_time_source: 'image', overrides: [] },
      runtime: { python: '3.12.3', implementation: 'CPython', os: 'Linux', architecture: 'x86_64', hostname: 'abc', pid: 1, uid: 0, in_container: true },
      packages: { fastapi: '0.115.0', sqlalchemy: '2.0.30' },
      database: { driver: 'postgresql+asyncpg', user: 'admin', server_timezone: 'UTC', data_directory_container: null, pool: { size: 10, checkedout: 1, overflow: 0, configured_size: 10 } },
      environment: { proxy: { http: null, https: null, no_proxy: null }, system_info_detail: 'standard' },
    },
  };
  return structuredClone({ ...base, ...overrides });
}

const WEB = { status: 'ok', version: '1.2.0', versionSource: 'build-info.json', build_time: '2026-10-01T08:00:00Z', git_commit: 'abc123', git_branch: 'main', i18n_check: 'passed', configVersion: '1.2.0' };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

before(async () => {
  const html = fs.readFileSync(path.join(SRC, 'system.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/system.html', pretendToBeVisual: true });
  const w = dom.window;
  for (const k of ['window', 'document', 'Node', 'Element', 'MutationObserver', 'localStorage', 'CustomEvent']) globalThis[k] = w[k];
  Object.defineProperty(w.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.defineProperty(w.navigator, 'language', { value: 'en-US', configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  globalThis.fetch = async (url) => {
    const file = path.join(SRC, url);
    if (!fs.existsSync(file)) return { ok: false, status: 404 };
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  };
  i18n = await importSrc('js', 'i18n.js');
  await i18n.initI18n();
  ({ createSystemInfoPage, classifyReport } = await importSrc('js', 'system', 'page.js'));
  ({ loadWebInfo } = await importSrc('js', 'system', 'webInfo.js'));
  fmt = await importSrc('js', 'system', 'format.js');
});

function makePage(overrides = {}) {
  const copied = [];
  const instance = createSystemInfoPage({
    doc: document,
    fetchReport: async () => report(),
    fetchWebInfo: async () => WEB,
    t: i18n.t,
    tEnglish: (key, options) => i18n.i18n.getFixedT('en')(key, options),
    getLanguage: i18n.getLanguage,
    getSupportedLanguages: i18n.getSupportedLanguages,
    onLanguageChange: i18n.onLanguageChange,
    apiBase: 'http://api.test:8087',
    origin: 'http://localhost',
    copyText: async (text) => {
      copied.push(text);
      return true;
    },
    ...overrides,
  });
  instance.copied = copied;
  return instance;
}

const $ = (selector) => document.querySelector(selector);
const statusText = () => $('#system-info-status').textContent;
const content = () => $('#system-info-content').textContent;

beforeEach(async () => {
  window.history.replaceState(null, '', '/system.html'); // the page opens on the tab named by the URL
  await i18n.setLanguage('en');
  await tick();
});

afterEach(() => {
  page?.dispose();
  page = null;
});

test('the status element has no data-i18n: the DOM layer must not be able to bring "Loading…" back', () => {
  const el = $('#system-info-status');
  assert.equal(el.hasAttribute('data-i18n'), false);
  assert.equal(el.hasAttribute('data-i18n-ignore'), true);
});

test('loading → ready renders status, banner, tabs and cards', async () => {
  const gate = deferred();
  page = makePage({ fetchReport: () => gate.promise });
  const started = page.start();
  assert.equal(statusText(), 'Loading system information…');
  assert.equal($('#refresh-system-info').disabled, true);
  gate.resolve(report());
  await started;
  assert.match(statusText(), /^Updated /);
  assert.match($('#system-info-banner').textContent, /Everything looks fine/);
  assert.deepEqual([...document.querySelectorAll('#system-info-tabs [role=tab]')].map((b) => b.textContent), ['Overview', 'Services', 'Logs', 'Developer']);
  assert.match(content(), /Application/);
  assert.match(content(), /1d 2h 3m/); // uptime 93784 s
  assert.match(content(), /12 MB/); // database size
  assert.equal($('#copy-system-info').disabled, false);
  assert.equal($('#refresh-system-info').disabled, false);
});

test('a newer release is included in the System info banner', async () => {
  const key = 'UG_LatestRelease';
  const previous = localStorage.getItem(key);
  localStorage.setItem(key, JSON.stringify({
    tag: '1.3.0',
    name: 'v1.3.0',
    html_url: 'https://github.com/sakura-osa/Uptime-Guard/releases/tag/v1.3.0',
    fetchedAt: Date.now(),
  }));
  try {
    page = makePage();
    await page.start();
    const banner = $('#system-info-banner');
    assert.match(banner.textContent, /Update available — 1.3.0/);
    assert.equal(banner.querySelector('a')?.getAttribute('href'), 'https://github.com/sakura-osa/Uptime-Guard/releases/tag/v1.3.0');
    // assert.match(banner.querySelector('.alert').className, /alert-warning/);
    assert.match(banner.querySelector('.alert').className, /alert-success/);
  } finally {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  }
});


test('BUG FIX: the whole page follows a language switch (no reload, no refetch)', async () => {
  let fetches = 0;
  page = makePage({ fetchReport: async () => (fetches += 1, report()) });
  await page.start();
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(fetches, 1, 'switching language must not refetch');
  assert.match(statusText(), /^更新于 /);
  assert.deepEqual([...document.querySelectorAll('#system-info-tabs [role=tab]')].map((b) => b.textContent), ['概览', '服务', '日志', '开发者']);
  assert.match($('#system-info-banner').textContent, /一切正常/);
  assert.match(content(), /应用/);
  assert.match(content(), /1天 2小时 3分/);
  assert.match(content(), /已连接/);
  assert.match(content(), /最新/); // schema state
  await i18n.setLanguage('zh-TW');
  await tick();
  assert.match(statusText(), /^更新於 /);
  assert.match(content(), /資料庫/);
  assert.match(content(), /1天 2小時 3分/);
  await i18n.setLanguage('en');
  await tick();
  assert.match(statusText(), /^Updated /);
  assert.match(content(), /Database/);
});

test('BUG FIX: "Loading system information…" is shown only while loading, in the current language', async () => {
  const gate = deferred();
  page = makePage({ fetchReport: () => gate.promise });
  const started = page.start();
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.equal(statusText(), '正在载入系统信息…', 'translated while loading');
  gate.resolve(report());
  await started;
  assert.doesNotMatch(statusText(), /载入系统信息/);
  await i18n.setLanguage('en');
  await tick();
  assert.doesNotMatch(statusText(), /Loading/, 'a language switch after loading must not bring Loading… back');
  assert.match(statusText(), /^Updated /);
});

test('booleans, enums and durations are localised (nothing is left in English)', async () => {
  page = makePage();
  await page.start();
  await i18n.setLanguage('zh-CN');
  await tick();
  const text = content();
  assert.match(text, /是|否/);
  assert.doesNotMatch(text, /\bYes\b|\bNo\b|Connected|Up to date/);
});

test('load failure: classified, translated, retry recovers', async () => {
  const failure = Object.assign(new Error('[api] GET /api/v1/system → 500 Internal Server Error'), { status: 500 });
  let fail = true;
  page = makePage({ fetchReport: async () => { if (fail) throw failure; return report(); } });
  await page.start();
  assert.match(statusText(), /Unable to load system information: The server answered with HTTP 500\./);
  assert.equal($('#system-info-status').className.includes('text-error'), true);
  assert.equal($('#system-info-status').getAttribute('title'), failure.message);
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.match(statusText(), /无法载入系统信息.*HTTP 500/);
  fail = false;
  await page.load();
  assert.match(statusText(), /^更新于 /);
  assert.equal($('#system-info-status').className.includes('text-error'), false);
});

test('unreachable API (network error) names the address to check', async () => {
  page = makePage({ fetchReport: async () => { throw new TypeError('Failed to fetch'); } });
  await page.start();
  assert.match(statusText(), /Cannot reach the API at http:\/\/api\.test:8087/);
});

test('an HTML page or an old report format is not mistaken for data', async () => {
  assert.equal(classifyReport('<html></html>'), 'invalid_response');
  assert.equal(classifyReport(null), 'invalid_response');
  assert.equal(classifyReport({ application: {}, deployment: {} }), 'outdated_api');
  assert.equal(classifyReport(report()), 'ok');
  page = makePage({ fetchReport: async () => '<!doctype html><html></html>' });
  await page.start();
  assert.match(statusText(), /not a system information report/);
  assert.equal(content(), '');
  page.dispose();
  page = makePage({ fetchReport: async () => ({ application: { version: '1' }, deployment: {} }) });
  await page.start();
  assert.match(statusText(), /API is older than this web UI/);
});

test('a failed refresh keeps the last good data on screen and says so', async () => {
  let fail = false;
  page = makePage({ fetchReport: async () => { if (fail) throw new TypeError('x'); return report(); } });
  await page.start();
  fail = true;
  await page.load();
  assert.match(statusText(), /Showing the last successful result from /);
  assert.match(content(), /Application/);
});

test('overlapping refreshes: only the latest result is applied', async () => {
  const first = deferred();
  const second = deferred();
  const calls = [];
  page = makePage({ fetchReport: (signal) => { calls.push(signal); return calls.length === 1 ? first.promise : second.promise; } });
  const a = page.start();
  const b = page.load();
  assert.equal(calls[0].aborted, true, 'the older request was aborted');
  second.resolve(Object.assign(report(), { generated_at: '2026-10-15T11:00:00Z' }));
  first.resolve(report());
  await Promise.all([a, b]);
  assert.equal(page.state.report.generated_at, '2026-10-15T11:00:00Z');
});

test('values are escaped (a hostile database name cannot inject markup)', async () => {
  const hostile = report();
  hostile.overview.database.name = '<img src=x onerror="window.__pwned=1">';
  page = makePage({ fetchReport: async () => hostile });
  await page.start();
  assert.equal($('#system-info-content img'), null);
  assert.match(content(), /<img src=x/);
});

test('web/API version skew is reported on the page', async () => {
  page = makePage({ fetchWebInfo: async () => ({ ...WEB, version: '1.1.0' }) });
  await page.start();
  assert.match($('#system-info-banner').textContent, /web UI \(1\.1\.0\) and the API \(1\.2\.0\) are different versions/);
  assert.match($('#system-info-banner').textContent, /Needs attention/);
  await i18n.setLanguage('zh-CN');
  await tick();
  assert.match($('#system-info-banner').textContent, /版本不一致/);
});

test('server issues are shown with their translated wording and severity', async () => {
  const sick = report();
  sick.status = { level: 'error', issues: [{ code: 'db_unreachable', level: 'error', params: { error: 'ConnectionRefusedError' } }, { code: 'dnd_active', level: 'info', params: {} }] };
  sick.overview.database.connected = false;
  sick.overview.database.error = 'ConnectionRefusedError';
  page = makePage({ fetchReport: async () => sick });
  await page.start();
  const banner = $('#system-info-banner').textContent;
  assert.match(banner, /Problems detected/);
  assert.match(banner, /Cannot reach the database \(ConnectionRefusedError\)/);
  assert.ok(banner.indexOf('Cannot reach') < banner.indexOf('Do-Not-Disturb'), 'errors sort before info');
  assert.match(content(), /Not connected \(ConnectionRefusedError\)/);
});

test('developer tab shows build / runtime / libraries; hidden when the server withholds it', async () => {
  page = makePage();
  await page.start();
  page.selectTab('developer');
  assert.match(content(), /Git commit/);
  assert.match(content(), /Libraries/);
  assert.match(content(), /fastapi/);
  assert.equal(document.querySelector('#system-info-tabs [data-tab=developer]').getAttribute('aria-selected'), 'true');
  page.dispose();

  const minimal = report();
  minimal.developer = null;
  page = makePage({ fetchReport: async () => minimal });
  await page.start();
  assert.equal(document.querySelector('#system-info-tabs [data-tab=developer]').disabled, true);
  assert.match($('#system-info-tabs').textContent, /hidden by the server/);
  page.selectTab('developer');
  assert.match(content(), /Application/, 'falls back to the overview');
});

test('copy diagnostics: always English, complete, and free of secrets; notice follows the language', async () => {
  const data = report();
  page = makePage({ fetchReport: async () => data });
  await page.start();
  await i18n.setLanguage('zh-CN');
  await tick();
  await page.copyDiagnostics();
  const text = page.copied[0];
  assert.match(text, /^# Uptime Guard diagnostics/);
  assert.match(text, /- Version: 1\.2\.0/);
  assert.match(text, /## Developer/);
  assert.match(text, /- fastapi: 0\.115\.0/);
  assert.doesNotMatch(text, /[\u4e00-\u9fff]/, 'the support bundle is English whatever the UI language is');
  assert.doesNotMatch(text, /password|secret|token/i);
  assert.match(statusText(), /已复制到剪贴板/);
  await i18n.setLanguage('en');
  await tick();
  assert.match(statusText(), /Diagnostics copied to the clipboard\./);
});

test('copy falls back gracefully and reports failure', async () => {
  page = makePage({ copyText: async () => false });
  await page.start();
  await page.copyDiagnostics();
  assert.match(statusText(), /Could not copy automatically/);
});

// ----------------------------------------------------------------------- helpers
test('format helpers', () => {
  const t = i18n.t;
  assert.equal(fmt.formatDuration(5, t), '5s');
  assert.equal(fmt.formatDuration(3600, t), '1h');
  assert.equal(fmt.formatDuration(93784, t), '1d 2h 3m');
  assert.equal(fmt.formatDuration(86400 * 3, t), '3d');
  assert.equal(fmt.formatBytes(0, 'en'), '0 B');
  assert.equal(fmt.formatBytes(1536, 'en'), '1.5 KB');
  assert.equal(fmt.formatBytes(-1, 'en'), '—');
  assert.equal(fmt.formatUtcOffset('+0800'), 'UTC+08:00');
  assert.equal(fmt.formatUtcOffset('-0330'), 'UTC-03:30');
  assert.equal(fmt.formatUtcOffset('Z'), '');
  assert.equal(fmt.esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(fmt.formatDateTime('not a date', 'en'), 'not a date');
});

test('loadWebInfo: build-info.json wins, an HTML fallback counts as missing', async () => {
  const json = (data) => ({ ok: true, text: async () => JSON.stringify(data) });
  const html = { ok: true, text: async () => '<!doctype html><html></html>' };
  const both = await loadWebInfo({ fetchImpl: async (url) => (url === '/build-info.json' ? json({ version: '1.2.0', git_commit: 'abc' }) : json({ version: '9.9.9' })) });
  assert.deepEqual([both.status, both.version, both.versionSource, both.configVersion, both.git_commit], ['ok', '1.2.0', 'build-info.json', '9.9.9', 'abc']);
  const configOnly = await loadWebInfo({ fetchImpl: async (url) => (url === '/build-info.json' ? html : json({ version: '2.0.0' })) });
  assert.deepEqual([configOnly.status, configOnly.version, configOnly.versionSource], ['missing', '2.0.0', 'config.json']);
  const nothing = await loadWebInfo({ fetchImpl: async () => { throw new TypeError('offline'); } });
  assert.deepEqual([nothing.status, nothing.version], ['missing', null]);
});

// ---- navigation structure (design: Information Architecture & Navigation Design, section 8) ----------------

test('Overview carries operator facts only; deployment details live on the Developer tab', async () => {
  page = makePage();
  await page.start();
  assert.match(content(), /Monitoring data retention/);
  assert.match(content(), /Application/);
  assert.match(content(), /Database/);
  for (const moved of [/Storage and logs/, /Network and ports/, /Build time/, /Database address/, /\.\/data\/postgres/, /8087/]) {
    assert.doesNotMatch(content(), moved, `Overview must not show ${moved}`);
  }
  assert.doesNotMatch(content(), /Data retention\b(?<!Monitoring data retention)/, 'the old card title is gone');

  page.selectTab('developer');
  assert.match(content(), /Network and ports/);
  assert.match(content(), /Storage and logs/);
  assert.match(content(), /Database address/);
  assert.match(content(), /db:5432/);
  assert.match(content(), /Build time shown comes from/);
  assert.match(content(), /\.\/data\/postgres/);
  assert.match(content(), /8087/);
});

test('one owner per fact: no row appears on two cards, and the web version is shown once', async () => {
  const { buildView } = await importSrc('js', 'system', 'model.js');
  const view = buildView(report(), { apiBase: 'http://api.test:8087', web: WEB, language: 'en', supportedLanguages: [], origin: 'http://localhost' });
  const ids = [];
  for (const tab of ['overview', 'developer']) for (const card of view.tabs[tab]) for (const row of card.rows) ids.push(row.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate row ids: ${ids.filter((id, i) => ids.indexOf(id) !== i)}`);
  assert.equal(ids.includes('web_version2'), false);
  assert.equal(ids.includes('web_version'), true);
});

test('card order and ownership: Overview has 4 cards, Developer 9 in the documented order', async () => {
  const { buildView } = await importSrc('js', 'system', 'model.js');
  const view = buildView(report(), { apiBase: 'http://api.test:8087', web: WEB, language: 'en', supportedLanguages: [], origin: 'http://localhost' });
  assert.deepEqual(view.tabs.overview.map((c) => c.id), ['application', 'monitoring', 'retention', 'database']);
  assert.deepEqual(view.tabs.developer.map((c) => c.id), [
    'build', 'web_build', 'runtime', 'db_internal', 'network', 'storage', 'environment', 'frontend', 'packages',
  ]);
  const rows = (tab, card) => view.tabs[tab].find((c) => c.id === card).rows.map((r) => r.id);
  assert.equal(rows('overview', 'application').includes('build_time'), false);
  assert.equal(rows('overview', 'database').includes('db_address'), false);
  assert.ok(rows('developer', 'network').includes('db_address'));
  assert.ok(rows('developer', 'build').includes('build_time'));
  assert.ok(rows('developer', 'build').includes('build_time_source'));
});

test('the server-minimal report shows no deployment details anywhere', async () => {
  const minimal = report();
  minimal.developer = null;
  page = makePage({ fetchReport: async () => minimal });
  await page.start();
  page.selectTab('developer'); // disabled by the server: falls back to the overview
  for (const detail of [/\.\/data\/postgres/, /\/app\/logs/, /8087/, /15432/, /Storage and logs/, /Network and ports/]) {
    assert.doesNotMatch(document.body.textContent, detail, `the page must not show ${detail}`);
  }
});

test('copy diagnostics still contains the moved facts (only their position on the page changed)', async () => {
  page = makePage();
  await page.start();
  await page.copyDiagnostics();
  const text = page.copied[0];
  assert.match(text, /\.\/data\/postgres/);
  assert.match(text, /8087/);
  assert.match(text, /15432/);
});

// ---- tab history ------------------------------------------------------------------------------------------

test('choosing a tab pushes a history entry; the same tab adds none; Back re-applies without pushing', async () => {
  window.history.replaceState(null, '', '/system.html');
  page = makePage();
  await page.start();
  const before = window.history.length;

  page.selectTab('services');
  assert.equal(window.location.hash, '#services');
  assert.equal(window.history.length, before + 1);
  page.selectTab('services');
  assert.equal(window.history.length, before + 1, 'same tab: no new entry');

  page.selectTab('overview');
  assert.equal(window.location.hash, '', 'overview has no hash');
  assert.equal(window.location.pathname, '/system.html');
  assert.equal(window.history.length, before + 2);

  window.history.back();
  await tick(80);
  assert.equal(page.state.tab, 'services');
  assert.equal(window.history.length, before + 2, 'Back never pushes');
  assert.match(content(), /Components|API/);
});

test('"?tab=" is accepted and rewritten to the hash form in place', async () => {
  window.history.replaceState(null, '', '/system.html?tab=services');
  const before = window.history.length;
  page = makePage();
  await page.start();
  assert.equal(page.state.tab, 'services');
  assert.equal(window.location.search, '');
  assert.equal(window.location.hash, '#services');
  assert.equal(window.history.length, before, 'rewritten in place, not pushed');
  window.history.replaceState(null, '', '/system.html');
});
