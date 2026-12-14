from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.db.database import get_read_db
from app.services.aggregation import compress_blocks
from app.services.latency_query_service import (
    get_latency_series_batch,
    get_latency_series_batch_by_timespan,
    get_status_blocks_batch,
    get_status_blocks_batch_by_timespan,
)
from app.tasks.stat_cleanup import CLEANUP_CONFIG
from app.services.stats_report_service import (
    ReportGranularity,
    get_availability_series_batch,
    get_change_history_batch,
    get_latency_history_series_batch,
    get_status_segments_batch,
)

log = get_logger(__name__)

cfg = get_runtime_settings()

MAX_BLOCKS_BACKEND_KEY = "scheduler.max_blocks"
max_blocks_backend = cfg.get(MAX_BLOCKS_BACKEND_KEY, 76)

router = APIRouter()


def _parse_entity_ids(entity_ids: str) -> list[int]:
    try:
        ids = [int(x.strip()) for x in entity_ids.split(",") if x.strip()]
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail="entity_ids must be a comma-separated list of integers",
        )

    if not ids:
        raise HTTPException(
            status_code=400,
            detail="entity_ids must not be empty",
        )

    return ids


def _parse_statuses(statuses: str | None) -> list[int] | None:
    """
    None (param omitted) means "service default set". An explicitly empty
    string is NOT treated as omitted -- it means "no statuses", and is
    rejected rather than silently widened back to the default.
    """
    if statuses is None:
        return None
    try:
        parsed = [int(x.strip()) for x in statuses.split(",") if x.strip()]
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail="statuses must be a comma-separated list of integers",
        )
    if not parsed:
        raise HTTPException(
            status_code=400,
            detail="statuses must not be empty; omit the parameter for the default set",
        )
    return parsed


@router.get("/batch")
async def get_status_blocks_batch_endpoint(
    entity_ids: str,
    start_time: datetime,
    end_time: datetime,
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)

    blocks_by_entity = await get_status_blocks_batch(
        db,
        ids,
        start_time,
        end_time,
    )

    log.debug(f"max_blocks_backend = {max_blocks_backend}")
    return {
        eid: compress_blocks(
            blocks,
            max_blocks=max_blocks_backend,
        )
        for eid, blocks in blocks_by_entity.items()
    }


@router.get("/batch/timespan")
async def get_status_blocks_batch_timespan_endpoint(
    entity_ids: str,
    timespan: float | None = Query(
        default=None,
        gt=0,
        description="Time span in hours. Defaults to scheduler.timespan_hours.",
    ),
    max_blocks: int | None = Query(
        default=None,
        gt=0,
        description="Maximum blocks per entity. Defaults to scheduler.max_blocks.",
    ),
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)

    # log.info(f"ids = {ids} -----------------------")
    log.debug(f"max_blocks_backend = {max_blocks_backend}")

    blocks_by_entity = await get_status_blocks_batch_by_timespan(
        session=db,
        entity_ids=ids,
        timespan=timespan,
        max_blocks=max_blocks,
    )
    return blocks_by_entity


@router.get("/latency/batch")
async def get_latency_series_batch_endpoint(
    entity_ids: str,
    start_time: datetime,
    end_time: datetime,
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)

    return await get_latency_series_batch(
        db,
        ids,
        start_time,
        end_time,
    )


@router.get("/latency/batch/timespan")
async def get_latency_series_batch_timespan_endpoint(
    entity_ids: str,
    timespan: float | None = Query(
        default=None,
        gt=0,
        description="Time span in hours. Defaults to scheduler.timespan_hours.",
    ),
    max_blocks: int | None = Query(
        default=None,
        gt=0,
        description="Maximum blocks per entity. Defaults to scheduler.max_blocks.",
    ),
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)

    return await get_latency_series_batch_by_timespan(
        session=db,
        entity_ids=ids,
        timespan=timespan,
        max_blocks=max_blocks,
    )


@router.get("/availability/batch")
async def get_availability_series_batch_endpoint(
    entity_ids: str,
    start_time: datetime,
    end_time: datetime,
    granularity: ReportGranularity = Query(
        default=ReportGranularity.DAY,
        description="minute | hour | day | month | year. minute/hour/day read "
        "stat_minutely/stat_hourly/stat_daily directly; month/year are "
        "computed by grouping stat_daily.",
    ),
    db: AsyncSession = Depends(get_read_db),
):
    """
    Reports module: uptime % per bucket, batched across entities. See
    services/stats_report_service.py for the gap/exclusion rules.
    """
    ids = _parse_entity_ids(entity_ids)

    return await get_availability_series_batch(
        session=db,
        entity_ids=ids,
        start_time=start_time,
        end_time=end_time,
        granularity=granularity,
    )


@router.get("/latency/history/batch")
async def get_latency_history_series_batch_endpoint(
    entity_ids: str,
    start_time: datetime,
    end_time: datetime,
    granularity: ReportGranularity = Query(
        default=ReportGranularity.DAY,
        description="minute | hour | day | month | year. Distinct from /latency/batch, "
        "which auto-picks minute/hour/day from the window for the live "
        "dashboard view -- this endpoint always uses the caller's explicit "
        "choice, for the Reports module's trend charts.",
    ),
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)

    return await get_latency_history_series_batch(
        session=db,
        entity_ids=ids,
        start_time=start_time,
        end_time=end_time,
        granularity=granularity,
    )


@router.get("/status-segments/batch")
async def get_status_segments_batch_endpoint(
    entity_ids: str,
    start_time: datetime,
    end_time: datetime,
    statuses: str | None = Query(
        default=None,
        description=(
            "Comma-separated status codes to return. Omit for the default "
            "set (Abnormal, Maintenance, Paused)."
        ),
    ),
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)
    return await get_status_segments_batch(
        session=db,
        entity_ids=ids,
        start_time=start_time,
        end_time=end_time,
        statuses=_parse_statuses(statuses),
    )


@router.get("/retention")
async def get_retention_endpoint():
    """
    Retention windows, in days, for the tables the Reports page reads.

    Exposed because the Reports page mixes two sources with DIFFERENT
    retention: bucketed counters (stat_daily, years) and precise status
    intervals (entity_status_segment, months). A long report window is
    therefore fully covered by the counters but only partially covered by
    the segments, and the page needs the real configured numbers -- which
    are env-tunable, see tasks/stat_cleanup.py -- to say so rather than
    silently presenting a partial figure as a total.
    """
    return {
        "status_segment_days": CLEANUP_CONFIG["entity_status_segment"]["max_age_days"],
        "stat_minutely_days": CLEANUP_CONFIG["stat_minutely"]["max_age_days"],
        "stat_hourly_days": CLEANUP_CONFIG["stat_hourly"]["max_age_days"],
        "stat_daily_days": CLEANUP_CONFIG["stat_daily"]["max_age_days"],
        "change_event_days": CLEANUP_CONFIG["stat_change_event"]["max_age_days"],
    }


@router.get("/changes/batch")
async def get_change_history_batch_endpoint(
    entity_ids: str,
    start_time: datetime,
    end_time: datetime,
    granularity: ReportGranularity = Query(default=ReportGranularity.DAY),
    db: AsyncSession = Depends(get_read_db),
):
    ids = _parse_entity_ids(entity_ids)
    return await get_change_history_batch(
        session=db,
        entity_ids=ids,
        start_time=start_time,
        end_time=end_time,
    )
