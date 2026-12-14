"""
Ingest path, adapted to the real schema.

IMPORTANT: this does NOT replace the existing `history` insert. Call
on_check_completed() right AFTER your existing code inserts a History row,
passing the exact same status/message/response_time_ms/check_time used for
that insert. `history` keeps being written exactly as it is today --
entity_status_segment and stat_* are purely additive.

Transaction contract: this function **commits** the session on success and
does not leave the History insert open for the caller to commit. Callers that
need a shared transaction boundary must not rely on that; they should either
accept this commit or refactor to a non-committing helper.

Design invariant preserved from DESIGN.md: buckets/segments are only ever
touched when a real check happens (event-driven), never via a fixed-schedule
scan across all entities -- this is what keeps low-frequency entities
(e.g. 6h interval) cheap by construction.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Literal

from sqlalchemy import literal, select, union_all
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.db.models import Entity
from app.db.models.stats import EntityStatusSegment, StatDaily, StatHourly, StatMinutely
from app.enums.status_type import Status
from app.services.aggregation import Granularity, bucket_floor, merge_group

log = get_logger(__name__)

# Fallback only — the live threshold is read from
# scheduler.minutely_interval_threshold_seconds (Settings → Scheduler → Advanced).
# Kept as a module-level constant so unit tests and emergency overrides still work.
_DEFAULT_MINUTELY_INTERVAL_THRESHOLD_SECONDS = 3600.0

_STAT_TABLES = {
    Granularity.MINUTE: StatMinutely,
    Granularity.HOUR: StatHourly,
    Granularity.DAY: StatDaily,
}

SegmentAction = Literal["extend", "merge_same_ts", "rotate", "ignore_stale", "open_first"]


@dataclass(frozen=True)
class SegmentDecision:
    action: SegmentAction
    # When rotating, clamp the open segment's end_time to this value (None = leave).
    close_end_time: datetime | None = None


def decide_segment_mutation(
    *,
    open_status: int | None,
    open_start: datetime | None,
    open_end: datetime | None,
    point_status: int,
    point_time: datetime,
    latest_closed_end: datetime | None = None,
    open_is_placeholder: bool = False,
) -> SegmentDecision:
    """Pure policy for how an incoming check updates the status-segment timeline.

    Timeline boundary: the latest applied observation is either the open
    segment's ``end_time`` or, when nothing is open, the latest closed
    segment's ``end_time``. An incoming point strictly before that boundary
    is *stale* and must not open or rotate segments (avoids overlapping
    closed ranges under ``ix_segment_no_overlap``).

    Half-open convention: a new segment may start at exactly ``latest_end``
    (previous range is [start, end)).

    Placeholder: the staleness sweep (staleness.py) fabricates an UNKNOWN segment
    with no samples that runs up to the sweep's wall-clock ``now``. It is a claim
    that nothing was heard, so a real sample inside its span (start <= t < end)
    contradicts it and wins: the placeholder is cut back to ``t`` and the sample
    opens a segment there. Without this, a slow check that finishes just after a
    sweep, stamped just before it, would be dropped as stale and the target would
    stay UNKNOWN although it answered.

    Same-timestamp, different-status: under the parent-row lock, **last writer
    wins**. A status change with ``point_time == open_end`` still rotates
    (needed for half-open continuity at the boundary). A second concurrent
    transaction with the same timestamp and another status can therefore
    rotate again after the first. Conflicting statuses at an identical
    timestamp are not expected from a single checker; no status-rank
    tie-break is applied.
    """
    if open_status is None:
        if latest_closed_end is not None and point_time < latest_closed_end:
            return SegmentDecision("ignore_stale")
        return SegmentDecision("open_first")

    assert open_start is not None and open_end is not None

    if open_status == point_status:
        if point_time > open_end:
            return SegmentDecision("extend")
        if point_time == open_end:
            return SegmentDecision("merge_same_ts")
        return SegmentDecision("ignore_stale")

    # Different status: only rotate if the sample is at/after the latest
    # observation already on the open segment.
    if point_time < open_start:
        return SegmentDecision("ignore_stale")
    if point_time < open_end:
        if open_is_placeholder:
            return SegmentDecision("rotate", close_end_time=point_time)
        return SegmentDecision("ignore_stale")

    close_end = max(open_end, point_time)
    return SegmentDecision("rotate", close_end_time=close_end)


# Distinct bad values already reported, so a persistent misconfiguration logs once instead of on every ingest.
_reported_threshold_values: set[str] = set()


def _threshold_fallback(raw: object, why: str) -> float:
    key = repr(raw)
    if key not in _reported_threshold_values and len(_reported_threshold_values) < 16:
        _reported_threshold_values.add(key)
        log.warning(
            "scheduler.minutely_interval_threshold_seconds=%s is %s; using %ss",
            key,
            why,
            _DEFAULT_MINUTELY_INTERVAL_THRESHOLD_SECONDS,
        )
    return _DEFAULT_MINUTELY_INTERVAL_THRESHOLD_SECONDS


def _minutely_interval_threshold_seconds() -> float:
    """Live threshold from Settings → Scheduler (advanced).

    Write per-minute latency buckets only for targets whose check interval is
    strictly less than this value. 0 disables minutely statistics entirely.

    An unset value, or one that is not a finite number >= 0 (a boolean, NaN,
    infinity, text, a negative), falls back to the default. NaN and a stored
    ``true`` would otherwise silently disable minutely statistics. A bad
    value is logged once.
    """
    try:
        from app.core.runtime_settings import get_runtime_settings

        raw = get_runtime_settings().get(
            "scheduler.minutely_interval_threshold_seconds",
            _DEFAULT_MINUTELY_INTERVAL_THRESHOLD_SECONDS,
        )
    except Exception:
        return _threshold_fallback("<unreadable>", "unavailable")

    if raw is None:
        return _DEFAULT_MINUTELY_INTERVAL_THRESHOLD_SECONDS
    if isinstance(raw, bool):
        return _threshold_fallback(raw, "not a number")
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return _threshold_fallback(raw, "not a number")
    if not math.isfinite(val) or val < 0:
        return _threshold_fallback(raw, "not a finite number >= 0")
    return val


def _raw_point(
    status: int,
    check_time: datetime,
    message: str | None,
    response_time_ms: int | None,
) -> dict[str, Any]:
    return {
        "status": status,
        "time": check_time,
        "message": message,
        "latency_avg_ms": response_time_ms,
        "latency_max_ms": response_time_ms,
        "latency_min_ms": response_time_ms,
        "latency_last_ms": response_time_ms,
        "count": 1,
        "normal_count": 1 if status == Status.NORMAL.value else 0,
        "abnormal_count": 1 if status == Status.ABNORMAL.value else 0,
        "cd_count": 1 if status == Status.CHANGE_DETECTED.value else 0,
        "maintenance_count": 1 if status == Status.MAINTENANCE.value else 0,
        "paused_count": 1 if status == Status.PAUSED.value else 0,
    }


async def _latest_closed_end(
    session: AsyncSession, entity_id: int
) -> datetime | None:
    """End time of the chronologically latest segment when none is open."""
    stmt = (
        select(EntityStatusSegment.end_time)
        .where(EntityStatusSegment.entity_id == entity_id)
        .order_by(
            EntityStatusSegment.end_time.desc(),
            EntityStatusSegment.id.desc(),
        )
        .limit(1)
    )
    return (await session.execute(stmt)).scalar_one_or_none()


async def _extend_or_rotate_segment(
    session: AsyncSession, entity_id: int, point: dict[str, Any]
) -> None:
    # Lock the parent row first. Locking only the open segment cannot serialize
    # first-segment creation because an empty result locks no rows.
    entity_lock = (
        select(Entity.id)
        .where(Entity.id == entity_id)
        .with_for_update()
    )
    await session.execute(entity_lock)

    # No FOR UPDATE here: every writer (ingest, staleness sweep, schedule
    # transitions) takes the entity lock first, so this row cannot change under
    # us, and this must stay a SEPARATE statement from the lock: under READ
    # COMMITTED a statement that also locked would read the segment from the
    # snapshot taken before it waited for the lock, i.e. possibly stale.
    stmt = select(EntityStatusSegment).where(
        EntityStatusSegment.entity_id == entity_id,
        EntityStatusSegment.is_open.is_(True),
    )
    open_segment = (await session.execute(stmt)).scalar_one_or_none()
    point_time = point["time"]

    latest_closed_end = None
    if open_segment is None:
        latest_closed_end = await _latest_closed_end(session, entity_id)

    decision = decide_segment_mutation(
        open_status=None if open_segment is None else open_segment.status,
        open_start=None if open_segment is None else open_segment.start_time,
        open_end=None if open_segment is None else open_segment.end_time,
        point_status=point["status"],
        point_time=point_time,
        latest_closed_end=latest_closed_end,
        open_is_placeholder=(
            open_segment is not None
            and open_segment.status == Status.UNKNOWN.value
            and not open_segment.sample_count
        ),
    )

    if decision.action == "ignore_stale":
        log.debug(
            "Ignoring stale segment sample entity_id=%s status=%s point=%s "
            "open_status=%s open_end=%s latest_closed_end=%s",
            entity_id,
            point["status"],
            point_time,
            None if open_segment is None else open_segment.status,
            None if open_segment is None else open_segment.end_time,
            latest_closed_end,
        )
        return

    if decision.action in ("extend", "merge_same_ts"):
        assert open_segment is not None
        merged = merge_group([_segment_to_block(open_segment), point])
        if decision.action == "extend":
            open_segment.end_time = point_time
        open_segment.latency_avg_ms = merged.get("latency_avg_ms")
        open_segment.latency_max_ms = merged.get("latency_max_ms")
        open_segment.latency_min_ms = merged.get("latency_min_ms")
        open_segment.latency_last_ms = merged.get("latency_last_ms")
        open_segment.sample_count += 1
        if point.get("message"):
            open_segment.message = point["message"]
        return

    if decision.action == "rotate":
        assert open_segment is not None
        open_segment.is_open = False
        if decision.close_end_time is not None:
            open_segment.end_time = decision.close_end_time

    # open_first or after rotate
    new_segment = EntityStatusSegment(
        entity_id=entity_id,
        status=point["status"],
        start_time=point_time,
        end_time=point_time,
        event_time=point_time,
        message=point.get("message"),
        latency_avg_ms=point.get("latency_avg_ms"),
        latency_max_ms=point.get("latency_max_ms"),
        latency_min_ms=point.get("latency_min_ms"),
        latency_last_ms=point.get("latency_last_ms"),
        sample_count=1,
        is_open=True,
    )
    session.add(new_segment)


def _segment_to_block(segment: EntityStatusSegment) -> dict[str, Any]:
    return {
        "status": segment.status,
        "time": segment.end_time,
        "event_time": segment.event_time,
        "message": segment.message,
        "latency_avg_ms": segment.latency_avg_ms,
        "latency_max_ms": segment.latency_max_ms,
        "latency_min_ms": segment.latency_min_ms,
        "latency_last_ms": segment.latency_last_ms,
        "count": segment.sample_count,
    }


# Columns that make up a bucket's aggregate (everything except its key).
_BUCKET_COLUMNS = (
    "status",
    "event_time",
    "message",
    "count",
    "abnormal_count",
    "cd_count",
    "normal_count",
    "maintenance_count",
    "paused_count",
    "latency_avg_ms",
    "latency_max_ms",
    "latency_min_ms",
    "latency_last_ms",
)


def _bucket_start(point_time: datetime, granularity: Granularity) -> datetime:
    return datetime.fromtimestamp(
        bucket_floor(point_time.timestamp(), granularity), tz=timezone.utc
    )


def _bucket_to_block(row: Any) -> dict[str, Any]:
    """Aggregation block for a stored bucket. `row` is a RowMapping (read by key: a Row's `.count` is tuple.count)."""
    return {
        "status": row["status"],
        "time": row["bucket_start"],
        "event_time": row["event_time"],
        "message": row["message"],
        "latency_avg_ms": row["latency_avg_ms"],
        "latency_max_ms": row["latency_max_ms"],
        "latency_min_ms": row["latency_min_ms"],
        "latency_last_ms": row["latency_last_ms"],
        "count": row["count"],
        "abnormal_count": row["abnormal_count"],
        "cd_count": row["cd_count"],
        "normal_count": row["normal_count"],
        "maintenance_count": row["maintenance_count"],
        "paused_count": row["paused_count"],
    }


async def _load_existing_buckets(
    session: AsyncSession,
    entity_id: int,
    starts: dict[Granularity, datetime],
) -> dict[Granularity, Any]:
    """The current bucket of each granularity, in ONE round trip (UNION ALL), keyed by granularity."""
    selects = []
    for granularity, start in starts.items():
        table = _STAT_TABLES[granularity]
        selects.append(
            select(
                literal(granularity.name).label("granularity"),
                table.bucket_start.label("bucket_start"),
                *[getattr(table, name).label(name) for name in _BUCKET_COLUMNS],
            ).where(table.entity_id == entity_id, table.bucket_start == start)
        )
    query = selects[0] if len(selects) == 1 else union_all(*selects)
    rows = (await session.execute(query)).mappings().all()
    return {Granularity[row["granularity"]]: row for row in rows}


def _bucket_upsert(
    granularity: Granularity,
    entity_id: int,
    start: datetime,
    existing: Any,
    point: dict[str, Any],
):
    """INSERT ... ON CONFLICT DO UPDATE writing `existing` (if any) merged with `point`."""
    table = _STAT_TABLES[granularity]
    merged = merge_group([_bucket_to_block(existing), point] if existing is not None else [point])

    values = {"entity_id": entity_id, "bucket_start": start}
    for name in _BUCKET_COLUMNS:
        values[name] = merged[name] if name in ("status", "count") or name.endswith("_count") else merged.get(name)

    upsert = pg_insert(table).values(**values)
    return upsert.on_conflict_do_update(
        index_elements=[table.entity_id, table.bucket_start],
        set_={k: v for k, v in values.items() if k not in ("entity_id", "bucket_start")},
    )


async def _upsert_buckets(
    session: AsyncSession,
    entity_id: int,
    granularities: list[Granularity],
    point: dict[str, Any],
) -> None:
    """Merge `point` into the bucket of every granularity: one read and one write round trip in total.

    Read-merge-write is only safe because the caller holds the entity lock (see _extend_or_rotate_segment)
    until commit, so no other writer can touch these buckets in between.
    """
    starts = {g: _bucket_start(point["time"], g) for g in granularities}
    existing = await _load_existing_buckets(session, entity_id, starts)
    writes = [
        _bucket_upsert(g, entity_id, starts[g], existing.get(g), point).cte(f"upsert_{g.name.lower()}")
        for g in granularities
    ]
    # Data-modifying CTEs always run to completion, referenced or not.
    await session.execute(select(literal(1)).add_cte(*writes))


async def on_check_completed(
    session: AsyncSession,
    entity_id: int,
    interval_seconds: float | None,
    status: int,
    check_time: datetime,
    message: str | None = None,
    response_time_ms: int | None = None,
) -> None:
    """
    Call this right after inserting the corresponding `history` row, passing
    the same values used for that insert.

    Commits ``session`` on success. Segment updates ignore *stale* samples
    (check_time before the current timeline boundary) so late/out-of-order
    completions cannot rewrite the chronological status timeline or violate
    ``ix_segment_no_overlap``. Bucket aggregation still records every sample.
    """
    try:
        point = _raw_point(status, check_time, message, response_time_ms)

        await _extend_or_rotate_segment(session, entity_id, point)

        # Buckets intentionally include every observation, including samples
        # the segment path treats as stale. Segments are a chronological
        # status timeline; buckets are aggregate check statistics.
        granularities = [Granularity.HOUR, Granularity.DAY]
        effective_interval = interval_seconds if interval_seconds and interval_seconds > 0 else None
        threshold = _minutely_interval_threshold_seconds()
        if effective_interval is not None and threshold > 0 and effective_interval < threshold:
            granularities.insert(0, Granularity.MINUTE)

        await _upsert_buckets(session, entity_id, granularities, point)

        await session.commit()
    except Exception:
        try:
            await session.rollback()
        except Exception:
            log.exception(
                "on_check_completed rollback FAILED entity_id=%s", entity_id
            )
        log.exception("on_check_completed FAILED entity_id=%s", entity_id)
        raise
