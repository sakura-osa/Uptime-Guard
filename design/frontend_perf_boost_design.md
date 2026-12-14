Glad it's fixed. Let me look at `index.html` and what it pulls in at load time.

The nginx config has no gzip and no cache headers, and the app loads as unbundled ES modules. Let me see the tail of `index.html`, the boot sequence, and the actual payload sizes.

Boot is a long serial chain. Let me read `load()`/`start()` to see exactly what happens between "JS parsed" and "first row on screen".

There's a snapshot cache already (`writeCachedSnapshot`). Let me check whether first paint actually uses it, how many API calls `loadGroupedData` makes, and what the refresh loop re-renders.

Two more things to verify: the inline pre-paint theme script reads `UG_Theme` while `theme.js` documents `UG_ThemeSelection`, and whether the admin UI really needs all 35 daisyUI themes.

The bundle is a big win: 857 KB → 339 KB raw, 248 → 98 KB gzip, 73 requests → 1. The second measurement printed nothing; let me re-run it to size the lazy chunks.

Last check before writing the plan: whether the duplicate `fetchIntervals` call is really two network requests or is memoized, so I don't overstate it.

I reviewed `index.html` together with everything on its critical path (`main.js`, i18n, the data layer, nginx, Dockerfile) and measured payloads by building the real CSS and bundling the real JS. I couldn't measure runtime timings (LCP, TTI), because that needs your backend, so the byte and request counts are measured but the timing impact is estimated.

## What I found

Today the first load goes through this chain:

`HTML → CSS → 73 JS modules (import depth 14) → manifest.json → en.json → runtime-config API → intervals → groups → history ‖ latency → render`

| Finding | Evidence |
|---|---|
| **nginx sends everything uncompressed** | No `gzip` in `nginx.conf`. Critical path is about 1.46 MB on the wire. |
| **`logo.png` is the largest asset** | 267 KB (2077×347) shown at 28px high. At 3× retina it needs about 13 KB as webp. It is also the likely LCP element. |
| **Unbundled ES modules** | 73 files, 857 KB raw. Each import level is discovered only after its parent is parsed. nginx on :80 means HTTP/1.1 with 6 connections. |
| **~23% of that JS isn't needed for first paint** | Reports (~130 KB), `QuickEditModal`, and `LatencyChartModal` (~200 KB raw together) are statically imported but only used on click. There are no real `import()` calls anywhere. |
| **i18n blocks boot** | `main.js` does `await initI18n()` first, and that fetches `manifest.json` and then the 90 KB locale, sequentially, with `no-cache`, only after all 73 modules load. |
| **API calls are serial and duplicated** | `intervals → groups → [history ‖ latency]`. `getIntervals` fires twice per load (in `load()` and again in `loadGroupedData`) and isn't memoized, so every 60s tick makes 5 requests where 3 would do. |
| **Stale-while-revalidate paint is delayed and incomplete** | The snapshot paints only after `await loadRuntimeConfigFromApi()`. `writeCachedSnapshot` is called with 3 args but takes 2, so `latencyRows` is never cached. |
| **Per-card `backdrop-blur-xl` + `shadow-2xl`** | Set on every card in relaxed and compact mode. This is a known scroll and paint cost, though I haven't profiled it. |
| **Other cleanup** | Unused `logo1.png` (682 KB) ships in the image. `#dash-stats` and `#app` are empty until data arrives, which causes layout shift. There is no `<html lang>`, and `{{bg_color}}` is a literal junk class on `<body>`. |

Two things I checked that are **not** worth doing:

- **Trimming daisyUI themes:** the full 35-theme set costs only about 6 KB gzipped more than 2 themes.
- **Pre-paint theme script:** it's correct. `UG_Theme` holds the resolved theme name, so there's no flash.

## Plan

### Phase 0: quick wins, no architecture change

1. **Logo:** resize to about 84px high (webp 13 KB, or png 28 KB). Add `width="168" height="28" fetchpriority="high"` on the header logo and `loading="lazy"` on the footer one. Delete `logo1.png`.
2. **nginx:** add compression and cache headers. Keep this above the existing `config|build-info` block.
   ```nginx
   gzip on;
   gzip_comp_level 6;
   gzip_min_length 1024;
   gzip_vary on;
   gzip_types text/css application/javascript application/json image/svg+xml;

   # Revalidate via ETag until assets are content-hashed (Phase 1)
   location ~* \.(js|css)$ { add_header Cache-Control "no-cache"; }
   location ~* \.(png|ico|svg|webp)$ { add_header Cache-Control "public, max-age=86400"; }
   ```
3. **Data layer:**
   - Remove the duplicate `fetchIntervals` call in `load()`.
   - Run `fetchIntervals` and `fetchGroupsTree` in parallel.
   - Fix the `writeCachedSnapshot` signature.
   - Move cache hydration ahead of `await loadRuntimeConfigFromApi()`.
   - Remove the 4 `console.debug` dumps of `latencyRows`.
4. **HTML:** add `<html lang="en">`, drop the `{{bg_color}}` class, and give `#dash-stats` and `#app` a `min-height` placeholder.

### Phase 1: add an esbuild step to the Dockerfile

- Bundle, minify, and content-hash the JS and CSS, with `--splitting`.
- Convert the three heavy static imports (`reportEntry.js`, `quickEdit.js`, the `LatencyChartModal` use) to `import()`.
- Use a ~20-line post-build script to rewrite the script and stylesheet URLs in `dist/index.html` from the esbuild metafile.
- With hashed names you can serve `Cache-Control: public, max-age=31536000, immutable`.
- Keep `Dockerfile.dev` unminified, and add `--sourcemap`. The other pages (admin, reports, system, entities) become extra entry points sharing chunks.
- I verified this builds from your real entry point, top-level `await` included:
  ```
  esbuild src/js/main.js --bundle --minify --splitting --format=esm --target=es2022 \
    --entry-names='assets/[name]-[hash]' --chunk-names='assets/[name]-[hash]' --outdir=dist
  ```

### Phase 2: shorten the boot chain

- Start `manifest.json` and the user's locale in parallel from an inline `<head>` script, like you already do for `config.json`. `FetchBackend.read` then reuses the in-flight promise. This removes the manifest-then-locale serial gap.
- Replace the full-screen `backdrop-blur` loading overlay on first load with the skeleton from step 4.
- Refresh ticks: re-fetch `history + latency` each tick, and `groups + intervals` only every N ticks or after an edit event. That takes you from 5 requests to 2–3.
- If you want an earlier first paint on fresh tabs, move the snapshot to `localStorage`. Be careful with a monitoring page: a stale "all green" is worse than a slow load, so add a visible "stale · updating" badge.

### Phase 3: runtime rendering

- Drop `backdrop-blur-xl` and `shadow-2xl` from `.entity-surface`, or limit them to hover or featured cards. Add `content-visibility: auto` with `contain-intrinsic-size` for off-screen cards.
- Each refresh runs `JSON.stringify` on the whole payload for the fingerprint, and again for the snapshot write. Compute it once and write the snapshot in `requestIdleCallback`.

## Expected effect (measured bytes and requests)

| | Today | After Phase 0 | After Phase 1 |
|---|---|---|---|
| Critical-path transfer | ~1.46 MB | ~325 KB | ~175 KB |
| JS | 857 KB raw, 73 requests, depth 14 | 248 KB gz, same requests | 98 KB gz (82 KB br), 1 request |
| Repeat visit | 304 revalidation per file | same | 0 requests for hashed assets |

Phase 1's lazy chunks should save another ~20–25 KB gzipped on top of that (my estimate).

The gains from Phases 0–1 grow with network latency. On a LAN you'll mostly feel the logo and compression. Through a tunnel or reverse proxy the 14-level module waterfall is the bigger cost.

## Verifying

Run Chrome DevTools or Lighthouse with "Fast 4G + 4× CPU" and record LCP, TBT, INP, transferred bytes and request count before each phase. Phase 3 (blur and paint) should be judged with the Performance panel's paint and layer view, not by guess.

I can implement Phase 0 as patches now (the logo, nginx, `dataService`/`app.js` fixes, and `index.html`), and then the esbuild step as Phase 1.