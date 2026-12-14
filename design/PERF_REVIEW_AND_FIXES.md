# Performance review, virtual list re-fix, Phase 2, other fixes

## 1. Review of Phases 0 / 1 / 3 (as delivered)
| Phase | Verdict | Findings |
|---|---|---|
| 0 | Sound | `gzip_proxied` missing: behind any proxy that adds `Via`, nginx served the JS uncompressed (144 KB instead of ~46 KB, verified on nginx 1.24). **Fixed.** |
| 1 | Sound | Builds from the real source and serves immutable + gzip. Dockerfiles installed `daisyui@latest` (unpinned, not in package.json). **Pinned to `@5`.** |
| 3 (part 1) | Sound | Blur/shadow opt-in. Fixed-row-height virtual list was wrong for variable-height rows. **Rewritten (section 2).** |
| 2 | Missing | **Implemented (section 3).** |

## 2. Virtual list (variable row heights)
Cause: one averaged row height for the whole list; window placed at `start * avg`; every refresh tick re-created the list with the default
56 px; scroll events on a collapsed group remounted the window at the end of the list.

Fix: `utils/virtualHeights.js` (measured heights, prefix-sum offsets, per-list height store that survives re-renders and is dropped when the width
changes) + `utils/virtualAggregateList.js` (measure-and-recheck passes, ResizeObserver on border boxes, scroll compensation for rows above the
viewport, no work while collapsed, no rows mounted for far off-screen lists, `overflow-anchor: none`).

Real Chromium, 150 targets, rows 55 px / 75 px (`web/tests/browser/virtual_list_layout.py`):

| | Original | Fixed |
|---|---|---|
| Worst jump scrolling down | 199 px | 0 |
| Worst jump scrolling up from the bottom | 488 px | 0 |
| Window overflowing the list | 55 px | 0 |
| Refresh tick: row drift / page height | 77 px / 9223 -> 8788 | 0 / unchanged |
| Row above viewport changes height | rows move | 0 (scroll compensated) |
Both flat and grouped mode pass.

### 2b. Phone widths (<640 px) are windowed too
The list used to render every row on phones because its spacer underestimated card heights. With measured heights that guard is gone.
Three things made it exact: (1) the first measured rows re-base the estimate for unmeasured rows (a card is ~158 px, not 56); (2) each list
remembers its top-of-screen row (by `data-key`) and puts it back after a refresh re-renders the page; (3) new rows are painted *before* they
are measured (a card is 154 px empty, 158 px with its status bar, which showed up as a 4 px jump).
Chromium, 150 targets: 390 / 600 / 639 / 700 px x flat / grouped, plus desktop: 0 px jump scrolling down and up, 0 px drift on a refresh,
no gap or overflow; resizing 1280 -> 390 -> 1280 -> 500 px keeps the window inside the list and the footer below it.
Note: jumping straight to the end of a long, never-scrolled list lands short (the total is still an estimate); scrolling on corrects it.

## 3. Phase 2: shorter boot chain
* `index.html` starts `config/public`, intervals, groups tree, `manifest.json`, the user's locale and the English fallback as soon as `config.json` arrives
  (`js/api/earlyRequests.js`; one-shot, 30 s lifetime, any problem falls back to the normal request). Hooks in `api/client.js` (GET + real fetch only) and `i18n.js`.
* Timer refreshes reuse the groups tree + intervals for up to 5 minutes (`reuseStructure`): 3 requests per tick instead of 5. Manual reload, tab return and edits refetch.
* First load shows a page skeleton (inside `#app`, replaced by the first render) instead of the blurred full-screen overlay; layout shift on a slow API 0.152 -> 0.073.
* Not done: moving the cached-snapshot paint before the runtime-config await (the early request makes that await near-instant, not measured separately).

## 4. Other fixes
* **Backend never compressed API responses.** `app/core/compression.py` gzips only `/api/v1/stats/*`, `/api/v1/entities/tree`, `/api/v1/config/*`
  (backup downloads set Content-Length and honour Range, so a blanket GZipMiddleware would break them). Tests: `backend/tests/test_compression.py`.
* nginx `gzip_proxied any`; Dockerfile daisyUI pin.
* **Forced layout per sparkline host.** `bindLazySparklines` read each host's position and painted it in the same loop, forcing a layout per
  host (29 forced layouts for 30 hosts; `getBoundingClientRect` was 792 ms of one grouped-aggregate refresh in a profile). Positions are now read
  first, then painted (test: `lazySparkline.layoutReads.test.mjs`, fails on the old code).
* `appEl.scrollTop = scrollTop` ran after every render and forced a synchronous layout even for 0; it is now only restored when non-zero.

### 4c. Follow-ups (idea 1: hidden status bars, idea 3: DOM morph, idea 4: i18n)
* **Hidden status bars are not drawn.** Every aggregate row has a desktop bar and a phone bar under one id; one is always `display:none`.
  `refreshStatusBars` now skips containers with no width; the debounced resize refresh and group expansion paint them when they appear.
  DOM nodes: aggregate grouped 33,189 -> 22,509, aggregate flat 6,026 -> 4,226 (-30%). Checked: bars are painted after 1280 -> 390 -> 1280 resizes,
  collapse/expand, and scrolling on desktop and phone widths (`statusBar.hiddenVariant.test.mjs`).
* **DOM morph on data-only refreshes** (`utils/domMorph.js`). `applyFilterAndRender({morph})` keeps nodes that did not change (hover, focus and
  open `<details>` survive a refresh), `.status-container` / `.ug-virtual-list` are left to their own code, a status bar is only redrawn when its
  blocks or width changed, and the virtual list adopts its existing rows. First loads, loading-overlay loads and `forceRender` still replace
  everything. Fuzz-tested to equal `innerHTML` (`domMorph.test.mjs`); in Chromium a refreshed page equals a fresh render row-for-row in all 6
  view x grouping combinations. After the `:has()` change the morph finally pays off. Hover markers are re-applied after a morph (`resync`).
* **i18n observer: no change.** A per-subtree ignore check instead of one per text node gave no measurable gain (~45-50 ms/tick either way), so it was reverted.
Per refresh tick (average of 4, Chromium, no CPU throttle), original -> now:
| View | Scripting | Layout | Parse | Style recalc |
|---|---|---|---|---|
| Aggregate grouped | 1129 -> 190 ms | 93 -> 20 | 160 -> 46 | 1226 -> 336 |
| Aggregate flat | 620 -> 102 ms | 34 -> 6 | 79 -> 10 | 375 -> 59 |
| Relaxed grouped | 296 -> 332 ms | 71 -> 12 | 78 -> 30 | 715 -> 370 |

### 4b. Refresh-tick style cost: `:has()` (new)
A Chromium trace of one refresh showed the cost is style recalculation (~20k elements per pass), invalidated by `:has()` selectors:
DaisyUI's `.tooltip:is([data-tip], :has(.tooltip-content:not(:empty)))` (one per status-bar block) and the dashboard's own
`HOST:has(.name-actions:hover)`-style rules (47 selectors). Removing all `:has()` rules in a scratch build cut style time ~65%.
* `utils/hoverState.js` marks the row (`.ug-h-T` / `.ug-f-T`) from document-level listeners; `input.css` uses the markers instead of `:has()`
  (marker written twice to keep the old specificity). Hover/focus state is re-applied after each re-render.
* `scripts/post-css.mjs` (run by `npm run build:css`) rewrites DaisyUI's tooltip `:has()` branch to `.has-tooltip-content`; the two rich tooltips in
  `DashboardStats.js` carry that class. The dev `watch:css` build is unchanged (works, just slower).
* Verified in Chromium: computed styles after hover / leave / focus / blur are identical to the old build for name-actions, status bars, type
  badges and card actions (0 differences, transitions settled).
* Style recalculation per refresh tick (average of 4 ticks, before -> after): aggregate grouped 555 -> 220 ms, relaxed grouped 460 -> 231 ms,
  aggregate flat 134 -> 59 ms. (Together with the sparkline / scrollTop fixes the original was ~957 / 452 / ~450 ms.)

## 5. Measurements (stub API, 80 ms latency, 1.6 Mbps, single runs; indicative)
| Time to first row | |
|---|---|
| Original, 1x CPU | 9.7 s |
| Phase 2 only, 1x CPU | 8.8 s (API calls start ~0.6 s earlier) |
| Phase 2 + compressed API, 1x CPU | 2.6 s |
| Original, 4x CPU | 14.8 s |
| Phase 2 + compressed API, 4x CPU | 8.0 s |
The stub data is very repetitive (586 KB -> 11 KB gzipped); real data compresses less.

## 6. Tests
`npm test`: 223 tests, 222 pass, 1 skipped (was 197). New: `virtualHeights`, `virtualList.layout` (fails 4/4 on the old list), `perf.phase2`, `lazySparkline.layoutReads`.
Backend: `pytest tests/test_compression.py` (5). `npm run lint` passes. Browser scripts: `web/tests/browser/README.md`.

## 7. Known gaps
Relaxed/compact card views still spend most of a refresh in the browser (style recalculation after the status bars are rewritten); scripting there is unchanged. Firefox/Safari untested. 
Full backend suite and the real FastAPI app were not run here.
