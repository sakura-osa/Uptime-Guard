/**
 * scripts/bundle.mjs: the production bundling step.
 * Runs the real esbuild over a copy of the real src/ tree (with a stand-in stylesheet, since the Tailwind
 * build is not what is under test) and checks the output the nginx image will actually serve.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { bundle, rewriteHtml, verifyDist, staticClosure, ENTRIES } = await import(
  pathToFileURL(path.join(WEB, 'scripts', 'bundle.mjs')).href
);

let tmp, distDir, result;
const read = (rel) => fs.readFileSync(path.join(distDir, rel), 'utf8');

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-bundle-'));
  distDir = path.join(tmp, 'dist');
  // what the Dockerfile does before this step: copy src to dist, drop input.css, build the stylesheet
  fs.cpSync(path.join(WEB, 'src'), distDir, { recursive: true });
  fs.rmSync(path.join(distDir, 'css', 'input.css'), { force: true });
  fs.writeFileSync(path.join(distDir, 'css', 'style.css'), '.btn{color:red}');
  result = await bundle({ srcDir: path.join(WEB, 'src'), distDir });
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('every page entry point is bundled and the pages point at hashed files', () => {
  const html = (f) => read(f);
  assert.match(html('index.html'), /<script type="module" src="\/assets\/main-[A-Z0-9]+\.js"><\/script>/);
  assert.match(html('admin.html'), /<script type="module" src="\/assets\/admin-[A-Z0-9]+\.js"><\/script>/);
  assert.match(html('system.html'), /<script type="module" src="\/assets\/system-[A-Z0-9]+\.js"><\/script>/);
  assert.match(html('reports.html'), /<script type="module" src="\/assets\/reports-[A-Z0-9]+\.js"><\/script>/);
  for (const f of ['index.html', 'admin.html', 'system.html', 'reports.html', '50x.html']) {
    assert.match(html(f), /href="\/assets\/style-[0-9a-f]{10}\.css"/, `${f} uses the hashed stylesheet`);
  }
  assert.match(html('admin.html'), /href="\/assets\/status-bar-density-control-[0-9a-f]{10}\.css"/);
});

test('no page references the unbundled sources, and the sources are gone from dist', async () => {
  for (const f of result.htmlFiles) {
    assert.doesNotMatch(read(f), /(?:src|href)="(?:\.\/|\/)?(?:js|css)\//, `${f} still points at js/ or css/`);
  }
  assert.equal(fs.existsSync(path.join(distDir, 'js')), false);
  assert.equal(fs.existsSync(path.join(distDir, 'css')), false);
  assert.deepEqual(await verifyDist({ distDir, htmlFiles: result.htmlFiles }), []);
});

test('runtime-substituted placeholders survive (the container entrypoint rewrites {{bg_color}})', () => {
  assert.match(read('index.html'), /<body class="\{\{bg_color\}\}/);
});

test('pages do not preload chunks by default (it delayed first paint in measurements)', () => {
  assert.doesNotMatch(read('index.html'), /modulepreload/);
});

test('with preload on, modulepreload links point at existing chunks and the entry is not preloaded twice', async () => {
  const d = path.join(tmp, 'dist-preload');
  fs.cpSync(path.join(WEB, 'src'), d, { recursive: true });
  fs.rmSync(path.join(d, 'css', 'input.css'), { force: true });
  fs.writeFileSync(path.join(d, 'css', 'style.css'), '.btn{color:red}');
  await bundle({ srcDir: path.join(WEB, 'src'), distDir: d, preload: true });
  const html = fs.readFileSync(path.join(d, 'index.html'), 'utf8');
  const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
  assert.ok(preloads.length > 0, 'static chunks are preloaded');
  for (const url of preloads) assert.ok(fs.existsSync(path.join(d, url)), `${url} exists`);
  const entry = html.match(/<script type="module" src="([^"]+)"/)[1];
  assert.ok(!preloads.includes(entry));
});

test('non-code assets and runtime files are still shipped', () => {
  for (const rel of ['config.json.template', 'locales/en.json', 'locales/manifest.json', 'images/logo.png', 'favicon.ico']) {
    assert.ok(fs.existsSync(path.join(distDir, rel)), `${rel} is in dist`);
  }
});

// ---- the point of Phase 1: heavy, rarely used code stays out of the first paint -----------------------------

const LAZY_ON_DASHBOARD = [
  'src/js/reports/reportsCharts.js',
  'src/js/reports/reportsView.js',
  'src/js/reports/reportsModalShell.js',
  'src/js/components/QuickEditModal.js',
  'src/js/components/LatencyChartModal.js',
];

function inputsOf(outputs, files) {
  return [...files].flatMap((f) => Object.keys(outputs[f].inputs)).map((p) => p.split(path.sep).join('/'));
}

test('the dashboard entry loads none of the reports/editor/chart-modal code eagerly', () => {
  const { outputs } = result.metafile;
  const mainOut = Object.keys(outputs).find((o) => outputs[o].entryPoint?.endsWith(ENTRIES.main));
  const eager = inputsOf(outputs, [mainOut, ...staticClosure(outputs, mainOut)]);
  for (const mod of LAZY_ON_DASHBOARD) {
    assert.ok(!eager.some((p) => p.endsWith(mod)), `${mod} must be a lazy chunk, not part of the dashboard's first load`);
  }
});

test('...but those modules do exist in the build, as separately loaded chunks', () => {
  const { outputs } = result.metafile;
  const all = inputsOf(outputs, Object.keys(outputs).filter((o) => !o.endsWith('.map')));
  for (const mod of LAZY_ON_DASHBOARD) {
    assert.ok(all.some((p) => p.endsWith(mod)), `${mod} is bundled`);
  }
});

test('the dashboard keeps its small eager footprint (guards against accidental re-bundling of everything)', () => {
  const { outputs } = result.metafile;
  const mainOut = Object.keys(outputs).find((o) => outputs[o].entryPoint?.endsWith(ENTRIES.main));
  const eagerBytes = [mainOut, ...staticClosure(outputs, mainOut)].reduce((n, f) => n + outputs[f].bytes, 0);
  assert.ok(eagerBytes < 330_000, `eager dashboard JS is ${eagerBytes} bytes (budget 330000)`);
});

// ---- failure modes: the build must refuse to ship something broken -------------------------------------------

const maps = (scripts = {}, styles = {}) => ({
  scriptsBySitePath: new Map(Object.entries(scripts)),
  stylesheetsBySitePath: new Map(Object.entries(styles)),
});

test('rewriteHtml rewrites known tags and keeps unrelated markup untouched', () => {
  const out = rewriteHtml(
    '<link rel="stylesheet" href="/css/style.css" />\n<link rel="stylesheet" href="https://cdn.example/x.css">\n<script type="module" src="./js/main.js"></script>',
    'p.html',
    maps({ '/js/main.js': { url: '/assets/main-X.js', preloads: ['/assets/chunk-A.js'] } }, { '/css/style.css': '/assets/style-1.css' })
  );
  assert.match(out, /href="\/assets\/style-1\.css"/);
  assert.match(out, /href="https:\/\/cdn\.example\/x\.css"/, 'external stylesheets are left alone');
  assert.match(out, /<script type="module" src="\/assets\/main-X\.js"><\/script>/);
  assert.doesNotMatch(out, /modulepreload/);
  const withPreload = rewriteHtml('<script type="module" src="/js/main.js"></script>', 'p.html', { ...maps({ '/js/main.js': { url: '/assets/main-X.js', preloads: ['/assets/chunk-A.js'] } }), preload: true });
  assert.match(withPreload, /<link rel="modulepreload" href="\/assets\/chunk-A\.js">\s*<script type="module" src="\/assets\/main-X\.js">/);
});

test('rewriteHtml throws on a module script that is not a registered entry point', () => {
  assert.throws(
    () => rewriteHtml('<script type="module" src="/js/newPage.js"></script>', 'new.html', maps()),
    /new\.html: module script "\/js\/newPage\.js" is not a bundled entry point/
  );
});

test('rewriteHtml throws on a stylesheet that was not built', () => {
  assert.throws(
    () => rewriteHtml('<link rel="stylesheet" href="/css/missing.css">', 'p.html', maps()),
    /stylesheet "\/css\/missing\.css" was not found/
  );
});

test('verifyDist reports leftovers and dangling asset references', async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'v-'));
  fs.writeFileSync(path.join(d, 'a.html'), '<script src="/js/x.js"></script><link href="/assets/gone.css" rel="stylesheet">');
  const problems = await verifyDist({ distDir: d, htmlFiles: ['a.html'] });
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /still references unbundled "\/js\/x\.js"/);
  assert.match(problems.join('\n'), /references missing "\/assets\/gone\.css"/);
});

test('bundle refuses to run before the stylesheet has been built', async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'n-'));
  await assert.rejects(bundle({ srcDir: path.join(WEB, 'src'), distDir: d }), /run "npm run build:css" first/);
});

test('rewriteHtml inlines listed classic scripts and leaves other classic scripts alone', () => {
  const html = '<body><script src="/js/i18nPre.js"></script><script src="/js/other.js"></script></body>';
  const out = rewriteHtml(html, 'x.html', {
    scriptsBySitePath: new Map(),
    stylesheetsBySitePath: new Map(),
    inlineScripts: new Map([['/js/i18nPre.js', 'var a="</script>";']]),
  });
  assert.ok(out.includes('<script>var a="<\\/script>";</script>'), 'inlined, with a closing tag that cannot end the block');
  assert.ok(out.includes('<script src="/js/other.js"></script>'), 'unlisted scripts are untouched');
  assert.ok(!out.includes('src="/js/i18nPre.js"'));
});
