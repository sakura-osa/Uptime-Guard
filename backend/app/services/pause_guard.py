"""Authoritative pause state for the notification path.

The scheduler queue and the in-memory admission gate are fast paths only.
Before a notification leaves the watcher, the database decides.
"""

from __future__ import annotations

from sqlalchemy import select

from app.core.check_control import is_entity_blocked
from app.core.logger import get_logger
from app.db.database import AsyncSessionLocal
from app.db.models import Entity

log = get_logger(__name__)


async def read_check_enabled(entity_id: int) -> bool | None:
    """Return Entity.check_enabled as stored now.

    True  -> probes and notifications are allowed.
    False -> paused, or the entity no longer exists (nothing to notify about).
    None  -> could not be verified (database error); the caller decides.
    """
    try:
        async with AsyncSessionLocal() as db:
            value = await db.scalar(select(Entity.check_enabled).where(Entity.id == entity_id))
    except Exception:
        log.warning("Cannot verify pause state for entity_id=%s", entity_id, exc_info=True)
        return None
    return bool(value) if value is not None else False


async def delivery_blocked_by_pause(entity_id: int) -> bool:
    """True when a notification for this entity must not be sent right now.

    The single predicate every delivery path must call immediately before it
    hands a message to a channel (today: Watcher.check_target; later: any
    dispatcher worker). The in-memory gate answers first and costs nothing; the
    database is authoritative. If the database cannot be read, the in-memory
    gate alone decides, so a database outage does not swallow real alerts.
    """
    if is_entity_blocked(entity_id):
        return True
    return await read_check_enabled(entity_id) is False
