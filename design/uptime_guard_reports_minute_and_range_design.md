# Uptime Guard Reports: Minute Granularity and Rolling/Calendar Range Design

**Status:** Ready for implementation  
**Scope:** Reports page, report APIs, aggregation services, chart rendering, and tests.  
**Branch baseline:** `fix/force_check_dnd_maint`  
**Codebase review date:** 2026-11-27

## 1. Executive summary

Add minute-level reporting and support rolling, calendar-aligned, and custom time ranges. Treat **range mode** and **data granularity** as independent dimensions.

- **Range mode** answers: which interval is being reported?
- **Granularity** answers: how are records grouped into buckets?

Examples:

- Rolling last 24 hours + minute buckets
- Rolling last 7 days + hourly buckets
- Current calendar month-to-date + daily buckets
- Previous calendar month + daily buckets
- Custom interval + selected granularity

Keep the existing rolling-window workflow as the default. Add calendar presets for formal reporting and comparisons. Do not make "Month" or "Year" ambiguously represent both a range and a bucket size.

### Codebase-aligned priorities

From review of the current branch:

1. **Phase 1 (time semantics) is mandatory before any new UI.** Current report queries use inclusive ends (`bucket_start <= end_time`). The design standardizes on half-open `[start, end)`. This is a semantic change that must be completed and tested first.
2. **Month/year grouping is currently timezone-naïve** (`dt.year` / `dt.month` on stored `bucket_start`). Calendar correctness requires converting to the reporting timezone before extracting period keys.
3. **`StatMinutely` already exists** (model, table, retention, live-dashboard latency path). Reports only need to expose it; no schema work is required.
4. **Retention defaults already match** the design (minute 14 d, hourly 90 d, daily ~3 y) and are exposed via `/stats/retention`.

## 2. Background and goals

The system stores `StatMinutely`, `StatHourly`, and `StatDaily` records under schema `uptime_monitor`. Minute records are ingested only when the effective check interval is below the configured minutely threshold. The Reports UI currently exposes hour/day/month/year; month/year are derived from daily data via `merge_group`.

Current default ranges are rolling windows sized roughly to retention (`defaultRangeForGranularity` in `reportsData.js`). Month/year rollups group the daily rows returned for the requested range. A partial date range can therefore produce a bucket labelled as a complete month/year even though it contains only partial-period data. Charts may also derive their X-axis domain from returned data rather than the requested report interval.

### Goals

1. Expose actual `StatMinutely` records as a minute granularity.
2. Support rolling, calendar, and custom ranges.
3. Separate range selection from data granularity.
4. Resolve one canonical range and use it for all report endpoints and charts.
5. Align calendar boundaries and labels to the configured reporting timezone.
6. Keep missing data as gaps; never fabricate zero-valued measurements.
7. Preserve existing rolling behavior and avoid a breaking *parameter* change (semantic interval change is intentional and documented).

### Non-goals

- Backfilling minute data.
- Changing the ingestion threshold or creating minute records for longer intervals.
- Changing dashboard operational windows.
- Adding shift/plant calendars or business-day definitions.
- Changing retention defaults as part of this feature.
- Reworking status-segment or change-event storage.

## 3. Domain model

### 3.1 Range mode

| Mode     | Meaning                                   | Example                        |
|----------|-------------------------------------------|--------------------------------|
| Rolling  | Duration ending at evaluation time        | Last 24 hours                  |
| Calendar | Calendar-aligned period or period-to-date | This month                     |
| Custom   | Explicit start and end                    | Nov 10 09:00 – Nov 17 18:00    |

### 3.2 Granularity

| Granularity | Bucket             | Typical use                          | Source (current code)      |
|-------------|--------------------|--------------------------------------|----------------------------|
| Minute      | One minute         | Short incidents, rapid latency       | `StatMinutely` (new for Reports) |
| Hour        | One hour           | Intraday trends                      | `StatHourly`               |
| Day         | One calendar day   | Daily availability                   | `StatDaily`                |
| Month       | One calendar month | Monthly reporting                    | Roll-up of `StatDaily` via `merge_group` |
| Year        | One calendar year  | Annual reporting                     | Roll-up of `StatDaily` via `merge_group` |

A range does not imply a granularity. A rolling range can use minute/hour/day buckets; a calendar range can use day/month buckets.

### 3.3 Reporting timezone

Use the application's configured reporting timezone for all calendar boundaries, grouping, and labels. The current deployment is expected to use `Asia/Shanghai` (confirm the authoritative setting before implementation).

Convention:

- Persist and compare timezone-aware instants using the application's established timestamp contract (UTC at storage/API boundaries preferred).
- Convert instants to the configured reporting timezone when calculating calendar boundaries and labels.
- Convert resolved boundaries back to the canonical API timestamp representation.
- Expose the reporting timezone in report metadata so the frontend does not independently use the browser timezone.

Do not mix browser-local calendar calculations with server-side aggregation.

**Prerequisite (from code review):** Verify whether stored `StatDaily.bucket_start` values represent UTC instants or local-midnight buckets *before* changing month/year grouping logic. Current `_period_start` / `_PERIOD_KEY` in `stats_report_service.py` operate on raw datetime attributes and will drift if the storage timezone differs from the reporting timezone.

## 4. User experience

### 4.1 Controls

Provide two separate controls:

1. **Range:** rolling preset, calendar preset, or custom interval.
2. **Granularity:** minute, hour, day, month, or year.

Suggested range presets:

- Rolling: Last 1 hour, Last 24 hours, Last 7 days, Last 30 days.
- Calendar: Today, Yesterday, This week, Previous week, This month, Previous month, This year, Previous year.
- Custom: explicit start and end date/time.

Labels must make the semantics obvious. "Last 30 days" is rolling; "This month" is calendar-based.

### 4.2 Defaults

- Preserve the existing rolling default (currently a 7-day rolling window for the common case; `defaultRangeForGranularity` today maps hour→7d, day→90d, month→1y, year→3y).
- Keep the existing default granularity (`day`) unless a product decision explicitly changes it.
- Promote Last 24 hours + Minute as a useful short-incident view.
- For a calendar month, daily granularity is a sensible default.
- For a calendar year, monthly granularity is a sensible default.

Changing range should not silently change granularity except where a combination is unsupported or impractical. If the UI adjusts granularity automatically, make that adjustment visible.

### 4.3 Calendar preset definitions

All boundaries are in the reporting timezone.

| Preset         | Start                              | End                          |
|----------------|------------------------------------|------------------------------|
| Today          | Local midnight today               | Evaluation time              |
| Yesterday      | Local midnight yesterday           | Local midnight today         |
| This week      | Configured week start              | Evaluation time              |
| Previous week  | Start of previous week             | Start of this week           |
| This month     | First day of current month         | Evaluation time              |
| Previous month | First day of previous month        | First day of current month   |
| This year      | January 1 of current year          | Evaluation time              |
| Previous year  | January 1 of previous year         | January 1 of current year    |

Current periods are period-to-date, not extending into the future. Label them explicitly (e.g. "This month (to date)"). Week start is Monday (ISO) for v1; make it configurable only if a clear requirement appears later.

### 4.4 Custom range and URL state

Validate start < end and enforce the maximum range for the selected granularity. The UI should warn when minute data is unavailable for older periods.

Preserve shareable report state in query parameters. Suggested additions:

- `range_mode=rolling|calendar|custom`
- `range_preset=last_24h|last_7d|this_month|previous_month|...`
- `start` and `end` for custom ranges
- `granularity=minute|hour|day|month|year`

Retain existing parameters such as `entity_ids`, `tree_mode`, and `metric`. If explicit start/end are supplied without a range mode, interpret them as custom for backward compatibility. Refreshing a current-period preset should recalculate its end at the new evaluation time.

## 5. Minute granularity and data availability

### 5.1 Backend source

Add `MINUTE` to `ReportGranularity` and map it directly to `StatMinutely`.

| Report granularity | Source |
|--------------------|--------|
| Minute             | `StatMinutely` |
| Hour               | `StatHourly` |
| Day                | `StatDaily` |
| Month              | Daily rows rolled up by calendar month via existing `merge_group` |
| Year               | Daily rows rolled up by calendar year via existing `merge_group` |

Do not derive minute values from hourly/daily aggregates. Ensure all supported metric paths use the same granularity dispatch. The live dashboard already routes minute data through `latency_query_service`; Reports should follow the same table, not invent a second path.

### 5.2 Sparse data

Minute data is not guaranteed for every minute. Causes include:

- The entity did not yet exist or was enabled later.
- Its check interval was at or above the minutely threshold.
- Maintenance, pause, or other states prevented normal sample production.
- A check failed to produce a sample.
- Retention cleanup removed older records.

Return only actual stored minute records. Preserve gaps. Do not synthesize zero availability, zero latency, or successful samples.

The chart should retain the requested time domain and display gaps where no minute aggregate exists. Provide a useful empty/partial-data state when the requested range is outside minute-data coverage.

### 5.3 Retention and limits

Minute retention is currently configured via `STAT_CLEANUP_MINUTELY_MAX_AGE_DAYS` (default 14). Keep that policy unchanged.

Recommended behaviour for a range crossing the retention boundary: return the retained portion with coverage metadata and a clear UI warning. Do not silently imply that minute data exists for the full requested range. This matches the existing pattern for status-segment coverage hints (`segmentCoverageHint` in `reportsView.js`).

Suggested initial maximum ranges (subject to load testing):

| Granularity | Suggested maximum |
|-------------|-------------------|
| Minute      | 14 days           |
| Hour        | 90 days           |
| Day         | 3 years           |
| Month       | 10 years          |
| Year        | 30 years          |

Enforce limits on the backend, not only in the UI. If a request is too large, return a structured validation error and suggest a coarser granularity.

Distinguish:

- **Retention-limited:** older data has expired.
- **Sparse/missing samples:** no source record exists for a bucket.
- **Clipped bucket:** the requested range covers only part of a bucket.

These conditions must not be conflated.

## 6. Time interval semantics

### 6.1 Half-open intervals (breaking semantic change)

**Current code** (`stats_report_service._fetch_direct` and related):

```python
table.bucket_start >= start_time,
table.bucket_start <= end_time,   # inclusive end
```

**Target:** standardize all report queries on `[start, end)`:

```sql
bucket_start >= :start_time
AND bucket_start < :end_time
```

The start is included and the end is excluded. This prevents adjacent ranges from double-counting a boundary bucket.

Apply the same convention to status segments and change events. For interval records, use overlap semantics appropriate to the record shape while retaining the same exclusive report end. Status-segment clipping already uses `max(start, window_start)` / `min(end, window_end)`; ensure the exclusive end is applied consistently.

**Migration note:** Existing consumers of the four report endpoints will see one fewer boundary bucket at the right edge. Ship the interval change together with the new range UI so the redesign absorbs the visible difference. Prefer a short dual-read or feature flag only if external scripts are known to depend on the inclusive behaviour.

### 6.2 Bucket boundaries

| Granularity | Bucket start |
|-------------|--------------|
| Minute      | Start of minute |
| Hour        | Start of hour |
| Day         | Local midnight (reporting timezone) |
| Month       | First day of month at local midnight |
| Year        | January 1 at local midnight |

Rolling windows do not change bucket alignment. A rolling 24-hour report with hourly granularity can have partial first/last buckets.

### 6.3 Partial buckets and rollups

Do not label a clipped month/year bucket as an unqualified complete period.

Recommended response behaviour:

- Keep the bucket label aligned to its calendar period.
- Include actual coverage start/end and an `is_partial` indicator.
- For current calendar periods, identify the report as period-to-date.
- For complete previous periods, include the full period.
- For custom ranges, mark month/year buckets partial when the selected interval clips them.

For month/year rollups, filter source daily rows by the normalized range and group them in the reporting timezone. Missing daily rows remain missing; no synthetic values are added. Continue to reuse `merge_group` so status-priority and weighted-latency math stay consistent with the rest of the system.

## 7. Backend architecture

### 7.1 Shared range resolver

Create one range-resolution layer that accepts:

- range mode,
- preset or custom start/end,
- evaluation timestamp,
- reporting timezone.

It returns a normalized range object, conceptually:

```python
@dataclass(frozen=True)
class ReportRange:
    mode: Literal["rolling", "calendar", "custom"]
    preset: str | None
    start: datetime          # inclusive, timezone-aware
    end: datetime            # exclusive, timezone-aware
    timezone: str
    is_complete_period: bool
    is_partial: bool
    partial_reasons: tuple[str, ...]
```

Resolve the range once and reuse it for every report request associated with the same page state. All of `/availability/batch`, `/latency/history/batch`, `/status-segments/batch`, and `/changes/batch` must receive identical boundaries.

### 7.2 Granularity dispatch

Extend the existing report enum and direct-table mapping:

```python
class ReportGranularity(str, Enum):
    MINUTE = "minute"
    HOUR = "hour"
    DAY = "day"
    MONTH = "month"
    YEAR = "year"

_DIRECT_TABLES = {
    ReportGranularity.MINUTE: StatMinutely,
    ReportGranularity.HOUR: StatHourly,
    ReportGranularity.DAY: StatDaily,
}
```

Keep month/year rollups based on daily data via `merge_group` unless performance measurements justify dedicated aggregate tables.

### 7.3 Query service

- Use `>= start` and `< end` for bucket-start filtering.
- Group month/year rows by reporting-timezone calendar periods (convert before extracting year/month).
- Avoid deriving month/year from UTC if that differs from the configured reporting timezone.
- Verify whether stored daily bucket starts represent UTC instants or local-midnight buckets before changing grouping logic.
- Apply identical resolved boundaries to availability, latency, status overlays, and change events.

Do not assume every overlay has minute resolution. Status segments and change events are event-time based (not bucketed); they already use their own clipping logic. Document the native resolution/source of each overlay.

### 7.4 Response metadata

Add backward-compatible metadata to report responses, preferably in a shared envelope:

```json
{
  "meta": {
    "granularity": "minute",
    "range_mode": "rolling",
    "range_preset": "last_24h",
    "requested_start": "...",
    "requested_end": "...",
    "effective_start": "...",
    "effective_end": "...",
    "timezone": "Asia/Shanghai",
    "is_partial": true,
    "partial_reasons": ["retention"],
    "coverage": {
      "earliest_retained": "...",
      "latest_retained": "..."
    }
  },
  "data": []
}
```

Adapt this to existing response shapes rather than replacing them. Metadata should describe requested and effective coverage, timezone, granularity, and partial reasons where determinable. Do not claim missing samples merely because an edge bucket is absent unless coverage information supports that conclusion.

## 8. Frontend and charts

### 8.1 Canonical report state

Maintain one report selection state containing:

- range mode and preset/custom boundaries,
- resolved start/end,
- granularity,
- reporting timezone,
- selected entities and metric.

Pass the same resolved range to all API requests and chart builders. Do not let each chart derive its own domain from returned points.

### 8.2 Explicit chart domain

Availability, latency, changes, and future metric charts must use the selected report domain, including when:

- first or last buckets have no data,
- there are gaps in the middle,
- no samples are returned.

All charts on the page should show the same time span. `reportsCharts.js` is large; budget explicitly for domain enforcement in Phase 4.

### 8.3 Calendar-aligned ticks

Tick positions should align to time boundaries rather than only array indexes or evenly spaced arbitrary timestamps.

| Granularity | Tick alignment |
|-------------|----------------|
| Minute      | Minute or 5/10/15-minute intervals depending on domain width |
| Hour        | Hour boundaries |
| Day         | Local day boundaries |
| Month       | First day of each month |
| Year        | January 1 |

Reduce label density when needed, but keep tick positions calendar-aligned.

### 8.4 Labels

- Minute: `HH:mm`; include date when crossing dates or when ambiguous.
- Hour: `MM-DD HH:00` or equivalent date-aware compact label.
- Day: `MM-DD`; include year across multiple years.
- Month: `YYYY-MM`.
- Year: `YYYY`.

For partial buckets, show actual covered time in a tooltip or secondary indicator.

### 8.5 Empty and partial states

Differentiate:

1. No records in the selected range.
2. Partial retention coverage.
3. Sparse samples/gaps.
4. Partial calendar period or clipped custom bucket.
5. Unsupported range/granularity combination.

Never convert missing values to zero. Missing latency is not zero latency; missing availability is not downtime.

Map to existing UI patterns where possible:

| Condition            | Existing pattern to extend                          |
|----------------------|-----------------------------------------------------|
| No records           | Empty chart state                                   |
| Retention-limited    | `segmentCoverageHint`-style info-icon tooltip       |
| Sparse gaps          | Leave holes (already done for latency)              |
| Partial calendar     | New `is_partial` + coverage interval in tooltip     |
| Unsupported combo    | Structured error → i18n message                     |

### 8.6 Performance

A 14-day minute report can contain up to ~20,160 buckets per entity before overlays and multi-entity expansion. Measure performance with realistic entity counts.

- Enforce range limits server-side.
- Avoid N+1 queries.
- Use batched entity filters and the existing indexes (`entity_id, bucket_start` PK and standalone `bucket_start` indexes used by cleanup).
- Return only fields required by the UI.
- Consider server-side downsampling only if profiling demonstrates a need.
- If downsampling is added, preserve gaps/events and disclose the effective resolution in meta.

## 9. API compatibility and migration

Keep existing API query forms working:

- `granularity=hour|day|month|year`
- existing `start_time` and `end_time` parameters.

Add `minute` as a new enum value. If explicit start/end are supplied without range mode, interpret them as custom. If no range parameters are supplied, retain existing defaults. Prefer additive response metadata.

No database migration or historical backfill is required; `StatMinutely` already exists with the required fields. Verify indexes and query plans before implementation.

**Semantic note:** Moving from inclusive to exclusive end is an intentional contract change. Document it in the changelog and ship it with the range-UI redesign so the visible difference is absorbed by the new experience.

## 10. Validation and errors

Validate on both frontend and backend:

- recognized range mode/preset,
- valid configured timezone,
- start earlier than end,
- maximum range for granularity,
- supported combinations,
- retention coverage,
- entity IDs and existing metric constraints.

Use stable error codes, for example:

- `INVALID_REPORT_RANGE`
- `REPORT_RANGE_TOO_LARGE`
- `GRANULARITY_NOT_SUPPORTED`

When returning `REPORT_RANGE_TOO_LARGE`, include a suggested coarser granularity so the UI can offer a one-click fix.

The frontend should translate errors through the existing i18n system. Do not hard-code user-facing English strings.

## 11. Testing strategy

### Backend unit tests

**Granularity routing**

- Minute reads `StatMinutely`.
- Hour reads `StatHourly`.
- Day reads `StatDaily`.
- Month/year roll up daily rows correctly via `merge_group`.

**Range semantics**

- Start included; end excluded.
- Adjacent ranges do not double-count.
- Midnight, month, and year boundaries are correct in the reporting timezone.
- Rolling ranges use evaluation time minus duration.
- Current calendar periods end at evaluation time.
- Previous periods are complete.
- Custom ranges preserve explicit boundaries.
- Week start follows the configured convention (Monday).
- DST transitions are correct for timezones that observe DST.

**Aggregation and gaps**

- Complete month/year includes all expected daily rows.
- Partial periods are marked partial.
- Timezone conversion does not shift records into adjacent periods.
- Missing source buckets remain missing.

**Retention**

- In-retention minute range returns available rows.
- A range crossing retention returns partial coverage metadata.
- A range entirely outside retention returns the defined empty/expired result.

### API tests

- Existing query forms remain valid.
- New range/preset parameters resolve correctly.
- Invalid and oversized ranges return stable structured errors.
- All report endpoints use identical resolved boundaries.
- Metadata accurately describes requested/effective range and timezone.

### Frontend tests

- Range and granularity are independently selectable.
- URL state round-trips.
- Existing URLs still load.
- Changing range refreshes all report resources consistently.
- Chart domains match the requested range despite missing edge buckets.
- Ticks align to calendar boundaries.
- Minute labels remain readable across midnight.
- Empty, sparse, and retention-limited states differ.
- All supported locales include the new strings.

### Regression tests

- Existing hour/day/month/year aggregation remains correct.
- Existing rolling defaults remain rolling.
- Status and change overlays respect boundary/timezone semantics.
- No full-page reload is introduced.
- Multi-entity reports remain within performance limits.

## 12. Implementation phases

### Phase 1 — Normalize time semantics

1. Confirm timestamp storage/API convention and whether `StatDaily.bucket_start` is UTC or local midnight.
2. Confirm authoritative reporting-timezone setting.
3. Introduce shared `ReportRange` resolution.
4. Standardize half-open interval semantics across all report queries.
5. Add boundary and timezone tests (including non-UTC reporting zone).

**Exit criteria:** Existing reports have no boundary duplication or timezone drift. Adjacent ranges share no buckets. Month/year grouping is correct for the reporting timezone.

### Phase 2 — Add minute granularity

1. Add `MINUTE` to backend enum and `_DIRECT_TABLES`.
2. Map it to `StatMinutely`.
3. Add frontend option and i18n labels.
4. Add retention-aware coverage metadata and UI messaging (extend the existing segment-coverage pattern).
5. Enforce minute range limits server-side.
6. Add backend/API/frontend tests.

**Exit criteria:** Minute reports display only actual minute records and clearly explain missing/expired coverage.

### Phase 3 — Add rolling/calendar/custom ranges

1. Add range mode and preset model.
2. Add rolling and calendar presets.
3. Add custom range.
4. Encode state in URL (additive parameters).
5. Resolve range once and share it across all report requests.

**Exit criteria:** Range mode is independent of granularity. Existing rolling defaults still work.

### Phase 4 — Align charts

1. Pass explicit domain to all charts.
2. Implement calendar-aligned ticks.
3. Make labels timezone-aware.
4. Add partial-bucket and empty-range states.
5. Verify all metrics and overlays use the same domain.

**Exit criteria:** All charts show the same selected time span without implying nonexistent data.

### Phase 5 — Performance and operational validation

1. Profile minute reports for one and multiple entities.
2. Verify query plans and indexes.
3. Confirm retention cleanup behaviour.
4. Test production-like data volume.
5. Document operational limits.

**Exit criteria:** Minute reports remain responsive within enforced limits.

## 13. Decisions confirmed for this codebase

| # | Topic | Decision |
|---|-------|----------|
| 1 | Default granularity | Keep `"day"` for the default rolling window (matches current UI). |
| 2 | Week start | Monday (ISO), non-configurable for v1. |
| 3 | Current calendar periods | Period-to-date. |
| 4 | Minute retention handling | Partial retained result + warning (matches existing segment coverage UX). |
| 5 | Timezone | Single authoritative application setting; no per-user override in this feature. Confirm exact key/value before Phase 1. |
| 6 | Maximum ranges | Start with the suggested table; make configurable after profiling. |
| 7 | Overlay resolution | Status segments and change events are event-time based; document native resolution. They already clip to the request window. |
| 8 | Inclusive → exclusive migration | Ship with the range-UI redesign; document in changelog. Prefer feature flag only if external consumers are known. |

## 14. Acceptance criteria

- [ ] Minute granularity reads actual `StatMinutely` records only.
- [ ] Minute reports respect retention and expose partial coverage.
- [ ] Rolling, calendar, and custom ranges are independent of granularity.
- [ ] Existing rolling behavior is preserved unless a calendar preset is selected.
- [ ] Calendar boundaries use the configured reporting timezone.
- [ ] Report queries use consistent `[start, end)` semantics.
- [ ] Adjacent ranges do not double-count boundary buckets.
- [ ] Partial month/year results are not represented as complete periods.
- [ ] Every chart uses the same explicit selected time domain.
- [ ] X-axis ticks align to the selected granularity's calendar boundaries.
- [ ] Missing buckets remain gaps, never zero-valued measurements.
- [ ] Existing report URLs and API parameter names remain compatible.
- [ ] Backend, API, frontend, i18n, and regression tests cover the feature.
- [ ] Server-side limits and performance have been validated.
- [ ] Response metadata includes timezone, effective range, and partial reasons where applicable.

## 15. Final recommendation

Deliver this as two related but independent capabilities:

1. **Granularity expansion:** add Minute backed by `StatMinutely`, with retention-aware partial coverage and strict range limits.
2. **Range model expansion:** add rolling, calendar, and custom ranges, resolved once and shared by every report endpoint and chart.

Keep rolling windows as the default operational experience. Add calendar presets for complete-period reporting and comparisons. This separation supports incident investigation and formal reporting without ambiguous period labels or misleading charts.

### Highest-leverage first steps

1. Confirm storage representation of daily bucket starts and the authoritative reporting timezone.
2. Implement the shared `ReportRange` resolver and half-open interval semantics with a solid test suite (Phase 1 exit criteria).
3. Only then expose minute granularity and calendar presets.

Once Phase 1 is solid, the remaining work is largely mechanical extension of patterns already present in the codebase (`_DIRECT_TABLES`, `merge_group`, retention endpoint, gap-preserving series, coverage hints).

---

## Appendix A — Codebase map (baseline branch)

| Concern | Location |
|---------|----------|
| Report enum + availability/latency series | `backend/app/services/stats_report_service.py` |
| Report API endpoints | `backend/app/api/v1/stats.py` |
| Stat models (`StatMinutely`/`Hourly`/`Daily`) | `backend/app/db/models/stats.py` |
| Retention config | `backend/app/tasks/stat_cleanup.py` → `CLEANUP_CONFIG` |
| Live dashboard minute/hour path | `backend/app/services/latency_query_service.py` |
| Frontend data layer | `web/src/js/reports/reportsData.js` |
| Frontend view + coverage hints | `web/src/js/reports/reportsView.js` |
| Charts | `web/src/js/reports/reportsCharts.js` |
| Default rolling ranges | `defaultRangeForGranularity()` in `reportsData.js` |

## Appendix B — Review deltas from original proposal

| Topic | Original proposal | Codebase-backed adjustment |
|-------|-------------------|----------------------------|
| Interval semantics | Half-open (target) | Explicitly call out current inclusive end and migration impact |
| Month/year grouping | Timezone-aware | Flag current naïve `dt.year`/`dt.month` as prerequisite fix |
| Minute data | New capability | Clarify table already exists; only Reports exposure is new |
| Retention | Suggested 14 d | Confirmed matches `STAT_CLEANUP_MINUTELY_MAX_AGE_DAYS` default |
| Coverage UX | New | Extend existing `segmentCoverageHint` pattern |
| Default granularity | Open decision | Keep `"day"` to match current UI |
| Week start | Configurable recommended | Lock to Monday for v1 |
| Shared resolver | Conceptual | Concrete `ReportRange` dataclass shape tied to existing endpoints |
| Chart domain | Explicit | Note size of `reportsCharts.js` and Phase 4 budget |
| Error payload | Codes only | Suggest including recommended coarser granularity on range-too-large |
