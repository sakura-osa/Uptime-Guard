"""
fix_latency_anomalies.py

Detects and repairs the latency spikes caused by the response_time_ms bug
fixed in app/checks/*.py (notification sends, DB lookups, and — before
that — retry-loop sleeps used to get counted as "how long the target took
to respond"). That bug is fixed going forward; this tool is for the data
it already wrote before the fix landed.

There is no lossless fix. The bad number in an old row already conflates
several unrelated durations, and the split between them was never
recorded separately — there's nothing to solve for. What this tool does
instead is find readings that are almost certainly wrong (statistical
outliers, per entity) and mark them untrustworthy (SQL NULL, not a
fabricated replacement number), the same way a maintenance/paused check
already carries no latency rather than a fake one.

Two repair strategies, depending on how old the data is
=========================================================

TARGET_HISTORY_RETAIN_HOURS bounds how long raw `history` rows survive
(see app/tasks/history_cleanup.py) -- 7 days by default. That draws a hard
line through everything this tool can do:

  RECENT window (raw history still exists, newer than
  now - TARGET_HISTORY_RETAIN_HOURS):
      1. Find outlier `history.response_time_ms` rows (per-entity
         median-based) and NULL them.
      2. Recompute every stat_minutely / stat_hourly / stat_daily bucket
         and entity_status_segment segment touched by a nulled row,
         directly from the (now-cleaned) history rows that actually fall
         in that bucket/segment. This is an exact, correct re-aggregation
         -- the same arithmetic ingest_service.py would have produced if
         the bug had never happened.

  HISTORICAL window (raw history already aged out):
      There is nothing to recompute FROM -- the source rows are gone.
      The stat_*/entity_status_segment tables are all that's left, and
      they only ever stored the aggregate, not the individual readings
      that produced it. The only thing possible here is bucket/segment
      -level outlier detection (per-entity median of that field across
      the entity's OTHER buckets) and NULLing just the specific latency
      field(s) that look wrong -- never the whole bucket, since a single
      bad reading buried in a large daily bucket's average usually barely
      moves it, and there's no reason to throw that away along with the
      one field (typically latency_max_ms) that's actually implausible.

Detection
=========
"Outlier" = per-entity: value > max(FLOOR_MS, median(that field across
this entity's other rows/buckets) * MULTIPLIER). Per-entity, not a global
threshold, because normal latency varies enormously by target (a local
health check vs. a slow upstream API). Median, not mean, because the mean
is exactly what the bug corrupted. FLOOR_MS exists so an entity with a
tiny, low-variance baseline doesn't get flagged over normal jitter that
happens to be some multiple of a near-zero number.

Usage
=====
    # Read-only: writes a report, touches nothing.
    python -m app.scripts.fix_latency_anomalies --dry-run

    # Same detection, applies the fixes, still writes a report.
    python -m app.scripts.fix_latency_anomalies --apply

    # Tune thresholds; restrict to one entity while validating.
    python -m app.scripts.fix_latency_anomalies --dry-run \
        --multiplier 10 --floor-ms 5000 --entity-id 42

Safe to run repeatedly: once a value is fixed it's no longer an outlier
relative to its own entity's (now-cleaner) median, so a second run finds
nothing new to do for data already handled by a prior run.
"""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.db.database import AsyncSessionLocal
from app.services.aggregation import Granularity, bucket_floor
from app.tasks.history_cleanup import TARGET_HISTORY_RETAIN_HOURS
from app.tasks.stat_cleanup import CLEANUP_CONFIG

log = get_logger(__name__)

SCHEMA = "uptime_monitor"

# Granularity -> (table name, step in seconds). Mirrors
# app/services/ingest_service.py's _STAT_TABLES / Granularity exactly, so
# recomputed bucket_start values line up with what ingest already wrote.
_BUCKET_TABLES: dict[Granularity, tuple[str, int]] = {
    Granularity.MINUTE: ("stat_minutely", int(Granularity.MINUTE)),
    Granularity.HOUR: ("stat_hourly", int(Granularity.HOUR)),
    Granularity.DAY: ("stat_daily", int(Granularity.DAY)),
}

DEFAULT_MULTIPLIER = 8.0
DEFAULT_FLOOR_MS = 3000
DEFAULT_MIN_SAMPLES = 5  # below this, an entity's "median" isn't meaningful
UPDATE_BATCH_SIZE = 2000


# ============================================================
# Report data structures
# ============================================================


@dataclass
class FieldFix:
    table: str
    entity_id: int
    bucket_start: datetime | None
    field: str
    old_value: float
    baseline_median: float
    row_id: int | None = None  # entity_status_segment only; stat_* tables key on (entity_id, bucket_start)


@dataclass
class HistoryRowFix:
    history_id: int
    entity_id: int
    check_time: datetime
    old_value: int
    baseline_median: float


@dataclass
class Report:
    started_at: datetime
    dry_run: bool
    multiplier: float
    floor_ms: int
    recompute_cutoff: datetime
    history_fixes: list[HistoryRowFix] = field(default_factory=list)
    recomputed_buckets: list[tuple[str, int, datetime]] = field(default_factory=list)
    recomputed_segments: list[int] = field(default_factory=list)
    bucket_field_fixes: list[FieldFix] = field(default_factory=list)
    segment_field_fixes: list[FieldFix] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    def render_markdown(self) -> str:
        mode = "DRY RUN (nothing written)" if self.dry_run else "APPLIED"
        retention_lines = "\n".join(
            f"  - `{table}`: {cfg['max_age_days']} days"
            for table, cfg in CLEANUP_CONFIG.items()
        )
        lines = [
            f"# Latency anomaly report — {mode}",
            "",
            f"- Started: {self.started_at.isoformat()}",
            f"- Multiplier: {self.multiplier}x median",
            f"- Floor: {self.floor_ms}ms (never touches values below this)",
            f"- Recompute cutoff: {self.recompute_cutoff.isoformat()} "
            f"(raw history exists only after this point)",
            "- Configured retention (phase 2 can only see data within these windows):",
            retention_lines,
            "",
            "## Summary",
            "",
            f"- `history` rows flagged: {len(self.history_fixes)}",
            f"- stat buckets recomputed from raw history: {len(self.recomputed_buckets)}",
            f"- entity_status_segment rows recomputed from raw history: "
            f"{len(self.recomputed_segments)}",
            f"- stat bucket fields nulled (no raw data to recompute from): "
            f"{len(self.bucket_field_fixes)}",
            f"- entity_status_segment fields nulled (no raw data to recompute from): "
            f"{len(self.segment_field_fixes)}",
        ]

        if self.errors:
            lines += ["", "## Errors", ""]
            lines += [f"- {e}" for e in self.errors]

        if self.history_fixes:
            lines += [
                "",
                "## `history` rows flagged (recent window — recomputed from)",
                "",
                "| history_id | entity_id | check_time | old response_time_ms | entity median |",
                "|---|---|---|---|---|",
            ]
            for f in self.history_fixes[:200]:
                lines.append(
                    f"| {f.history_id} | {f.entity_id} | {f.check_time.isoformat()} "
                    f"| {f.old_value} | {f.baseline_median:.0f} |"
                )
            if len(self.history_fixes) > 200:
                lines.append(f"| … | *({len(self.history_fixes) - 200} more, truncated)* | | | |")

        for title, rows in (
            ("stat bucket fields nulled (historical window)", self.bucket_field_fixes),
            ("entity_status_segment fields nulled (historical window)", self.segment_field_fixes),
        ):
            if not rows:
                continue
            lines += [
                "",
                f"## {title}",
                "",
                "| table | entity_id | bucket/segment start | field | old value | entity median |",
                "|---|---|---|---|---|---|",
            ]
            for f in rows[:200]:
                bs = f.bucket_start.isoformat() if f.bucket_start else "—"
                lines.append(
                    f"| {f.table} | {f.entity_id} | {bs} | {f.field} "
                    f"| {f.old_value:.0f} | {f.baseline_median:.0f} |"
                )
            if len(rows) > 200:
                lines.append(f"| … | *({len(rows) - 200} more, truncated)* | | | | |")

        return "\n".join(lines) + "\n"


# ============================================================
# Phase 1c: recompute entity_status_segment from (now-cleaned) history
# ============================================================


async def recompute_segments_from_history(
    session: AsyncSession,
    *,
    fixes: list[HistoryRowFix],
    apply: bool,
    report: Report,
) -> None:
    """
    For every entity touched by a nulled history row, recompute every
    entity_status_segment whose [start_time, end_time] could have
    overlapped one of the affected check times. Segments are
    variable-length spans, not fixed buckets, so — like the latency_min_ms
    backfill migration this mirrors — this is a range join against
    history rather than a bucket_floor lookup, restricted to the same
    entity+status a segment already represents (ingest_service.py only
    ever extends a segment with a same-status row, so this join condition
    is exactly "this row belongs to this segment").
    """
    entity_ids = sorted({f.entity_id for f in fixes})
    if not entity_ids:
        return

    from sqlalchemy import bindparam

    segment_rows = (
        await session.execute(
            text(
                f"""
                SELECT id, entity_id, status, start_time, end_time
                FROM {SCHEMA}.entity_status_segment
                WHERE entity_id IN :entity_ids
                """
            ).bindparams(bindparam("entity_ids", expanding=True)),
            {"entity_ids": entity_ids},
        )
    ).all()

    for seg in segment_rows:
        agg = (
            await session.execute(
                text(
                    f"""
                    SELECT
                        ROUND(AVG(response_time_ms)::numeric, 1)::float AS avg_ms,
                        MAX(response_time_ms)::float AS max_ms,
                        MIN(response_time_ms)::float AS min_ms,
                        (ARRAY_AGG(response_time_ms ORDER BY check_time DESC))[1]::float AS last_ms
                    FROM {SCHEMA}.history
                    WHERE entity_id = :entity_id
                      AND status = :status
                      AND check_time >= :start_time
                      AND check_time <= :end_time
                      AND response_time_ms IS NOT NULL
                    """
                ),
                {
                    "entity_id": seg.entity_id,
                    "status": seg.status,
                    "start_time": seg.start_time,
                    "end_time": seg.end_time,
                },
            )
        ).one()

        # A segment with no matching history rows left in range (either it
        # never had any — e.g. a maintenance/paused segment — or every row
        # in range happened to be outside the still-retained history
        # window) has nothing to recompute; leave it untouched rather than
        # blanking out latency data this tool has no basis to change.
        if agg.avg_ms is None and agg.max_ms is None and agg.min_ms is None:
            continue

        if apply:
            await session.execute(
                text(
                    f"""
                    UPDATE {SCHEMA}.entity_status_segment
                    SET latency_avg_ms = :avg_ms,
                        latency_max_ms = :max_ms,
                        latency_min_ms = :min_ms,
                        latency_last_ms = :last_ms
                    WHERE id = :id
                    """
                ),
                {
                    "avg_ms": agg.avg_ms,
                    "max_ms": agg.max_ms,
                    "min_ms": agg.min_ms,
                    "last_ms": agg.last_ms,
                    "id": seg.id,
                },
            )
        report.recomputed_segments.append(seg.id)

    if apply and segment_rows:
        await session.commit()





async def find_history_outliers(
    session: AsyncSession,
    *,
    multiplier: float,
    floor_ms: int,
    min_samples: int,
    entity_id: int | None,
) -> list[HistoryRowFix]:
    """
    Per-entity median-based outlier detection over `history.response_time_ms`.

    Only ever looks at rows that still exist — this naturally covers
    exactly the "recent window" (TARGET_HISTORY_RETAIN_HOURS), since older
    rows have already been deleted by history_cleanup_task.
    """
    entity_filter = "AND entity_id = :entity_id" if entity_id is not None else ""
    sql = text(
        f"""
        WITH stats AS (
            SELECT entity_id,
                   PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY response_time_ms) AS median_ms,
                   COUNT(*) AS n
            FROM {SCHEMA}.history
            WHERE response_time_ms IS NOT NULL
              {entity_filter}
            GROUP BY entity_id
            HAVING COUNT(*) >= :min_samples
        )
        SELECT h.id, h.entity_id, h.check_time, h.response_time_ms, s.median_ms
        FROM {SCHEMA}.history h
        JOIN stats s ON s.entity_id = h.entity_id
        WHERE h.response_time_ms IS NOT NULL
          AND h.response_time_ms > GREATEST(:floor_ms, s.median_ms * :multiplier)
        ORDER BY h.entity_id, h.check_time
        """
    )
    params: dict[str, Any] = {
        "min_samples": min_samples,
        "floor_ms": floor_ms,
        "multiplier": multiplier,
    }
    if entity_id is not None:
        params["entity_id"] = entity_id

    rows = (await session.execute(sql, params)).all()
    return [
        HistoryRowFix(
            history_id=r.id,
            entity_id=r.entity_id,
            check_time=r.check_time,
            old_value=r.response_time_ms,
            baseline_median=float(r.median_ms),
        )
        for r in rows
    ]


# ============================================================
# Phase 1b: recompute stat_* buckets from (now-cleaned) history
# ============================================================


async def _recompute_one_bucket(
    session: AsyncSession,
    *,
    table_name: str,
    entity_id: int,
    bucket_start: datetime,
    bucket_end: datetime,
    apply: bool,
) -> bool:
    """
    Recompute one bucket's latency_* fields directly from the history rows
    that actually fall in [bucket_start, bucket_end) — exact bounds, bound
    as real datetimes, never a SQL date_trunc on the bucket table itself
    (which would risk session-timezone-dependent boundaries not matching
    how bucket_start was originally computed via bucket_floor()).

    Only touches the row if it exists (every bucket this is called for
    should already exist, written by the original ingest) and only writes
    when `apply` is true. Returns whether a bucket row was found to
    update.
    """
    agg = (
        await session.execute(
            text(
                f"""
                SELECT
                    ROUND(AVG(response_time_ms)::numeric, 1)::float AS avg_ms,
                    MAX(response_time_ms)::float AS max_ms,
                    MIN(response_time_ms)::float AS min_ms,
                    (ARRAY_AGG(response_time_ms ORDER BY check_time DESC))[1]::float AS last_ms
                FROM {SCHEMA}.history
                WHERE entity_id = :entity_id
                  AND check_time >= :bucket_start
                  AND check_time < :bucket_end
                  AND response_time_ms IS NOT NULL
                """
            ),
            {"entity_id": entity_id, "bucket_start": bucket_start, "bucket_end": bucket_end},
        )
    ).one()

    if not apply:
        return True

    result = await session.execute(
        text(
            f"""
            UPDATE {SCHEMA}.{table_name}
            SET latency_avg_ms = :avg_ms,
                latency_max_ms = :max_ms,
                latency_min_ms = :min_ms,
                latency_last_ms = :last_ms
            WHERE entity_id = :entity_id AND bucket_start = :bucket_start
            """
        ),
        {
            "avg_ms": agg.avg_ms,
            "max_ms": agg.max_ms,
            "min_ms": agg.min_ms,
            "last_ms": agg.last_ms,
            "entity_id": entity_id,
            "bucket_start": bucket_start,
        },
    )
    return (result.rowcount or 0) > 0


async def recompute_buckets_from_history(
    session: AsyncSession,
    *,
    fixes: list[HistoryRowFix],
    apply: bool,
    report: Report,
) -> None:
    """
    For every entity touched by a nulled history row, recompute every
    minutely/hourly/daily bucket that row fell into. One flagged row maps
    to up to 3 buckets (one per granularity) — all three get recomputed,
    since all three were built from the same now-cleaned source rows.
    """
    by_entity: dict[int, list[datetime]] = {}
    for f in fixes:
        by_entity.setdefault(f.entity_id, []).append(f.check_time)

    for entity_id, check_times in by_entity.items():
        for granularity, (table_name, step) in _BUCKET_TABLES.items():
            bucket_starts = {
                datetime.fromtimestamp(bucket_floor(ct.timestamp(), granularity), tz=timezone.utc)
                for ct in check_times
            }
            for bucket_start in sorted(bucket_starts):
                bucket_end = bucket_start + timedelta(seconds=step)
                try:
                    found = await _recompute_one_bucket(
                        session,
                        table_name=table_name,
                        entity_id=entity_id,
                        bucket_start=bucket_start,
                        bucket_end=bucket_end,
                        apply=apply,
                    )
                    if found:
                        report.recomputed_buckets.append((table_name, entity_id, bucket_start))
                except Exception as e:  # noqa: BLE001 — one bad bucket must not abort the run
                    report.errors.append(
                        f"recompute {table_name} entity_id={entity_id} "
                        f"bucket_start={bucket_start.isoformat()}: {e!r}"
                    )
                    if apply:
                        await session.rollback()

        if apply:
            await session.commit()
            await asyncio.sleep(0.02)



async def null_history_rows(session: AsyncSession, fixes: list[HistoryRowFix]) -> None:
    """NULL response_time_ms for every flagged row, batched."""
    from sqlalchemy import bindparam

    ids = [f.history_id for f in fixes]
    stmt = text(
        f"UPDATE {SCHEMA}.history SET response_time_ms = NULL WHERE id IN :ids"
    ).bindparams(bindparam("ids", expanding=True))
    for i in range(0, len(ids), UPDATE_BATCH_SIZE):
        batch = ids[i : i + UPDATE_BATCH_SIZE]
        await session.execute(stmt, {"ids": batch})
        await session.commit()
        await asyncio.sleep(0.02)


# ============================================================
# Phase 2: field-level detection + repair for data OLDER than the
# recomputable window — no raw history survives to verify or recompute
# from, so the only thing possible is flagging individual fields as
# implausible relative to the entity's own other buckets/segments, and
# nulling just that field.
# ============================================================

# latency_min_ms is intentionally excluded: this bug only ever makes a
# reading LARGER (retry sleeps, slow notify sends, DB lookups all ADD
# time), never smaller, so a spurious value can't produce an artificially
# LOW min — there's nothing for this detection to catch there.
_HISTORICAL_FIELDS = ("latency_avg_ms", "latency_max_ms", "latency_last_ms")


async def find_bucket_field_outliers(
    session: AsyncSession,
    *,
    table_name: str,
    multiplier: float,
    floor_ms: int,
    min_samples: int,
    recompute_cutoff: datetime,
    entity_id: int | None,
) -> list[FieldFix]:
    entity_filter = "AND entity_id = :entity_id" if entity_id is not None else ""
    fixes: list[FieldFix] = []
    for field_name in _HISTORICAL_FIELDS:
        sql = text(
            f"""
            WITH stats AS (
                SELECT entity_id,
                       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY {field_name}) AS median_ms,
                       COUNT(*) AS n
                FROM {SCHEMA}.{table_name}
                WHERE {field_name} IS NOT NULL
                  AND bucket_start < :cutoff
                  {entity_filter}
                GROUP BY entity_id
                HAVING COUNT(*) >= :min_samples
            )
            SELECT t.entity_id, t.bucket_start, t.{field_name} AS old_value, s.median_ms
            FROM {SCHEMA}.{table_name} t
            JOIN stats s ON s.entity_id = t.entity_id
            WHERE t.bucket_start < :cutoff
              AND t.{field_name} IS NOT NULL
              AND t.{field_name} > GREATEST(:floor_ms, s.median_ms * :multiplier)
            ORDER BY t.entity_id, t.bucket_start
            """
        )
        params: dict[str, Any] = {
            "cutoff": recompute_cutoff,
            "min_samples": min_samples,
            "floor_ms": floor_ms,
            "multiplier": multiplier,
        }
        if entity_id is not None:
            params["entity_id"] = entity_id
        rows = (await session.execute(sql, params)).all()
        fixes.extend(
            FieldFix(
                table=table_name,
                entity_id=r.entity_id,
                bucket_start=r.bucket_start,
                field=field_name,
                old_value=float(r.old_value),
                baseline_median=float(r.median_ms),
            )
            for r in rows
        )
    return fixes


async def find_segment_field_outliers(
    session: AsyncSession,
    *,
    multiplier: float,
    floor_ms: int,
    min_samples: int,
    recompute_cutoff: datetime,
    entity_id: int | None,
) -> list[FieldFix]:
    entity_filter = "AND entity_id = :entity_id" if entity_id is not None else ""
    fixes: list[FieldFix] = []
    for field_name in _HISTORICAL_FIELDS:
        sql = text(
            f"""
            WITH stats AS (
                SELECT entity_id,
                       PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY {field_name}) AS median_ms,
                       COUNT(*) AS n
                FROM {SCHEMA}.entity_status_segment
                WHERE {field_name} IS NOT NULL
                  AND end_time < :cutoff
                  {entity_filter}
                GROUP BY entity_id
                HAVING COUNT(*) >= :min_samples
            )
            SELECT t.id, t.entity_id, t.start_time, t.{field_name} AS old_value, s.median_ms
            FROM {SCHEMA}.entity_status_segment t
            JOIN stats s ON s.entity_id = t.entity_id
            WHERE t.end_time < :cutoff
              AND t.{field_name} IS NOT NULL
              AND t.{field_name} > GREATEST(:floor_ms, s.median_ms * :multiplier)
            ORDER BY t.entity_id, t.start_time
            """
        )
        params: dict[str, Any] = {
            "cutoff": recompute_cutoff,
            "min_samples": min_samples,
            "floor_ms": floor_ms,
            "multiplier": multiplier,
        }
        if entity_id is not None:
            params["entity_id"] = entity_id
        rows = (await session.execute(sql, params)).all()
        fixes.extend(
            FieldFix(
                table="entity_status_segment",
                entity_id=r.entity_id,
                bucket_start=r.start_time,
                field=field_name,
                old_value=float(r.old_value),
                baseline_median=float(r.median_ms),
                row_id=r.id,
            )
            for r in rows
        )
    return fixes


async def null_bucket_field_fixes(session: AsyncSession, fixes: list[FieldFix]) -> None:
    """Null exactly the flagged field on each flagged stat_* bucket."""
    for f in fixes:
        await session.execute(
            text(
                f"UPDATE {SCHEMA}.{f.table} SET {f.field} = NULL "
                f"WHERE entity_id = :entity_id AND bucket_start = :bucket_start"
            ),
            {"entity_id": f.entity_id, "bucket_start": f.bucket_start},
        )
    if fixes:
        await session.commit()


async def null_segment_field_fixes(session: AsyncSession, fixes: list[FieldFix]) -> None:
    """Null exactly the flagged field on each flagged entity_status_segment row."""
    for f in fixes:
        await session.execute(
            text(f"UPDATE {SCHEMA}.entity_status_segment SET {f.field} = NULL WHERE id = :id"),
            {"id": f.row_id},
        )
    if fixes:
        await session.commit()


# ============================================================
# Orchestration
# ============================================================


async def run(args: argparse.Namespace) -> Report:
    apply = args.apply
    now = datetime.now(timezone.utc)
    recompute_cutoff = now - timedelta(hours=TARGET_HISTORY_RETAIN_HOURS)

    report = Report(
        started_at=now,
        dry_run=not apply,
        multiplier=args.multiplier,
        floor_ms=args.floor_ms,
        recompute_cutoff=recompute_cutoff,
    )

    async with AsyncSessionLocal() as session:
        if not args.skip_history:
            log.info("Phase 1: scanning recent history (raw rows still retained)...")
            history_fixes = await find_history_outliers(
                session,
                multiplier=args.multiplier,
                floor_ms=args.floor_ms,
                min_samples=args.min_samples,
                entity_id=args.entity_id,
            )
            report.history_fixes = history_fixes
            log.info(f"Phase 1: {len(history_fixes)} history rows flagged.")

            if history_fixes:
                if apply:
                    await null_history_rows(session, history_fixes)
                    log.info("Phase 1: history rows nulled.")

                log.info("Phase 1: recomputing stat_* buckets from cleaned history...")
                await recompute_buckets_from_history(
                    session, fixes=history_fixes, apply=apply, report=report
                )
                log.info(f"Phase 1: {len(report.recomputed_buckets)} stat buckets recomputed.")

                log.info("Phase 1: recomputing entity_status_segment from cleaned history...")
                await recompute_segments_from_history(
                    session, fixes=history_fixes, apply=apply, report=report
                )
                log.info(f"Phase 1: {len(report.recomputed_segments)} segments recomputed.")

        if not args.skip_historical:
            log.info("Phase 2: scanning historical stat buckets (no raw history left)...")
            for table_name, _step in _BUCKET_TABLES.values():
                bucket_fixes = await find_bucket_field_outliers(
                    session,
                    table_name=table_name,
                    multiplier=args.multiplier,
                    floor_ms=args.floor_ms,
                    min_samples=args.min_samples,
                    recompute_cutoff=recompute_cutoff,
                    entity_id=args.entity_id,
                )
                report.bucket_field_fixes.extend(bucket_fixes)
                if bucket_fixes and apply:
                    await null_bucket_field_fixes(session, bucket_fixes)
            log.info(f"Phase 2: {len(report.bucket_field_fixes)} stat bucket fields flagged.")

            log.info("Phase 2: scanning historical entity_status_segment...")
            segment_fixes = await find_segment_field_outliers(
                session,
                multiplier=args.multiplier,
                floor_ms=args.floor_ms,
                min_samples=args.min_samples,
                recompute_cutoff=recompute_cutoff,
                entity_id=args.entity_id,
            )
            report.segment_field_fixes = segment_fixes
            if segment_fixes and apply:
                await null_segment_field_fixes(session, segment_fixes)
            log.info(f"Phase 2: {len(report.segment_field_fixes)} segment fields flagged.")

    return report


def _parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description=(
            "Detect and repair history/stat latency spikes caused by the "
            "(now-fixed) response_time_ms bug. See this module's docstring "
            "for the full explanation of what it can and can't fix."
        ),
    )
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--dry-run", action="store_true", help="Detect and report only; write nothing to the DB."
    )
    mode.add_argument(
        "--apply", action="store_true", help="Detect, repair, and write a report of what changed."
    )
    p.add_argument(
        "--multiplier",
        type=float,
        default=DEFAULT_MULTIPLIER,
        help=f"Flag a value as an outlier when it exceeds this many times the "
        f"entity's own median for that field (default: {DEFAULT_MULTIPLIER}).",
    )
    p.add_argument(
        "--floor-ms",
        type=int,
        default=DEFAULT_FLOOR_MS,
        help=f"Never flag a value below this many milliseconds, regardless of the "
        f"multiplier — protects low-latency entities from false positives on "
        f"normal jitter (default: {DEFAULT_FLOOR_MS}).",
    )
    p.add_argument(
        "--min-samples",
        type=int,
        default=DEFAULT_MIN_SAMPLES,
        help=f"Minimum data points an entity needs before its median is trusted "
        f"enough to detect outliers against (default: {DEFAULT_MIN_SAMPLES}).",
    )
    p.add_argument(
        "--entity-id",
        type=int,
        default=None,
        help="Restrict to a single entity — for validating thresholds before a full run.",
    )
    p.add_argument(
        "--skip-history",
        action="store_true",
        help="Skip phase 1 (recent-window history cleanup + stat/segment recompute).",
    )
    p.add_argument(
        "--skip-historical",
        action="store_true",
        help="Skip phase 2 (historical-window bucket/segment field-level cleanup).",
    )
    p.add_argument(
        "--report-path",
        type=Path,
        default=None,
        help="Where to write the Markdown report. Defaults to a timestamped "
        "file in the current directory.",
    )
    return p.parse_args()


def _default_report_path(report: Report) -> Path:
    suffix = "dry-run" if report.dry_run else "applied"
    stamp = report.started_at.strftime("%Y%m%dT%H%M%SZ")
    return Path(f"latency_anomaly_report_{stamp}_{suffix}.md")


def main() -> None:
    args = _parse_args()
    report = asyncio.run(run(args))
    report_path = args.report_path or _default_report_path(report)
    report_path.write_text(report.render_markdown())
    log.info(f"Report written to {report_path}")
    print(report.render_markdown())


if __name__ == "__main__":
    main()



