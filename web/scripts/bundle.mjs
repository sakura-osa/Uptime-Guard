#!/usr/bin/env node
/**
 * Production bundling step. Runs in web/Dockerfile after `npm run build:css`, on the
 * `dist/` tree that already holds a copy of `src/` plus the compiled `dist/css/style.css`.
 *
 *   1. Bundles each page's module entry point with esbuild (minified, code-split, content-hashed).
 *   2. Moves the stylesheets to content-hashed files under `dist/assets/`.
 *   3. Rewrites the `<script type="module">` and `<link rel="stylesheet">` tags of every `dist/*.html`
 *      to the hashed files. With `--preload` it also adds `<link rel="modulepreload">` for each
 *      entry's static chunks. That is OFF by default: measured with a cold cache and a 4x CPU slowdown,
 *      preloading made first paint 7-24% slower (the chunks compete with the render-blocking CSS for
 *      bandwidth) and only improved time-to-first-content, by ~12%, on a 1.6 Mbps / 150 ms link.
 *   4. Verifies the result and removes the now unused `dist/js` and `dist/css`.
 *
 * Everything under `dist/assets/` is immutable (its name changes whenever its content does), which is
 * what lets nginx serve it with a one-year cache lifetime. The dev image does NOT run this: it serves
 * `src/` directly with no build step.
 *
 * Usage: node scripts/bundle.mjs [--src src] [--dist dist] [--no-sourcemap] [--preload]
 */

import { build, transform } from "esbuild";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Module entry point of each page, relative to `src/` (the key becomes the output file prefix). */
export const ENTRIES = {
  main: "js/main.js", // index.html
  admin: "js/admin/adminMain.js", // admin.html
  system: "js/systemInfo.js", // system.html
  reports: "js/reports/reportsMain.js", // reports.html
};

const ASSETS_DIR = "assets";
const HASH_LENGTH = 10;

const SCRIPT_TAG = /<script\s+type="module"\s+src="([^"]+)"\s*><\/script>/g;
const CLASSIC_SCRIPT_TAG = /<script\s+src="([^"]+)"\s*><\/script>/g;
const STYLESHEET_TAG = /<link\s+rel="stylesheet"\s+href="([^"]+)"\s*\/?>/g;

/** @param {string} p @returns {string} URL path with a leading slash and no "./" or "../" segments */
function toSitePath(p) {
  return path.posix.normalize(path.posix.join("/", p));
}

/** @param {Buffer|string} content @returns {string} */
function contentHash(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, HASH_LENGTH);
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Output files an entry loads eagerly: its static `import` chunks, transitively (not the entry itself).
 * Dynamic `import()` targets are not included - those are the lazily loaded chunks.
 *
 * @param {Record<string, { imports: Array<{ path: string, kind: string }> }>} outputs esbuild metafile outputs
 * @param {string} outFile key of `outputs`
 * @returns {Set<string>} keys of `outputs`
 */
export function staticClosure(outputs, outFile, seen = new Set()) {
  for (const imp of outputs[outFile].imports) {
    if (imp.kind !== "import-statement" || seen.has(imp.path)) continue;
    seen.add(imp.path);
    staticClosure(outputs, imp.path, seen);
  }
  return seen;
}

/**
 * Bundles every page entry point into `<dist>/assets`.
 *
 * @returns {Promise<{
 *   scriptsBySitePath: Map<string, { url: string, preloads: string[] }>,
 *   outputs: Array<{ file: string, bytes: number }>,
 *   metafile: import("esbuild").Metafile
 * }>}
 */
export async function bundleScripts({ srcDir, distDir, sourcemap }) {
  const entryPoints = Object.fromEntries(
    Object.entries(ENTRIES).map(([name, rel]) => [name, path.join(srcDir, rel)])
  );

  const result = await build({
    entryPoints,
    outdir: distDir,
    entryNames: `${ASSETS_DIR}/[name]-[hash]`,
    chunkNames: `${ASSETS_DIR}/[name]-[hash]`,
    bundle: true,
    splitting: true,
    format: "esm",
    // The sources already use top-level await (main.js), which needs an ES2022 target.
    target: "es2022",
    minify: true,
    charset: "utf8",
    legalComments: "none",
    sourcemap: sourcemap ? "linked" : false,
    metafile: true,
    logLevel: "warning",
  });

  const outputs = result.metafile.outputs;
  const urlOf = (outFile) => "/" + path.relative(distDir, path.resolve(outFile)).split(path.sep).join("/");

  /** @type {Map<string, { url: string, preloads: string[] }>} */
  const scriptsBySitePath = new Map();
  for (const [outFile, info] of Object.entries(outputs)) {
    if (!info.entryPoint) continue;
    const sourceRel = path.relative(srcDir, path.resolve(info.entryPoint)).split(path.sep).join("/");
    scriptsBySitePath.set(toSitePath(sourceRel), {
      url: urlOf(outFile),
      preloads: [...staticClosure(outputs, outFile)].map((chunk) => urlOf(path.resolve(chunk))),
    });
  }

  return {
    scriptsBySitePath,
    metafile: result.metafile,
    outputs: Object.entries(outputs)
      .filter(([file]) => !file.endsWith(".map"))
      .map(([file, info]) => ({ file: urlOf(file), bytes: info.bytes })),
  };
}

/**
 * Copies every stylesheet under `<dist>/css` to a content-hashed file in `<dist>/assets`.
 *
 * @returns {Promise<Map<string, string>>} original site path (e.g. "/css/style.css") -> hashed URL
 */
export async function hashStylesheets({ distDir }) {
  const cssRoot = path.join(distDir, "css");
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!(await exists(cssRoot))) return map;

  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith(".css")) {
        const content = await fs.readFile(full);
        const base = path.basename(entry.name, ".css");
        const hashedName = `${base}-${contentHash(content)}.css`;
        await fs.mkdir(path.join(distDir, ASSETS_DIR), { recursive: true });
        await fs.writeFile(path.join(distDir, ASSETS_DIR, hashedName), content);
        const sitePath = toSitePath(path.relative(distDir, full).split(path.sep).join("/"));
        map.set(sitePath, `/${ASSETS_DIR}/${hashedName}`);
      }
    }
  }
  await walk(cssRoot);
  return map;
}

/**
 * Rewrites the script and stylesheet tags of one HTML document.
 * Throws on any reference it does not know, so a new page or tag cannot ship unbundled by accident.
 *
 * @param {string} html
 * @param {string} fileName for error messages
 */
export function rewriteHtml(html, fileName, { scriptsBySitePath, stylesheetsBySitePath, preload = false, inlineScripts = new Map() }) {
  const rewritten = html
    // Classic scripts that must run before first paint are inlined (no request): <script src="/js/x.js"></script>
    .replace(CLASSIC_SCRIPT_TAG, (tag, src) => {
      const code = inlineScripts.get(toSitePath(src));
      if (code === undefined) return tag;
      return `<script>${code.replace(/<\/script/gi, "<\\/script")}</script>`;
    })
    .replace(SCRIPT_TAG, (tag, src) => {
      const script = scriptsBySitePath.get(toSitePath(src));
      if (!script) {
        throw new Error(`${fileName}: module script "${src}" is not a bundled entry point (see ENTRIES in scripts/bundle.mjs)`);
      }
      const preloads = preload ? script.preloads.map((url) => `<link rel="modulepreload" href="${url}">`) : [];
      return [...preloads, `<script type="module" src="${script.url}"></script>`].join("\n  ");
    })
    .replace(STYLESHEET_TAG, (tag, href) => {
      if (/^https?:\/\//.test(href)) return tag; // external stylesheets are not ours to rewrite
      const hashed = stylesheetsBySitePath.get(toSitePath(href));
      if (!hashed) {
        throw new Error(`${fileName}: stylesheet "${href}" was not found under dist/css`);
      }
      return tag.replace(href, hashed);
    });
  return rewritten;
}

/**
 * Final safety net over the written output.
 *
 * @returns {Promise<string[]>} problems found (empty when everything is consistent)
 */
export async function verifyDist({ distDir, htmlFiles }) {
  /** @type {string[]} */
  const problems = [];
  for (const file of htmlFiles) {
    const html = await fs.readFile(path.join(distDir, file), "utf8");
    // Anything still pointing at the unbundled sources would 404 once dist/js and dist/css are removed.
    for (const match of html.matchAll(/(?:src|href)="((?:\.\/|\/)?(?:js|css)\/[^"]*)"/g)) {
      problems.push(`${file}: still references unbundled "${match[1]}"`);
    }
    for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
      if (!(await exists(path.join(distDir, match[1])))) {
        problems.push(`${file}: references missing "${match[1]}"`);
      }
    }
  }
  return problems;
}

/** Classic scripts that are inlined into the HTML (they must run before first paint, so no network request). */
const INLINE_SCRIPTS = ["js/i18nPre.js"];

/** @returns {Promise<Map<string, string>>} site path -> minified source */
async function loadInlineScripts({ srcDir }) {
  const map = new Map();
  for (const rel of INLINE_SCRIPTS) {
    const source = await fs.readFile(path.join(srcDir, rel), "utf8");
    const { code } = await transform(source, { minify: true, target: "es2018" });
    map.set(`/${rel}`, code.trim());
  }
  return map;
}

/**
 * @param {{ srcDir: string, distDir: string, sourcemap?: boolean, preload?: boolean }} opts
 * @returns {Promise<{ outputs: Array<{ file: string, bytes: number }>, htmlFiles: string[], metafile: import("esbuild").Metafile }>}
 */
export async function bundle({ srcDir, distDir, sourcemap = true, preload = false }) {
  if (!(await exists(path.join(distDir, "css", "style.css")))) {
    throw new Error(`${path.join(distDir, "css", "style.css")} is missing - run "npm run build:css" first`);
  }

  const { scriptsBySitePath, outputs, metafile } = await bundleScripts({ srcDir, distDir, sourcemap });
  const stylesheetsBySitePath = await hashStylesheets({ distDir });

  const inlineScripts = await loadInlineScripts({ srcDir });

  const htmlFiles = (await fs.readdir(distDir)).filter((name) => name.endsWith(".html"));
  for (const file of htmlFiles) {
    const full = path.join(distDir, file);
    const html = await fs.readFile(full, "utf8");
    await fs.writeFile(full, rewriteHtml(html, file, { scriptsBySitePath, stylesheetsBySitePath, preload, inlineScripts }));
  }

  const problems = await verifyDist({ distDir, htmlFiles });
  if (problems.length) {
    throw new Error(`bundle verification failed:\n  - ${problems.join("\n  - ")}`);
  }

  // Only after verification: the unbundled sources are no longer referenced by any page.
  await fs.rm(path.join(distDir, "js"), { recursive: true, force: true });
  await fs.rm(path.join(distDir, "css"), { recursive: true, force: true });

  return { outputs, htmlFiles, metafile };
}

function parseArgs(argv, webRoot) {
  const args = { src: path.join(webRoot, "src"), dist: path.join(webRoot, "dist"), sourcemap: true, preload: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--src") args.src = path.resolve(argv[++i]);
    else if (argv[i] === "--dist") args.dist = path.resolve(argv[++i]);
    else if (argv[i] === "--no-sourcemap") args.sourcemap = false;
    else if (argv[i] === "--preload") args.preload = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(process.argv.slice(2), webRoot);
  const { outputs, htmlFiles } = await bundle({ srcDir: args.src, distDir: args.dist, sourcemap: args.sourcemap, preload: args.preload });

  const kb = (n) => (n / 1000).toFixed(1).padStart(7);
  console.log(`bundled ${outputs.length} files, rewrote ${htmlFiles.length} pages:`);
  for (const { file, bytes } of outputs.sort((a, b) => b.bytes - a.bytes)) console.log(`  ${kb(bytes)} kB  ${file}`);
}
