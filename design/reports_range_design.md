# Reports: Range, Granularity and Summary Enhancements

**Status:** Implemented. Supersedes the earlier per-target summary proposal (`reports_target_summary_design.md`, rev. 1–6), which is withdrawn.
**Scope:** `reports.html` and the dashboard's report dialog (both use `reportsView.js`).

## 1. Problem

The view's "Range" control was really the granularity: Minute, Hour, Day, Month and Year each implied a fixed window (12 h, 7 d, 90 d, 1 y, 3 y). So:

- "the last 24 hours" could not be asked for;
- every number on the page described a window the user had not chosen, and only the Availability tab named it;
- a separate "summary panel" with fixed 24 h / 7 d / 30 d / 365 d uptime was proposed to work around that, which duplicated the view's own summary strip over different, unlabelled windows.

Decision: do not add a second summary. Fix the range filter, label the window, and extend the existing strip.

## 2. What changed

| Area | Change |
|---|---|
| Range | Presets **1 h, 6 h, 24 h, 7 d, 30 d, 90 d, 1 y** and **Custom** (start / end). Default **24 h**. |
| Granularity | A separate control: **Auto** (default) or an explicit Minute / Hour / Day / Month / Year. Only sizes that make sense for the range are offered. |
| Context line | Directly under the toolbar on every tab: metric, bucket size, and the window ("Last 24-hour range · Dec 5, 10:00 – Dec 6, 10:00"). |
| Section order | header, toolbar, context, summary, chart, and for Availability the **episodes list last**. |
| Availability summary | Adds **Mean outage** and **Last outage** ("2h 40m ago", or "ongoing"). |
| Episodes | Each row expands inline (message, samples, min / average / peak latency) with a link to Notification History filtered to the target. |
| Default metric | Latency; Changes for CHANGE_DETECTION targets; Availability once if there is no latency data. An explicit `metric` in the URL wins. |
| Chart filters | The legend toggles (avg / min / peak, abnormal / maintenance / paused) are **remembered** per chart as a short bitmask, across targets, tabs and visits (section 8). |
| Dashboard dialog | Same view, so it gets the same range and granularity controls and the same remembered latency toggles. |
| URL | `range`, `start`, `end` added; `metric` and `granularity` are now also applied on load and updated when the user changes them. |

Removed: the summary panel (status, KPI row, last-outage hint, live auto-refresh and its stored preference) and the Notifications / Configuration cards. Status and controls stay on the Dashboard; Notification History and Administration → Targets already own what the cards showed.

## 3. Range and granularity model (`reportsRange.js`)

Pure module, no DOM.

- **Window:** a preset ends *now* and starts that far back. A custom range keeps its start and end, with the end clamped to now.
- **Allowed granularities** for a window: the stat table behind the size still holds the data, and the window has between 2 and 2000 buckets.
  - Minute uses `stat_minutely`, Hour `stat_hourly`, Day / Month / Year `stat_daily`.
  - Retention comes from `/stats/retention` (defaults in `stat_cleanup.py`: 14 d, 90 d, 3 y). Until it arrives, the backend's own minimums are assumed (2 d, 60 d, 365 d), so a default window never asks for data that may be gone.
- **Auto** picks the finest allowed size with at most 800 buckets, else the coarsest allowed.

| Range | Auto granularity (default retention) |
|---|---|
| 1 h, 6 h | Minute |
| 24 h, 7 d, 30 d | Hour |
| 90 d, 1 y | Day |

A manual granularity is honoured while it stays allowed; if a later range change makes it invalid it silently returns to Auto. The menu always labels the automatic choice ("Auto · Hour").

**Custom range** is two `datetime-local` inputs (browser local time), seeded with the window already on screen when Custom is chosen, applied on change. A range that is empty, inverted, in the future, shorter than a minute, or older than the retained history is rejected with a message and the view stays on the default window.

## 4. URL

```text
/reports.html?entity_ids=7[&tree_mode=…][&metric=availability|latency|changes]
              [&range=1h|6h|24h|7d|30d|90d|1y|custom[&start=<ISO>&end=<ISO>]]
              [&granularity=minute|hour|day|month|year]
```

- The default range (24 h) and Auto granularity are omitted.
- Metric, range and granularity are written with `replaceState` whenever the user changes them (selection changes already did).
- Malformed values count as absent. `granularity` alone keeps the default range.
- A pre-existing defect is fixed with this work: the page shell parsed `metric` and `granularity` but never handed them to the view, so both were ignored on load.

## 5. Behaviour per metric

- **Availability / Latency:** the window and bucket size above; the strip and chart always describe the window named in the context line.
- **Changes:** its zoom stack (click a cluster to narrow, Back / Reset) starts from the chosen window; changing range, granularity or custom dates drops any zoom, since it was a subset of the old window.
- **Refresh:** `view.refresh()` slides the window forward to the current time and clears the Changes cache.

## 6. Known limits

- The context line formats dates in `Asia/Shanghai` (existing behaviour), while the custom inputs use the browser's local time. They agree only for users in that zone.
- 24 h defaults to hourly buckets (24 points). Minute buckets are available through the granularity menu (1,440 points) but are dense on a standard-width chart.
- No latency percentiles: the API returns only per-bucket average, min, max and last, so a p95 would be invented.
- Zoom-to-episode and other new chart interactions are not part of this work; they wait for a charting-library decision.

## 7. Tests

`reportsRange` (presets, auto rule, retention, validation, URL round trip), `reportsSummaryMath` (shared math, `lastEpisode`), `reportsDefaults`, `reportsLinks` (verified against the real admin URL resolver), `reportsViewPhase3` (metric fallback, expandable episodes), and `reportsPageShell` (the page wired end to end in jsdom: defaults, presets, granularity, custom range, URL mirroring, Changes, section order, the dialog's view, and legend toggles surviving tabs and page loads), `reportsLegendMask`, `reportsLegendPersistence` and `reportsChartsLegend` (builders honour stored masks, toggling stores them, the two charts stay independent, bad or throwing storage falls back to defaults).

## 8. Remembered chart filters

Clicking a legend entry used to affect only the chart on screen: any redraw (a new target, a tab switch, a range change, a reload) brought every series and band back. The toggles are now stored, one **bitmask string per chart**, in `localStorage` through the persistence layer (`reportsLegendMask.js` defines the format).

| Chart | Storage key | Characters, in order | Example |
|---|---|---|---|
| Latency | `UG_Reports_LegendLatency` | avg, min, peak, abnormal, maintenance, paused | `111101` = maintenance hidden |
| Availability | `UG_Reports_LegendAvailability` | abnormal, maintenance, paused | `101` = maintenance hidden |

- `1` = shown, `0` = hidden. Nothing stored means all shown.
- The order is part of the format: a future legend item must be **appended** to a layout. A shorter stored mask leaves newer items at their default, and extra or garbled characters are ignored, so an old or hand-edited value can never break a chart. The persistence layer accepts only strings of 1–16 `0`/`1` characters.
- The two charts are independent: hiding Abnormal on the latency chart does not hide it on the availability chart.
- Read once per render (a long range can draw hundreds of status bands), written on every click.
- The dashboard's latency dialog uses the same latency mask, and now also keeps a hidden band hidden when it redraws (before, a redraw re-showed bands whose legend entry still looked off).
- The Changes chart has no legend and is unaffected.
