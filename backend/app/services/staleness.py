"""
Per-entity staleness detection, adapted to the real schema where
Entity.interval is a nullable Double (seconds, possibly fractional) rather
than a required integer. Gap/staleness thresholds must be derived from each
entity's OWN interval, never a global constant.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Entity
from app.db.models.stats import EntityStatusSegment  # adjust import path as needed
from app.enums.status_type import Status

# Allow this many missed check cycles before declaring an entity stale.
STALENESS_MULTIPLIER = 2.5

# Absolute floor so extremely short intervals don't produce a staleness
# window so tiny that normal network jitter triggers false gaps.
MIN_STALENESS_SECONDS = 30.0

# Entity.interval is nullable in the real schema (some check_type/entity
# configurations may not set it). Fall back to this when interval is None,
# rather than skipping the staleness sweep entirely for that entity.
DEFAULT_INTERVAL_SECONDS = 300.0


def staleness_threshold_seconds(interval_seconds: float | None) -> float:
    effective_interval = (
        interval_seconds if interval_seconds and interval_seconds > 0 else DEFAULT_INTERVAL_SECONDS
    )
    return max(MIN_STALENESS_SECONDS, effective_interval * STALENESS_MULTIPLIER)


async def sweep_stale_entities(session: AsyncSession, entities: list[Entity]) -> None:
    """
    Background sweep: for each entity, check whether its currently-open
    segment has gone stale relative to ITS OWN interval. If so, close that
    segment and open a new UNKNOWN segment starting at the point staleness
    began (the previous segment's end_time), so the timeline stays gap-free.

    Note: this is unrelated to Entity.max_age_minutes, which governs
    HTTP_TIMESTAMP payload-freshness expiry for a different feature -- do
    not conflate the two. Staleness here means "no check has run recently
    relative to this entity's configured interval", independent of
    check_type or max_age_minutes.
    """
    now = datetime.now(timezone.utc)

    # Keep lock acquisition deterministic across concurrent sweeps and use
    # the same parent-row lock as ingestion and Maintenance transitions.
    for entity in sorted(entities, key=lambda item: item.id):
        await session.execute(
            select(Entity.id)
            .where(Entity.id == entity.id)
            .with_for_update()
        )

        threshold = staleness_threshold_seconds(entity.interval)
        cutoff = now - timedelta(seconds=threshold)

        stmt = select(EntityStatusSegment).where(
            EntityStatusSegment.entity_id == entity.id,
            EntityStatusSegment.is_open.is_(True),
        )
        open_segment = (await session.execute(stmt)).scalar_one_or_none()
        if open_segment is None:
            continue

        if open_segment.end_time >= cutoff:
            continue  # still fresh relative to this entity's own interval

        if open_segment.status == Status.UNKNOWN.value:
            # Already marked unknown from a previous sweep; just extend it.
            open_segment.end_time = now
            continue

        open_segment.is_open = False

        new_segment = EntityStatusSegment(
            entity_id=entity.id,
            status=Status.UNKNOWN.value,
            start_time=open_segment.end_time,
            end_time=now,
            event_time=open_segment.end_time,
            message="No heartbeat received within staleness threshold",
            sample_count=0,
            is_open=True,
        )
        session.add(new_segment)

    await session.commit()
