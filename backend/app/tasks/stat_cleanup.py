import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import ops_state
from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.db.database import AsyncSessionLocal

log = get_logger(__name__)

env = get_env_provider()


# ============================================================
# Cleanup policy
# ============================================================

CLEANUP_INTERVAL_SECONDS = env.get_int_min(
    "STAT_CLEANUP_INTERVAL_SECONDS",
    3600,
    minimum=1800,
)


CLEANUP_CONFIG: dict[str, dict[str, Any]] = {
    "entity_status_segment": {
        "max_age_days": env.get_int_min(
            "STAT_CLEANUP_ENTITY_STATUS_SEGMENT_MAX_AGE_DAYS",
            90,
            minimum=7,
        ),
        "batch_size": 10_000,
        # Cleanup is based on when the segment ended,
        # not when it started.
        "time_col": "end_time",
        # Hard safety rule:
        # current/open segment must never be deleted.
        "where": "is_open = FALSE",
    },
    "stat_minutely": {
        "max_age_days": env.get_int_min(
            "STAT_CLEANUP_MINUTELY_MAX_AGE_DAYS",
            14,
            minimum=2,
        ),
        "batch_size": 100_000,
        "time_col": "bucket_start",
        "where": None,
    },
    "stat_hourly": {
        # Must cover HOURLY_MAX_WINDOW = 60 days.
        "max_age_days": env.get_int_min(
            "STAT_CLEANUP_HOURLY_MAX_AGE_DAYS",
            90,
            minimum=60,
        ),
        "batch_size": 100_000,
        "time_col": "bucket_start",
        "where": None,
    },
    "stat_daily": {
        # 3 years.
        "max_age_days": env.get_int_min(
            "STAT_CLEANUP_DAILY_MAX_AGE_DAYS",
            365 * 3,
            minimum=365,
        ),
        "batch_size": 100_000,
        "time_col": "bucket_start",
        "where": None,
    },
}

# Change events are durable report data, so retain them for the longest
# retention configured for the existing statistics tables. This keeps the
# policy aligned automatically if the stat retention settings change.
_STAT_RETENTION_TABLES = ("stat_minutely", "stat_hourly", "stat_daily")
_STAT_CHANGE_EVENT_RETENTION_DAYS = max(
    CLEANUP_CONFIG[name]["max_age_days"] for name in _STAT_RETENTION_TABLES
)
CLEANUP_CONFIG["stat_change_event"] = {
    "max_age_days": _STAT_CHANGE_EVENT_RETENTION_DAYS,
    "batch_size": 100_000,
    "time_col": "occurred_at",
    "where": None,
}


# ============================================================
# Application-owned table names
# ============================================================

TABLE_SQL = {
    "entity_status_segment": "uptime_monitor.entity_status_segment",
    "stat_minutely": "uptime_monitor.stat_minutely",
    "stat_hourly": "uptime_monitor.stat_hourly",
    "stat_daily": "uptime_monitor.stat_daily",
    "stat_change_event": "uptime_monitor.stat_change_event",
}


# ============================================================
# Batch delete
# ============================================================


async def _batch_delete(
    session: AsyncSession,
    *,
    table_name: str,
    time_col: str,
    cutoff: datetime,
    batch_size: int,
    where: str | None,
) -> int:
    """
    Delete at most batch_size rows.

    PostgreSQL does not support DELETE ... LIMIT directly.

    Select a bounded set of CTIDs first, then delete those rows.
    """

    table_sql = TABLE_SQL[table_name]

    extra_where = ""

    if where:
        extra_where = f"AND {where}"

    sql = text(
        f"""
        WITH victims AS (
            SELECT ctid
            FROM {table_sql}
            WHERE {time_col} < :cutoff
              {extra_where}
            ORDER BY {time_col}
            LIMIT :batch_size
        )
        DELETE FROM {table_sql} AS target
        USING victims
        WHERE target.ctid = victims.ctid
        """
    )

    result = await session.execute(
        sql,
        {
            "cutoff": cutoff,
            "batch_size": batch_size,
        },
    )

    return result.rowcount or 0


# ============================================================
# Cleanup one table
# ============================================================


async def _cleanup_table(
    session: AsyncSession,
    *,
    table_name: str,
    config: dict[str, Any],
) -> int:
    max_age_days = config["max_age_days"]
    batch_size = config["batch_size"]
    time_col = config["time_col"]
    where = config["where"]

    cutoff = datetime.now(timezone.utc) - timedelta(days=max_age_days)

    total_deleted = 0

    log.info(
        "Cleanup started: table=%s retention=%sd cutoff=%s",
        table_name,
        max_age_days,
        cutoff.isoformat(),
    )

    while True:
        deleted = await _batch_delete(
            session,
            table_name=table_name,
            time_col=time_col,
            cutoff=cutoff,
            batch_size=batch_size,
            where=where,
        )

        if deleted == 0:
            break

        total_deleted += deleted

        # Commit every batch.
        #
        # This is intentional:
        # - keeps transactions short
        # - releases locks quickly
        # - avoids one huge transaction
        await session.commit()

        log.debug(
            "Cleanup batch: table=%s deleted=%d total=%d",
            table_name,
            deleted,
            total_deleted,
        )

        # Give other application tasks a chance to run.
        await asyncio.sleep(0.05)

    log.info(
        "Cleanup finished: table=%s deleted=%d",
        table_name,
        total_deleted,
    )

    return total_deleted


# ============================================================
# One complete cleanup cycle
# ============================================================


async def cleanup_once() -> None:
    started_at = datetime.now(timezone.utc)

    log.info("Statistics cleanup cycle started")

    async with AsyncSessionLocal() as session:
        for table_name, config in CLEANUP_CONFIG.items():
            try:
                await _cleanup_table(
                    session,
                    table_name=table_name,
                    config=config,
                )

            except Exception:
                await session.rollback()

                log.exception(
                    "Cleanup failed for table=%s",
                    table_name,
                )

    elapsed = (datetime.now(timezone.utc) - started_at).total_seconds()

    log.info(
        "Statistics cleanup cycle finished: %.2fs",
        elapsed,
    )


# ============================================================
# Background task
# ============================================================


async def stat_cleanup_task() -> None:
    log.info(
        "Uptime cleanup task started: interval=%ds",
        CLEANUP_INTERVAL_SECONDS,
    )

    # Let the application/watcher finish initialization first.
    await asyncio.sleep(30)

    while True:
        if ops_state.write_lock_active():
            log.warning("Write lock active - statistics cleanup skipped")
            await asyncio.sleep(min(CLEANUP_INTERVAL_SECONDS, 60))
            continue
        try:
            await cleanup_once()

            await asyncio.sleep(CLEANUP_INTERVAL_SECONDS)

        except asyncio.CancelledError:
            log.info("Uptime cleanup task cancelled")
            raise

        except Exception:
            log.exception("Unexpected error in uptime cleanup task")

            # Prevent a tight retry loop.
            await asyncio.sleep(60)
