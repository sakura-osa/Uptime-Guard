"""
Batch query path: fetch status blocks or latency series for MANY entities in
one round trip, for dashboard-style views that render several entities at
once (e.g. a status-bar grid, or a page with N latency charts).

Design goals:
  - One SQL query per table, not N queries (avoid N+1).
  - Same granularity-routing rules as the single-entity query paths
    (query_service.py / latency_query_service.py) -- this is not a
    different algorithm, just batched.
  - Results are grouped by entity_id in Python after a single fetch, so
    callers get back a dict keyed by entity_id ready to hand to
    compress_blocks() per entity.
  - A hard cap on how many entity_ids can be requested at once, so a
    caller mistake (e.g. "select all entities" with no limit) can't turn
    into an unbounded query.
  - Gap stitching (see gap_stitching.py) is applied once here, inside
    get_status_blocks_batch, so EVERY caller sees a stitched, gap-free
    timeline -- not just whichever endpoint happens to remember to call it.

Contract split (intentional, see get_status_blocks_batch vs
get_status_blocks_batch_by_timespan docstrings):
  - get_status_blocks_batch returns TRUE, UNCLIPPED overlap data -- a
    segment that started before the requested window is returned with its
    real start_time, because "this status has been active since X" is
    itself useful information some callers want (e.g. "how long has it
    been up"). Clipping that away here would destroy it for everyone.
  - get_status_blocks_batch_by_timespan additionally clips every block's
    displayed start_time/time to the requested window, because ITS whole
    purpose is producing a clean, render-ready N-hour dashboard timeline
    where the first/last block must not visually bleed outside the
    requested span.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.db.models import Entity
from app.db.models.stats import EntityStatusSegment, StatDaily, StatHourly, StatMinutely

from .aggregation import Granularity, compress_blocks
from .gap_stitching import stitch_and_flag_gaps

log = get_logger(__name__)

cfg = get_runtime_settings()
TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))

MAX_BATCH_ENTITIES = 200

TIMESPAN_HOURS_CONFIG_KEY = "scheduler.timespan_hours"
MAX_BLOCKS_CONFIG_KEY = "scheduler.max_blocks"
DEFAULT_TIMESPAN_HOURS = 12
DEFAULT_MAX_BLOCKS = 144

RECENT_WINDOW = timedelta(days=7)  # same threshold as query_service.py

_STAT_TABLES = {
    Granularity.MINUTE: StatMinutely,
    Granularity.HOUR: StatHourly,
    Granularity.DAY: StatDaily,
}


def _resolve_dashboard_window(
    timespan: float | None,
    max_blocks: int | None,
) -> tuple[datetime, datetime, int]:
    # Re-fetch settings on every call (not the module-level `cfg`) so a
    # live config change takes effect on the next request without a
    # service restart.
    cfg = get_runtime_settings()

    if timespan is None:
        timespan = cfg.get(TIMESPAN_HOURS_CONFIG_KEY, DEFAULT_TIMESPAN_HOURS)

    if max_blocks is None:
        max_blocks = cfg.get(MAX_BLOCKS_CONFIG_KEY, DEFAULT_MAX_BLOCKS)

    timespan = float(timespan)
    max_blocks = int(max_blocks)

    if timespan <= 0:
        raise ValueError("timespan must be greater than 0")

    if max_blocks <= 0:
        raise ValueError("max_blocks must be greater than 0")

    end_time = datetime.now(TZ)
    start_time = end_time - timedelta(hours=timespan)

    return start_time, end_time, max_blocks


def _pick_status_granularity(window: timedelta) -> Granularity:
    if window <= timedelta(days=30):
        return Granularity.HOUR
    return Granularity.DAY


def _segment_to_block(segment: EntityStatusSegment) -> dict[str, Any]:
    return {
        "status": segment.status,
        "start_time": segment.start_time,
        "time": segment.end_time,
        "event_time": segment.event_time,
        "message": segment.message,
        "latency_avg_ms": segment.latency_avg_ms,
        "latency_max_ms": segment.latency_max_ms,
        "latency_min_ms": segment.latency_min_ms,
        "latency_last_ms": segment.latency_last_ms,
        "count": segment.sample_count,
    }


def _bucket_to_block(row) -> dict[str, Any]:
    return {
        "status": row.status,
        "start_time": row.bucket_start,
        "time": row.bucket_start,
        "event_time": row.event_time,
        "message": row.message,
        "count": row.count,
        "abnormal_count": row.abnormal_count,
        "cd_count": row.cd_count,
        "normal_count": row.normal_count,
        "latency_avg_ms": row.latency_avg_ms,
        "latency_max_ms": row.latency_max_ms,
        "latency_min_ms": row.latency_min_ms,
        "latency_last_ms": row.latency_last_ms,
    }


def _validate_batch_size(entity_ids: list[int]) -> None:
    if len(entity_ids) > MAX_BATCH_ENTITIES:
        raise ValueError(
            f"Batch query requested {len(entity_ids)} entities, "
            f"exceeds cap of {MAX_BATCH_ENTITIES}. Split into multiple calls."
        )


async def _fetch_intervals(session: AsyncSession, entity_ids: list[int]) -> dict[int, float | None]:
    """
    One batched query for Entity.interval across the whole requested id
    list -- needed by gap stitching (each entity's staleness threshold is
    derived from its own interval, never a global constant). Avoids N+1:
    a single query regardless of how many entities were requested.
    """
    stmt = select(Entity.id, Entity.interval).where(Entity.id.in_(entity_ids))
    rows = (await session.execute(stmt)).all()
    return {row.id: row.interval for row in rows}


async def get_status_blocks_batch(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
) -> dict[int, list[dict[str, Any]]]:
    """
    Batched version of query_service.get_status_blocks. Returns
    {entity_id: [blocks...]} -- entities with no data in range map to an
    empty list, not a missing key, so callers can safely iterate their full
    requested id list without a membership check.

    Gap stitching is applied here (not left to callers): small inter-check
    gaps around a status transition are stitched into a continuous
    timeline; gaps exceeding this entity's own staleness threshold are
    synthesized as a display-only UNKNOWN block. See gap_stitching.py.

    NOT clipped to [start_time, end_time]: segments are fetched with an
    OVERLAP query on purpose. A segment that started before start_time but
    is still open at start_time is exactly what tells us the status at the
    very beginning of the requested window -- and its true start_time (how
    long this status has actually been active) is meaningful information
    in its own right. Callers that need a strictly windowed, render-ready
    timeline should use get_status_blocks_batch_by_timespan instead, which
    clips on top of this.
    """
    _validate_batch_size(entity_ids)
    if not entity_ids:
        return {}

    now = datetime.now(end_time.tzinfo) if end_time.tzinfo else datetime.now()
    recent_cutoff = now - RECENT_WINDOW

    result: dict[int, list[dict[str, Any]]] = {eid: [] for eid in entity_ids}

    # Recent portion: one query against entity_status_segment for ALL
    # requested entities, using entity_id IN (...) instead of N queries.
    if end_time > recent_cutoff:
        seg_start = max(start_time, recent_cutoff)
        stmt = (
            select(EntityStatusSegment)
            .where(
                EntityStatusSegment.entity_id.in_(entity_ids),
                EntityStatusSegment.end_time >= seg_start,
                EntityStatusSegment.start_time <= end_time,
            )
            .order_by(EntityStatusSegment.entity_id.asc(), EntityStatusSegment.start_time.asc())
        )
        for row in (await session.execute(stmt)).scalars().all():
            result[row.entity_id].append(_segment_to_block(row))

    # Older portion: one query against the appropriate stat_* table for ALL
    # requested entities.
    if start_time < recent_cutoff:
        stat_end = min(end_time, recent_cutoff)
        granularity = _pick_status_granularity(stat_end - start_time)
        table = _STAT_TABLES[granularity]
        stmt = (
            select(table)
            .where(
                table.entity_id.in_(entity_ids),
                table.bucket_start >= start_time,
                table.bucket_start <= stat_end,
            )
            .order_by(table.entity_id.asc(), table.bucket_start.asc())
        )
        older: dict[int, list[dict[str, Any]]] = defaultdict(list)
        for row in (await session.execute(stmt)).scalars().all():
            older[row.entity_id].append(_bucket_to_block(row))
        # Older blocks must come BEFORE recent segment blocks in each
        # entity's list (chronological order matters for compress_blocks'
        # trailing-run protection).
        for eid in entity_ids:
            if older[eid]:
                result[eid] = older[eid] + result[eid]

    # Gap stitching -- needs each entity's own interval for its staleness
    # threshold. One batched query, not one per entity.
    intervals = await _fetch_intervals(session, entity_ids)
    for eid in entity_ids:
        if result[eid]:
            result[eid] = stitch_and_flag_gaps(result[eid], intervals.get(eid))

    return result


def _latency_columns(table) -> tuple:
    """The columns of a stat row that a latency series needs.

    Selecting these instead of the whole entity keeps the ORM from building an object (and loading the `message`
    text) for every one of the tens of thousands of rows a dashboard poll reads.
    """
    return (
        table.entity_id,
        table.bucket_start,
        table.status,
        table.latency_avg_ms,
        table.latency_max_ms,
        table.latency_min_ms,
        table.latency_last_ms,
        table.count,
    )


def _collect_latency_rows(result: dict[int, list[dict[str, Any]]], rows) -> None:
    """Append rows selected with _latency_columns() to `result`, keyed by entity.

    Unpacked positionally: a Row is a tuple, so `row.count` would be tuple.count(), not the column.
    """
    for entity_id, bucket_start, status, avg_ms, max_ms, min_ms, last_ms, count in rows:
        result[entity_id].append(
            {
                "bucket_start": bucket_start,
                "status": status,
                "latency_avg_ms": avg_ms,
                "latency_max_ms": max_ms,
                "latency_min_ms": min_ms,
                "latency_last_ms": last_ms,
                "count": count,
            }
        )


async def get_latency_series_batch(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
) -> dict[int, list[dict[str, Any]]]:
    """
    Batched version of latency_query_service.get_latency_series. Same
    granularity-selection rule (window-based), applied once and reused
    across all requested entities in a single query -- callers with mixed
    high/low-frequency entities still get one query per granularity level,
    not one per entity.

    Deliberately NOT gap-stitched: a missing stat_minutely/hourly bucket
    for a low-frequency entity is normal (no check happened in that
    window), not a data-completeness problem the way a status-timeline gap
    is. Rendering sparse latency points is a frontend chart concern, not
    something the backend needs to backfill.

    Also does NOT need window clipping, unlike the status path: this query
    filters on bucket_start (a single point in time, not an interval) with
    a plain `>= start_time AND <= end_time` range, so every returned row
    is already strictly inside the requested window by construction --
    there is no equivalent to a segment "starting before the window" here.
    """
    _validate_batch_size(entity_ids)
    if not entity_ids:
        return {}

    window = end_time - start_time
    if window <= timedelta(days=2):
        granularity = Granularity.MINUTE
    elif window <= timedelta(days=60):
        granularity = Granularity.HOUR
    else:
        granularity = Granularity.DAY

    table = _STAT_TABLES[granularity]
    stmt = (
        select(*_latency_columns(table))
        .where(
            table.entity_id.in_(entity_ids),
            table.bucket_start >= start_time,
            table.bucket_start <= end_time,
        )
        .order_by(table.entity_id.asc(), table.bucket_start.asc())
    )
    result: dict[int, list[dict[str, Any]]] = {eid: [] for eid in entity_ids}
    _collect_latency_rows(result, (await session.execute(stmt)).all())

    # Low-frequency entities with no minutely rows: retry those specific
    # entity_ids at hourly granularity, in one follow-up query rather than
    # falling back per-entity in a loop.
    if granularity == Granularity.MINUTE:
        empty_ids = [eid for eid, rows in result.items() if not rows]
        if empty_ids:
            stmt = (
                select(*_latency_columns(StatHourly))
                .where(
                    StatHourly.entity_id.in_(empty_ids),
                    StatHourly.bucket_start >= start_time,
                    StatHourly.bucket_start <= end_time,
                )
                .order_by(StatHourly.entity_id.asc(), StatHourly.bucket_start.asc())
            )
            _collect_latency_rows(result, (await session.execute(stmt)).all())

    return result


def _latency_row_to_mergeable(row: dict[str, Any]) -> dict[str, Any]:
    """
    merge_group/compress_blocks expect "time"/"start_time" keys; latency
    rows are keyed by "bucket_start" instead. Adapt without losing the
    original field (kept alongside, harmless extra key for merge_group).
    """
    return {**row, "start_time": row["bucket_start"], "time": row["bucket_start"]}


def _mergeable_to_latency_row(block: dict[str, Any]) -> dict[str, Any]:
    return {
        "bucket_start": block.get("time") or block.get("start_time"),
        "status": block.get("status"),
        "latency_avg_ms": block.get("latency_avg_ms"),
        "latency_max_ms": block.get("latency_max_ms"),
        "latency_min_ms": block.get("latency_min_ms"),
        "latency_last_ms": block.get("latency_last_ms"),
        "count": block.get("count"),
    }


def _clip_blocks_to_window(
    blocks: list[dict[str, Any]],
    start_time: datetime,
    end_time: datetime,
) -> list[dict[str, Any]]:
    """
    Clip blocks to the requested display window. Blocks overlapping the
    window are retained, but their visible start_time/time is clamped to
    [start_time, end_time]. Does not infer or create UNKNOWN blocks (gap
    stitching already handled that upstream, inside get_status_blocks_batch).

    Deliberately does NOT try to normalize naive datetimes -- segment/bucket
    timestamps come from TIMESTAMPTZ columns and should always be
    tz-aware. If a naive value ever reaches here, comparing it against
    start_time/end_time raises TypeError immediately, which is the correct
    behavior: it means something upstream silently dropped tzinfo, and
    that bug should surface loudly rather than be papered over by guessing
    a timezone (guessing wrong would corrupt the displayed time instead of
    just crashing).

    Known limitation: count/latency_* fields still reflect the FULL
    original segment/bucket, including any portion outside the window --
    they are not prorated to the clipped sub-range. Acceptable for
    status-bar/uptime-percentage rendering; flag if a consumer ever needs
    exact per-window sample counts.
    """
    result: list[dict[str, Any]] = []

    for block in blocks:
        block_start = block.get("start_time")
        block_end = block.get("time")

        if not isinstance(block_start, datetime):
            log.warning("Dropping block with missing/invalid start_time: %r", block)
            continue
        if not isinstance(block_end, datetime):
            block_end = block_start

        if block_end <= start_time or block_start >= end_time:
            continue  # no overlap with the requested window

        clipped = dict(block)
        if block_start < start_time:
            clipped["start_time"] = start_time
        if block_end > end_time:
            clipped["time"] = end_time

        result.append(clipped)

    return result


async def get_status_blocks_batch_by_timespan(
    session: AsyncSession,
    entity_ids: list[int],
    timespan: float | None = None,
    max_blocks: int | None = None,
) -> dict[int, list[dict[str, Any]]]:
    """
    Dashboard convenience wrapper: resolve [start_time, end_time] from
    `timespan` hours (falling back to scheduler.timespan_hours), fetch
    stitched status blocks, clip every block's displayed range to the
    requested window, THEN compress down to `max_blocks` (falling back to
    scheduler.max_blocks).

    Clipping happens BEFORE compression, not after: compress_blocks/
    merge_group only reads/passes through start_time and time (grouping
    and trailing-run protection are entirely status/count driven), so the
    grouping result is identical either way -- clipping first is simply
    less code and avoids having to walk the already-merged output a second
    time.
    """
    start_time, end_time, resolved_max_blocks = _resolve_dashboard_window(
        timespan,
        max_blocks,
    )

    log.debug(
        "status_blocks_batch_by_timespan start_time=%s end_time=%s timespan=%s max_blocks=%s",
        start_time,
        end_time,
        timespan,
        resolved_max_blocks,
    )

    result = await get_status_blocks_batch(
        session=session,
        entity_ids=entity_ids,
        start_time=start_time,
        end_time=end_time,
    )

    compressed: dict[int, list[dict[str, Any]]] = {}
    for entity_id, blocks in result.items():
        clipped = _clip_blocks_to_window(blocks, start_time, end_time)
        compressed[entity_id] = compress_blocks(clipped, max_blocks=resolved_max_blocks)

    return compressed


async def get_latency_series_batch_by_timespan(
    session: AsyncSession,
    entity_ids: list[int],
    timespan: float | None = None,
    max_blocks: int | None = None,
) -> dict[int, list[dict[str, Any]]]:
    """
    Fetch and compress latency series for multiple entities.

    ``timespan`` is measured in hours. If omitted, the value is read from
    ``scheduler.timespan_hours``.

    ``max_blocks`` controls per-entity downsampling. If omitted, the value
    is read from ``scheduler.max_blocks``.

    No window clipping needed here -- see get_latency_series_batch's
    docstring for why.
    """
    start_time, end_time, resolved_max_blocks = _resolve_dashboard_window(
        timespan,
        max_blocks,
    )

    result = await get_latency_series_batch(
        session=session,
        entity_ids=entity_ids,
        start_time=start_time,
        end_time=end_time,
    )

    return {
        entity_id: [
            _mergeable_to_latency_row(block)
            for block in compress_blocks(
                [_latency_row_to_mergeable(row) for row in rows],
                max_blocks=resolved_max_blocks,
            )
        ]
        for entity_id, rows in result.items()
    }