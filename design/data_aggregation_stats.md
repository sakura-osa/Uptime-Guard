# Uptime Guard Status Aggregation and Storage Design

Version: v0.1 draft  
Scope: The complete pipeline for status-point storage, multi-resolution aggregation, and status-bar rendering  
Prior discussions: Sparse-point reconstruction vs. status-interval model / Uptime Kuma's three-level aggregation reference / reusing merge_group as the aggregation core in the storage layer / scenarios with large interval differences across targets

---

## 1. Background and problem statement

Current implementation: each target is checked periodically according to its own interval. The resulting status (1–5) is written to the database. The frontend reads the raw point sequence and compresses it in the presentation layer according to `max_blocks` (constrained by screen width) to render the status bar.

The issues identified, in discussion order:

1. **The sparse-point + interval-reconstruction approach is not viable:** recording only abnormal points and reconstructing normal intervals from a fixed interval becomes inaccurate when intervals can change. Fixing it would require an additional interval-version table, with poor complexity-to-benefit ratio.
2. **Writing every point (the current approach, similar to the early Uptime Kuma model) is not a bottleneck at the current scale**, but it does not guarantee performance for long-term trend queries. As the raw table grows without bound, queries spanning months or years will slow down.
3. **Tiered aggregation is needed** (following Uptime Kuma's `stat_minutely` / `stat_hourly` / `stat_daily` tables), but we need to determine whether the existing presentation-layer compression algorithm `merge_group` can be reused as the storage-layer aggregation core.
4. **Intervals differ substantially between targets (20s to 6h).** Fixed-granularity bucket aggregation can produce systematic errors when interpreting empty buckets: for a high-frequency target, an empty bucket indicates a failure; for a low-frequency target, it is entirely normal.

This design consolidates the discussions above and defines the proposed architecture.

---

## 2. Design goals

- Status bars must accurately reflect real status over any time span, without false conclusions caused by the absence of recorded normal points.
- Data reconstruction must not rely on any fixed-interval assumption. Interval changes and large interval differences across targets must not compromise correctness.
- Storage and query costs for long-term (monthly/yearly) trends must be controllable and must not require scanning all raw points.
- The presentation-layer compression algorithm and storage-layer aggregation algorithm must share the same core logic (the same `merge_group` implementation), avoiding drift between two sets of priority rules. A priority-order bug was previously found in the frontend; duplicate implementations caused it.
- High-frequency and low-frequency targets must use the same code path, without special branches for low-frequency targets.

---

## 3. Overall architecture

Three layers with separate responsibilities:

```
                    ┌─────────────────────────────────────┐
                    │   Write path (after each check)      │
                    └─────────────────────────────────────┘
                                     │
              ┌──────────────────────┼──────────────────────┐
              ▼                      ▼                      ▼
     ┌────────────────┐   ┌──────────────────┐   ┌──────────────────┐
     │  Segment layer  │   │ Aggregation core │   │ Multi-resolution │
     │ (exact intervals│   │ merge_group      │   │ Stat tables      │
     │  for recent data)│  │ (idempotent /    │   │ minutely/hourly/ │
     │                  │   │  associative)    │   │ daily (trends)   │
     └────────────────┘   └──────────────────┘   └──────────────────┘
              │                                            │
              └───────────────────┬────────────────────────┘
                                   ▼
                    ┌─────────────────────────────────────┐
                    │   Query path: recent → exact segment│
                    │               long-term → stat tables│
                    └─────────────────────────────────────┘
                                   │
                                   ▼
                    ┌─────────────────────────────────────┐
                    │   Second compression in frontend    │
                    │   (compressBlocks), based on         │
                    │   screen width / max_blocks         │
                    └─────────────────────────────────────┘
```

**Key design decisions:**

- The Segment layer provides exact results for arbitrary intervals and is the sole data source for recent status-bar views (for example, the most recent 7–30 days).
- Stat tables provide efficient storage and queries for long-term trends and monthly/yearly uptime percentages. Data is written incrementally, driven by segment/heartbeat events, rather than recalculated by periodic full scans.
- The second compression pass in the presentation layer (frontend compression based on screen width) and storage-layer pre-aggregation use the same aggregation core, `merge_group`, but different bucketing strategies: storage uses clock-aligned windows, while presentation uses the target block count.

---

## 4. Data model

### 4.1 Segment table (exact status intervals; replaces/supplements current point writes)

```sql
CREATE TABLE target_status_segment (
    id            BIGSERIAL PRIMARY KEY,
    target_id     INTEGER NOT NULL REFERENCES target(id),
    status        SMALLINT NOT NULL,
    start_time    TIMESTAMPTZ NOT NULL,
    end_time      TIMESTAMPTZ NOT NULL,
    event_time    TIMESTAMPTZ,        -- Time the status first changed (incident start)
    message       TEXT,
    latency_avg_ms  NUMERIC(8,1),
    latency_max_ms  NUMERIC(8,1),
    latency_last_ms NUMERIC(8,1),
    sample_count  INTEGER NOT NULL DEFAULT 1,  -- Actual checks in this interval (= weight)
    is_open       BOOLEAN NOT NULL DEFAULT TRUE, -- Whether the interval is still active (latest status)
    EXCLUDE USING gist (target_id WITH =, tstzrange(start_time, end_time) WITH &&)
);
CREATE INDEX ix_segment_target_open ON target_status_segment (target_id) WHERE is_open;
```

- Write semantics: if the status is unchanged, UPDATE the current open interval's `end_time` / `latency_*` / `sample_count`; if the status changes, close the old interval (`is_open=false`) and INSERT a new one.
- The `EXCLUDE USING gist` constraint ensures that intervals for the same target cannot overlap, preventing dirty data caused by concurrent writes.
- Gaps (process restarts, failed checks, or pauses) are explicitly written as `unknown` / `paused` status intervals to keep the timeline continuously covered. “No record” must never mean “normal.”

### 4.2 Multi-resolution Stat tables (long-term trends)

```sql
CREATE TABLE stat_minutely (
    target_id       INTEGER NOT NULL,
    bucket_start    TIMESTAMPTZ NOT NULL,   -- Aligned to minute boundaries
    status          SMALLINT NOT NULL,
    event_time      TIMESTAMPTZ,
    message         TEXT,
    count           INTEGER NOT NULL DEFAULT 0,  -- Total weight in the bucket
    abnormal_count  INTEGER NOT NULL DEFAULT 0,
    cd_count        INTEGER NOT NULL DEFAULT 0,
    normal_count    INTEGER NOT NULL DEFAULT 0,
    latency_avg_ms  NUMERIC(8,1),
    latency_max_ms  NUMERIC(8,1),
    latency_last_ms NUMERIC(8,1),
    PRIMARY KEY (target_id, bucket_start)
);
-- stat_hourly / stat_daily use the same structure; bucket_start is aligned to the hour / day, respectively.
```

Retention policy (based on Uptime Kuma; adjustable as needed):

| Table | Resolution | Suggested retention window | Data source |
|---|---|---|---|
| `target_status_segment` | Exact to the second | 30–90 days | Written directly after every check |
| `stat_minutely` | 1 minute | 24 hours–7 days | Incremental upsert on heartbeat / segment changes |
| `stat_hourly` | 1 hour | 30–90 days | Same as above, or periodically rolled up from minutely |
| `stat_daily` | 1 day | 1 year+ | Same as above, or periodically rolled up from hourly |

> For targets with intervals much longer than 5 minutes (see Section 6), `stat_minutely` provides little value and may optionally be skipped.

---

## 5. Aggregation core: reuse merge_group

The existing backend Python implementation of `merge_group` has the key properties required for reuse as the storage-layer aggregation core:

1. **Input independence:** as long as an input dict contains `status` / `weight` (or a derivable `count`) / `latency_*` / `message` / `time` fields, it does not matter whether the input is a raw heartbeat or an already-merged block.
2. **Associativity:**
   - Status selection is based on `min(rank)`; the result is the same whether multiple levels are merged or all leaf nodes are merged in one operation.
   - The latency weighted average `sum(ms*w)/sum(w)` is mathematically equivalent for hierarchical and one-shot aggregation, provided weights are correctly propagated and composed.
   - `abnormal_count` / `cd_count` / `normal_count` are exact sums, independent of the number of aggregation levels.

**Invariant that must be preserved:** the `count` / `weight` written after merging must equal the sum of the weights of all child elements. It must never be reset to 1 at any level. Otherwise, multi-level aggregation becomes inaccurate. This is the one part of this design where an implementation mistake permanently breaks exactness. Add a dedicated unit test: aggregating all raw points directly must produce exactly the same values as hierarchical aggregation.

Based on these properties:

- **Presentation-layer compression** (frontend `compressBlocks` / backend `compress_blocks`): bucket strategy = divide points evenly according to the target block count (`group_size = ceil(total/max_blocks)`).
- **Storage-layer pre-aggregation** (writing to `stat_*` tables): bucket strategy = clock-aligned windows (`bucket_start = floor(ts / granularity) * granularity`), using the same `merge_group` function.

The priority rules (`_MERGE_STATUS_PRIORITY` order, `_MERGE_NORMAL_LIKE_STATUSES`, and `_LATENCY_SKIP_STATUSES`) should be extracted into **one shared definition**. The backend aggregation core, frontend presentation compression, and future Stat write service must all reference the same configuration, preventing recurrence of the previously discovered mismatch between frontend and backend priority ordering.

---

## 6. Write path: event-driven upsert (handling large interval differences)

### 6.1 Why fixed cron scans should not be used for writes

If a job runs every minute and writes one minutely record for every target, a target with a 20-second interval behaves normally. But a target with a 6-hour interval would generate 1,436 empty-bucket records per day. These records contain no useful information, waste storage, and require additional logic to determine whether an empty bucket indicates an outage or simply that no check was expected.

### 6.2 Correct approach: touch a bucket only when a real check occurs

```
on check completion
  → write/extend the segment (exact interval)
  → calculate bucket_start independently for minutely / hourly / daily
  → UPSERT each bucket: create it if absent; otherwise merge_group([existing_bucket, new_point])
```

Benefits:

- High-frequency targets naturally produce dense buckets, approaching one bucket per minute.
- Low-frequency targets (6-hour interval) produce only 4 minutely buckets per day. **No rows are created for the remaining time.** There is no need for a special branch to skip low-frequency targets; sparsity is the natural result, not something that requires extra handling.
- A “gap” (data was expected but did not arrive) is naturally distinguished from a low-frequency target that simply has fewer data points. The former is represented by an explicit `unknown` interval in the Segment layer; the latter appears as gaps between Stat table buckets equal to the configured interval and is normal.

### 6.3 Gap / staleness detection must be calculated dynamically from each target's interval

Do not use a global threshold (for example, “no data for 5 minutes = down”). Recommended:

```python
staleness_threshold = (
    target.interval_seconds * STALENESS_MULTIPLIER
)  # e.g. 2.5, allowing tolerance for 1–2 missed checks
```

Only if no heartbeat arrives beyond this dynamic threshold should a background inspection task explicitly write an `unknown` status segment (closing the previous open interval). This check happens only in the Segment layer; there is no need to simulate it in Stat tables.

---

## 7. Query path

| Query type | Data source | Description |
|---|---|---|
| Status bar (recent, e.g. within 7–30 days) | `target_status_segment` | Intersect `tstzrange` with the query window. This is exact for any interval and requires no carry-forward reconstruction because the intervals themselves represent continuity. |
| Status bar (beyond the recent window, historical display) | `stat_hourly` / `stat_daily` | Read buckets at the appropriate resolution. During frontend rendering, fold multiple abnormalities on the same day into that day's representative status. This is intentionally lossy due to aggregation precision. |
| Long-term trend chart / uptime percentage | `stat_daily` (or `stat_hourly`) | Calculate ratios directly by summing `abnormal_count` / `normal_count` / `count`; raw points do not need to be re-aggregated. |
| User drills down into a particular day | First query `stat_daily` to locate abnormal dates, then query `target_status_segment` or `stat_minutely` for that date range | Coarse-grained aggregate rows are inherently lossy; drill-down must use a finer-grained data source. |

---

## 8. Frontend presentation layer

- Select the status-bar data source according to the query-path table. Regardless of whether the source is the Segment or Stat table, the result goes through the same frontend `compressBlocks` function for a second compression pass that adapts to screen width.
- Sparse targets (for example, a 6-hour interval) must use **last-known-state carry-forward** to render the gaps between two actual checks, rather than showing blank “no data” space. This is automatically satisfied when the Segment layer is the source because each interval covers its full duration; no additional frontend fill logic is needed. However, if the data source falls back to fixed-resolution Stat buckets and there is no bucket for a given period, the frontend must explicitly fill it with the previous known status rather than leave it blank.
- Extract the per-block pixel-width constant used by `getMaxBlocksFromWidth` / `getMaxBlocks` into a named constant and keep it synchronized with CSS through comments. Debounce recompression triggered by resize events.

---

## 9. Edge cases

| Scenario | Handling |
|---|---|
| A target's interval is changed while it is running | No impact: Segment/Stat data is not reconstructed from a fixed interval; writes are always based on real check events. |
| Target A has a 20-second interval and target B has a 6-hour interval | Both use the same event-driven write path. Bucket density naturally differs, with no special branches; staleness is calculated dynamically from each target's interval. |
| Process restarts / heartbeat has not arrived for a long time | Background inspection explicitly writes an `unknown` segment when the per-target staleness threshold is exceeded, ensuring continuous timeline coverage. |
| Status-bar resolution is coarser than the raw data density (for example, multiple status changes occur within one daily bucket) | Keep only the highest-ranked status and its representative message / event_time. Drill-down retrieves full details from a finer-grained data source. |
| Multiple abnormalities with the same priority occur in one group/bucket | Break ties by selecting the earliest event in time (representing the incident start). If product requirements later change to “latest event,” only the comparison condition `rank < selected_rank` needs to change. |

---

## 10. Suggested implementation steps

1. Add the `target_status_segment` table and Alembic migration. Refactor the write path (replace the current point INSERT with UPDATE extension / INSERT only when the status changes).
2. Extract shared aggregation configuration (such as `_MERGE_STATUS_PRIORITY`) into one module. Update the frontend and backend compression functions to reference it (the frontend may need an equivalent JS constant, linked through code generation or synchronization comments).
3. Implement the Stat write service that reuses `merge_group` (`ingest_service.on_heartbeat`). Support minutely first, verify correctness (unit test: hierarchical aggregation and one-shot full aggregation must match), then extend to hourly / daily.
4. Implement the per-target staleness inspection task and write `unknown` segments.
5. Implement query routing according to “recent queries use Segment; long-term queries use Stat tables.” Keep the existing frontend `compressBlocks` implementation unchanged and switch only the data source.
6. After observing actual storage and query performance, decide whether to skip the `stat_minutely` layer for extremely low-frequency targets. This is an optional efficiency optimization, not a requirement.

---

## 11. Test points

- **Associativity test:** for the same set of raw points, compare “merge all points once with `merge_group`” against “roll up minutely → hourly → daily.” The final daily `status` / `count` / `abnormal_count` / `latency_avg_ms` values must match exactly.
- **Priority consistency test:** construct a mixed group containing every status type and verify that the frontend and backend compression functions (if they cannot yet share the same configuration) produce exactly the same `status`.
- **Sparse-target test:** simulate a target with a 6-hour interval running for 30 days. Verify that the number of `stat_minutely` buckets is approximately 120 (30 days × 4 checks/day), not 43,200 (30 days filled minute by minute).
- **Interval-change test:** simulate a target changing from 60 seconds to 5 minutes midway through the test. Verify that Segment-layer query results are unaffected because reconstruction does not depend on the interval.
- **Gap test:** simulate a 2-hour process interruption followed by recovery. Verify that staleness inspection writes an `unknown` segment and that a later heartbeat does not silently overwrite it and erase the gap from statistics.

## 12. Cleanup

1. **Retention windows for each table must cover the furthest time range used by actual query logic.** Do not choose them arbitrarily.

| Table | Consumer and maximum lookback | Suggested retention |
|---|---|---|
| `entity_status_segment` | Status queries use it only within `RECENT_WINDOW` (7 days) | 30–90 days (leave a buffer rather than retaining exactly 7 days) |
| `stat_minutely` | Latency chart uses `MINUTELY_MAX_WINDOW` (2 days) | 7–14 days |
| `stat_hourly` | Latency chart's `HOURLY_MAX_WINDOW` (60 days) plus the 30-day switch point for status queries; both must be covered | Must be ≥ 60 days; 90 days recommended as a buffer |
| `stat_daily` | Long-term trend charts; data volume is small (dozens of entities × 365 rows/year ≈ tens of thousands of rows/year) | Prefer no cleanup, or set a generous limit (for example, 2–3 years) as a fallback |

The ≥ 60-day requirement for `stat_hourly` is easy to overlook. If its retention window is too short (for example, copying the 7-day setting from `stat_minutely`), latency-chart queries for 30–60-day ranges will return no data. This is a silent bug that appears only when a user views a longer chart range.

2. **There is a hard safety rule for `entity_status_segment`: rows with `is_open=True` must never be deleted, regardless of age.**

If an entity has remained NORMAL for six months, its `start_time` may be six months old, but the row still represents the currently active status. When cleaning up by `end_time` / `start_time`, explicitly exclude `is_open=True`; otherwise, the currently active status could be deleted. This is more serious than ordinary data loss because the frontend would suddenly be unable to find any “current status.”

3. **Delete in batches; do not run one DELETE that scans the entire table.** This repeats the lesson from the earlier cleanup of the `history` table. Use the same pattern directly: a dedicated task plus batched deletion.
