"""Periodically delete old notification_event rows."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete

from app.core.env_provider import get_env_provider
from app.core.runtime_settings import get_runtime_settings
from app.db.models.notification_event import NotificationEvent

log = logging.getLogger(__name__)


def _retention_days() -> int:
    env = get_env_provider()
    try:
        from_env = env.get_int("NOTIFICATION_EVENT_RETENTION_DAYS", 0)
        if from_env and from_env > 0:
            return from_env
    except Exception:
        pass
    try:
        cfg = get_runtime_settings()
        v = cfg.get("checkers.notifications.event_retention_days") or cfg.get(
            "notifications.event_retention_days"
        )
        if v is not None:
            return max(1, int(v))
    except Exception:
        pass
    return 30


async def notification_event_cleanup_task(
    *,
    session_factory,
    interval_seconds: int | None = None,
):
    """Loop: delete notification_event rows older than retention."""
    env = get_env_provider()
    if interval_seconds is None:
        interval_seconds = env.get_int_min(
            "NOTIFICATION_EVENT_CLEANUP_INTERVAL_SECONDS", 3600, minimum=600
        )

    log.info(
        "notification_event cleanup started interval=%ss retention_days=%s",
        interval_seconds,
        _retention_days(),
    )

    while True:
        try:
            days = _retention_days()
            cutoff = datetime.now(timezone.utc) - timedelta(days=days)
            async with session_factory() as session:
                result = await session.execute(
                    delete(NotificationEvent).where(NotificationEvent.created_at < cutoff)
                )
                await session.commit()
                deleted = result.rowcount or 0
                if deleted:
                    log.info(
                        "notification_event cleanup deleted=%s older_than=%s days",
                        deleted,
                        days,
                    )
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("notification_event cleanup failed")

        await asyncio.sleep(interval_seconds)
