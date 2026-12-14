"""
Historical reporting queries: availability (uptime %) and long-range
latency trends, for the Reports module (see api/v1/stats.py's
/availability/batch and /latency/history/batch endpoints).

Distinct from latency_query_service.py's batch functions, which serve the
live dashboard's recent-window views (minute/hour/day granularity,
auto-picked by window size). This module serves the Reports page, which:
  - lets the user explicitly choose minute/hour/day/month/year granularity
    instead of having it auto-picked from the window size,
  - routinely queries much longer windows (up to stat_daily's retention,
    ~3 years by default -- see tasks/stat_cleanup.py), and
  - needs month/year buckets, which don't exist as physical tables.

Month/year buckets are NOT computed with a hand-rolled SQL aggregation.
aggregation.py's merge_group() already IS "collapse a window of buckets
into one merged bucket" -- its own docstring gives
`merge_group([60 minutely_buckets]) -> roll up to hourly` as a use case,
which is exactly what rolling ~30 daily buckets up to one monthly bucket
is, just a different multiplier. Reusing it here means month/year buckets
get the same tested status-priority tie-breaking and weighted-latency
math as every other rollup in the system (see merge_group's associativity
docstring and test_aggregation.py::test_associativity), instead of a
second, independently-maintained aggregation formula that could drift
from it.

Status priority / latency-skip sets are shared with aggregation.py, and
batch-size validation is shared with latency_query_service.py, on
purpose -- see aggregation.py's docstring on why front/back and
different call sites must not drift, and to avoid two independently
maintained copies of the same cap/error message.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from datetime import datetime
from enum import Enum
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.stat_change_event import StatChangeEvent
from app.db.models.stats import EntityStatusSegment, StatDaily, StatHourly, StatMinutely
from app.enums.status_type import Status
from app.services.aggregation import merge_group
from app.services.latency_query_service import _validate_batch_size


class ReportGranularity(str, Enum):
    MINUTE = "minute"
    HOUR = "hour"
    DAY = "day"
    MONTH = "month"
    YEAR = "year"


# minute/hour/day read the matching physical table directly; month/year are
# rolled up from stat_daily via merge_group (see _fetch_rolled_up).
_DIRECT_TABLES = {
    ReportGranularity.MINUTE: StatMinutely,
    ReportGranularity.HOUR: StatHourly,
    ReportGranularity.DAY: StatDaily,
}

# How to key each daily row into its month/year rollup group.
_PERIOD_KEY = {
    ReportGranularity.MONTH: lambda dt: (dt.year, dt.month),
    ReportGranularity.YEAR: lambda dt: (dt.year,),
}


def _period_start(granularity: ReportGranularity, dt: datetime) -> datetime:
    if granularity == ReportGranularity.MONTH:
        return dt.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return dt.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)


def _row_to_merge_input(row) -> dict[str, Any]:
    """Adapt a StatHourly/StatDaily ORM row into the generic dict shape
    merge_group() expects (see aggregation.py's merge_group docstring:
    "deliberately input-agnostic ... {status, count/weight, time,
    latency_*, message}")."""
    return {
        "status": row.status,
        "time": row.bucket_start,
        "event_time": row.event_time,
        "message": row.message,
        "count": row.count,
        "abnormal_count": row.abnormal_count,
        "cd_count": row.cd_count,
        "normal_count": row.normal_count,
        "maintenance_count": row.maintenance_count,
        "paused_count": row.paused_count,
        "latency_avg_ms": row.latency_avg_ms,
        "latency_max_ms": row.latency_max_ms,
        "latency_min_ms": row.latency_min_ms,
        "latency_last_ms": row.latency_last_ms,
    }


async def _fetch_direct(
    session: AsyncSession,
    table,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
) -> list[Any]:
    stmt = (
        select(table)
        .where(
            table.entity_id.in_(entity_ids),
            table.bucket_start >= start_time,
            table.bucket_start < end_time,
        )
        .order_by(table.entity_id.asc(), table.bucket_start.asc())
    )
    return (await session.execute(stmt)).scalars().all()


async def _fetch_rolled_up(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
    granularity: ReportGranularity,
) -> dict[int, list[dict[str, Any]]]:
    """
    Month/year buckets, rolled up from stat_daily via merge_group() (see
    module docstring for why this isn't a separate SQL aggregation).

    Returns {entity_id: [merged_dict, ...]}, each merged_dict already in
    merge_group()'s OUTPUT shape (status/count/abnormal_count/cd_count/
    normal_count/latency_avg_ms/latency_max_ms/latency_min_ms/
    latency_last_ms/time), plus a "bucket_start" key set to the period's start (not merge_group's
    own "time", which is the last constituent day's timestamp -- a report
    row should be labeled by the period it represents, e.g. "January",
    not by whichever day happened to be last).
    """
    raw_rows = await _fetch_direct(session, StatDaily, entity_ids, start_time, end_time)

    # entity_id -> period_key -> [row, row, ...], preserving bucket_start order
    grouped: dict[int, dict[tuple, list]] = defaultdict(lambda: defaultdict(list))
    key_fn = _PERIOD_KEY[granularity]
    for row in raw_rows:
        grouped[row.entity_id][key_fn(row.bucket_start)].append(row)

    result: dict[int, list[dict[str, Any]]] = {}
    for entity_id, periods in grouped.items():
        merged_rows = []
        for period_key in sorted(periods.keys()):
            rows = periods[period_key]
            merged = merge_group([_row_to_merge_input(r) for r in rows])
            merged["bucket_start"] = _period_start(granularity, rows[0].bucket_start)
            merged_rows.append(merged)
        result[entity_id] = merged_rows

    return result


DEFAULT_SEGMENT_STATUSES: tuple[int, ...] = (
    Status.ABNORMAL.value,
    Status.MAINTENANCE.value,
    Status.PAUSED.value,
)


async def get_status_segments_batch(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
    statuses: Sequence[int] | None = None,
) -> dict[int, list[dict[str, Any]]]:
    """
    Return precise status intervals for the Reports charts and summaries.

    Stat buckets intentionally contain counters rather than the exact
    intra-bucket position of a status. The event-driven segment table keeps
    that information, so the Reports charts can show where an Abnormal,
    Maintenance or Paused period actually happened instead of stacking its
    whole count at one side of a day/month/year bucket.

    Abnormal is included by default because a counter alone cannot answer
    "how long was it actually down" or "how long was the worst outage" --
    a count times the current interval is only an estimate, and silently
    wrong for any entity whose interval has ever changed. The segment rows
    carry the real boundaries, so the caller can compute true downtime.

    Note the retention asymmetry this creates, which callers are expected to
    surface rather than paper over: entity_status_segment is pruned on its
    own (shorter) schedule than stat_daily -- see tasks/stat_cleanup.py's
    CLEANUP_CONFIG and the /stats/retention endpoint that exposes both. For
    a report window reaching further back than segment retention, the stat
    counters still cover the whole window while segments only cover its
    recent tail.

    `statuses` narrows which statuses are returned; None means
    DEFAULT_SEGMENT_STATUSES. An empty sequence returns empty lists (an
    explicit "nothing", never silently reinterpreted as "everything").

    Returned intervals are CLIPPED to [start_time, end_time): a segment
    overlapping the window edge is reported with the window's boundary, so
    durations summed by the caller describe time inside the requested
    window only.
    """
    _validate_batch_size(entity_ids)
    if not entity_ids:
        return {}

    wanted = DEFAULT_SEGMENT_STATUSES if statuses is None else tuple(statuses)
    result: dict[int, list[dict[str, Any]]] = {eid: [] for eid in entity_ids}
    if not wanted:
        return result

    rows = (
        (
            await session.execute(
                select(EntityStatusSegment)
                .where(
                    EntityStatusSegment.entity_id.in_(entity_ids),
                    EntityStatusSegment.status.in_(wanted),
                    EntityStatusSegment.start_time < end_time,
                    EntityStatusSegment.end_time > start_time,
                )
                .order_by(EntityStatusSegment.entity_id.asc(), EntityStatusSegment.start_time.asc())
            )
        )
        .scalars()
        .all()
    )

    for row in rows:
        start = max(row.start_time, start_time)
        end = min(row.end_time, end_time)
        if end < start:
            continue
        result[row.entity_id].append(
            {
                "status": row.status,
                "start_time": start,
                "end_time": end,
                "message": row.message,
                # Whether this segment is still running. An open Abnormal
                # segment is an ONGOING outage, which the report labels
                # differently from a finished one -- and whose end_time is
                # merely "as of now", not a real recovery time.
                "is_open": row.is_open,
                "sample_count": row.sample_count,
            }
        )

    return result


async def get_change_history_batch(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
) -> dict[int, list[dict[str, Any]]]:
    """
    Return durable Change Detection events for the Reports change-history tab.

    Change events are stored separately from short-lived history and follow the
    longest existing stats retention policy.
    """
    _validate_batch_size(entity_ids)
    if not entity_ids:
        return {}

    rows = (
        (
            await session.execute(
                select(StatChangeEvent)
                .where(
                    StatChangeEvent.entity_id.in_(entity_ids),
                    StatChangeEvent.occurred_at >= start_time,
                    StatChangeEvent.occurred_at < end_time,
                )
                .order_by(
                    StatChangeEvent.entity_id.asc(),
                    StatChangeEvent.occurred_at.asc(),
                    StatChangeEvent.id.asc(),
                )
            )
        )
        .scalars()
        .all()
    )

    result: dict[int, list[dict[str, Any]]] = {eid: [] for eid in entity_ids}
    for row in rows:
        result[row.entity_id].append(
            {
                "check_time": row.occurred_at,
                "change_key": row.current_key,
                "previous_key": row.previous_key,
                "change_method": row.change_method,
                "message": row.message,
            }
        )

    return result


async def get_availability_series_batch(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
    granularity: ReportGranularity,
) -> dict[int, list[dict[str, Any]]]:
    """
    Uptime % per bucket, batched across entities.

    Availability follows the same status-selection semantics as the
    frontend dataService.calcUptime(): only NORMAL and ABNORMAL samples
    participate in the uptime denominator, and NORMAL samples are the
    successful portion. PAUSED/MAINTENANCE/MUTED/DND/UNKNOWN and
    CHANGE_DETECTED are excluded. A bucket with no NORMAL/ABNORMAL samples
    returns uptime_pct=None rather than fabricating 0%/100%.

    The bucket's representative status MUST NOT be used to decide whether
    availability exists. Hour/day rows can contain mixed statuses, and
    merge_group() deliberately stores a priority-picked representative
    status. That status is useful for display/annotation, but it does not
    describe every sample in the bucket.
    """
    _validate_batch_size(entity_ids)
    if not entity_ids:
        return {}

    result: dict[int, list[dict[str, Any]]] = {eid: [] for eid in entity_ids}

    def to_report_row(
        bucket_start,
        count,
        normal_count,
        abnormal_count,
        cd_count,
        maintenance_count,
        paused_count,
    ):
        # Keep availability semantics aligned with dataService.calcUptime():
        # only NORMAL and ABNORMAL samples participate in the denominator.
        # The bucket's representative status is intentionally ignored here
        # because a bucket may contain mixed statuses (e.g. NORMAL + PAUSED).
        included_count = normal_count + abnormal_count
        uptime_pct = (
            None if included_count <= 0 else round(100.0 * normal_count / included_count, 2)
        )
        return {
            "bucket_start": bucket_start,
            "count": count,
            "normal_count": normal_count,
            "abnormal_count": abnormal_count,
            "cd_count": cd_count,
            "maintenance_count": maintenance_count,
            "paused_count": paused_count,
            "uptime_pct": uptime_pct,
        }

    if granularity in _DIRECT_TABLES:
        table = _DIRECT_TABLES[granularity]
        rows = await _fetch_direct(session, table, entity_ids, start_time, end_time)
        for row in rows:
            result[row.entity_id].append(
                to_report_row(
                    row.bucket_start,
                    row.count,
                    row.normal_count,
                    row.abnormal_count,
                    row.cd_count,
                    row.maintenance_count,
                    row.paused_count,
                )
            )
    else:
        rolled_up = await _fetch_rolled_up(session, entity_ids, start_time, end_time, granularity)
        for entity_id, merged_rows in rolled_up.items():
            for m in merged_rows:
                result[entity_id].append(
                    to_report_row(
                        m["bucket_start"],
                        m["count"],
                        m["normal_count"],
                        m["abnormal_count"],
                        m["cd_count"],
                        m["maintenance_count"],
                        m["paused_count"],
                    )
                )

    return result


async def get_latency_history_series_batch(
    session: AsyncSession,
    entity_ids: list[int],
    start_time: datetime,
    end_time: datetime,
    granularity: ReportGranularity,
) -> dict[int, list[dict[str, Any]]]:
    """
    Long-range latency series (avg/min/max/last per bucket), batched across
    entities, at an explicitly chosen minute/hour/day/month/year granularity --
    unlike latency_query_service.get_latency_series_batch, which
    auto-picks minute/hour/day from the window size for the live
    dashboard's recent view.
    """
    _validate_batch_size(entity_ids)
    if not entity_ids:
        return {}

    result: dict[int, list[dict[str, Any]]] = {eid: [] for eid in entity_ids}

    if granularity in _DIRECT_TABLES:
        table = _DIRECT_TABLES[granularity]
        rows = await _fetch_direct(session, table, entity_ids, start_time, end_time)
        for row in rows:
            eligible_count = row.count - row.maintenance_count - row.paused_count
            if eligible_count <= 0 and row.maintenance_count <= 0 and row.paused_count <= 0:
                continue
            result[row.entity_id].append(
                {
                    "bucket_start": row.bucket_start,
                    "status": row.status,
                    "latency_avg_ms": row.latency_avg_ms,
                    "latency_max_ms": row.latency_max_ms,
                    "latency_min_ms": row.latency_min_ms,
                    "latency_last_ms": row.latency_last_ms,
                    "count": row.count,
                    "maintenance_count": row.maintenance_count,
                    "paused_count": row.paused_count,
                }
            )
    else:
        rolled_up = await _fetch_rolled_up(session, entity_ids, start_time, end_time, granularity)
        for entity_id, merged_rows in rolled_up.items():
            for m in merged_rows:
                # Keep status-only Maintenance / Paused buckets so the
                # latency timeline can show why no latency sample exists.
                if (
                    "latency_avg_ms" not in m
                    and m["maintenance_count"] <= 0
                    and m["paused_count"] <= 0
                ):
                    continue
                result[entity_id].append(
                    {
                        "bucket_start": m["bucket_start"],
                        "status": m["status"],
                        "latency_avg_ms": m["latency_avg_ms"],
                        "latency_max_ms": m["latency_max_ms"],
                        "latency_min_ms": m["latency_min_ms"],
                        "latency_last_ms": m["latency_last_ms"],
                        "count": m["count"],
                        "maintenance_count": m["maintenance_count"],
                        "paused_count": m["paused_count"],
                    }
                )

    return result
