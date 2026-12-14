"""
Durable Change Detection event persistence.

This service is deliberately isolated from the existing history/stat paths.
A failure to persist a change event is contained in a savepoint so it cannot
roll back the existing history or stat aggregation transaction.
"""

from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.db.models.stat_change_event import StatChangeEvent

log = get_logger(__name__)


async def record_change_event(
    session: AsyncSession,
    *,
    entity_id: int,
    occurred_at: datetime,
    previous_key: str,
    current_key: str,
    change_method: str | None = None,
    message: str | None = None,
) -> bool:
    """
    Persist one normalized Change Detection transition.

    The insert is isolated by a SAVEPOINT. If the new table is unavailable or
    the insert otherwise fails, the existing ingest transaction remains usable
    and the caller can continue writing history/stat records unchanged.
    """
    try:
        async with session.begin_nested():
            session.add(
                StatChangeEvent(
                    entity_id=entity_id,
                    occurred_at=occurred_at,
                    previous_key=previous_key,
                    current_key=current_key,
                    change_method=change_method,
                    message=message,
                )
            )
            await session.flush()
        return True
    except Exception:
        log.exception(
            "Change event persistence failed entity_id=%s previous=%r current=%r",
            entity_id,
            previous_key,
            current_key,
        )
        return False
