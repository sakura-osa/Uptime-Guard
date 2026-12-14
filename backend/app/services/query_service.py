"""
Query path, adapted to the real schema: entity_id instead of target_id,
entity_status_segment / stat_minutely / stat_hourly / stat_daily under the
uptime_monitor schema. Routes between the segment table (recent, exact) and
the stat_* tables (older ranges, pre-aggregated).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.aggregation import Granularity
from app.models import EntityStatusSegment, StatDaily, StatHourly, StatMinutely

RECENT_WINDOW = timedelta(days=7)


def _segment_to_block(segment: EntityStatusSegment) -> dict[str, Any]:
    return {
        "status": segment.status,
        "start_time": segment.start_time,
        "time": segment.end_time,
        "event_time": segment.event_time,
        "message": segment.message,
        "latency_avg_ms": segment.latency_avg_ms,
        "latency_max_ms": segment.latency_max_ms,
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
        "latency_last_ms": row.latency_last_ms,
    }


def _pick_granularity(window: timedelta) -> Granularity:
    if window <= timedelta(days=30):
        return Granularity.HOUR
    return Granularity.DAY


_STAT_TABLES = {
    Granularity.MINUTE: StatMinutely,
    Granularity.HOUR: StatHourly,
    Granularity.DAY: StatDaily,
}


async def get_status_blocks(
    session: AsyncSession,
    entity_id: int,
    start_time: datetime,
    end_time: datetime,
) -> list[dict[str, Any]]:
    """
    Returns blocks covering [start_time, end_time] for `entity_id`, ready to
    be passed into aggregation.compress_blocks() for final screen-width-aware
    rendering.
    """
    now = datetime.now(timezone.utc)
    recent_cutoff = now - RECENT_WINDOW

    if start_time >= recent_cutoff:
        return await _query_segments(session, entity_id, start_time, end_time)

    if end_time <= recent_cutoff:
        granularity = _pick_granularity(end_time - start_time)
        return await _query_stat_bucket(session, granularity, entity_id, start_time, end_time)

    older = await _query_stat_bucket(
        session,
        _pick_granularity(recent_cutoff - start_time),
        entity_id,
        start_time,
        recent_cutoff,
    )
    recent = await _query_segments(session, entity_id, recent_cutoff, end_time)
    return older + recent


async def _query_segments(
    session: AsyncSession, entity_id: int, start_time: datetime, end_time: datetime
) -> list[dict[str, Any]]:
    stmt = (
        select(EntityStatusSegment)
        .where(
            EntityStatusSegment.entity_id == entity_id,
            EntityStatusSegment.end_time >= start_time,
            EntityStatusSegment.start_time <= end_time,
        )
        .order_by(EntityStatusSegment.start_time.asc())
    )
    rows = (await session.execute(stmt)).scalars().all()
    return [_segment_to_block(r) for r in rows]


async def _query_stat_bucket(
    session: AsyncSession,
    granularity: Granularity,
    entity_id: int,
    start_time: datetime,
    end_time: datetime,
) -> list[dict[str, Any]]:
    table = _STAT_TABLES[granularity]
    stmt = (
        select(table)
        .where(
            table.entity_id == entity_id,
            table.bucket_start >= start_time,
            table.bucket_start <= end_time,
        )
        .order_by(table.bucket_start.asc())
    )
    rows = (await session.execute(stmt)).scalars().all()
    return [_bucket_to_block(r) for r in rows]
