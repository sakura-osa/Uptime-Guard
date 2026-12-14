"""Apply wall-clock Maintenance transitions to precise status segments.

Checker execution remains interval-driven. This service is driven by the
Maintenance schedule itself so status-segment boundaries are exact even when
an entity's checker interval is long.

DND intentionally has no persisted status transition: it is a notification
policy, not a monitor status.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.core.scheduler import current_period
from app.db.database import AsyncSessionLocal
from app.db.models import Entity
from app.db.models.stats import EntityStatusSegment
from app.enums.status_type import Status

log = get_logger(__name__)


async def _ensure_maintenance_for_entity(
    session: AsyncSession,
    entity: Entity,
    effective_at: datetime,
    period_start: datetime,
    boundary_start: datetime | None = None,
    *,
    parent_already_locked: bool = False,
) -> bool:
    # Use the same parent-row lock as check ingestion. This also serializes
    # the empty-open-segment case, where SELECT ... FOR UPDATE on the segment
    # table alone cannot lock anything.
    if not parent_already_locked:
        entity_lock = (
            select(Entity.id)
            .where(Entity.id == entity.id)
            .with_for_update()
        )
        await session.execute(entity_lock)

    stmt = (
        select(EntityStatusSegment)
        .where(
            EntityStatusSegment.entity_id == entity.id,
            EntityStatusSegment.is_open.is_(True),
        )
        .with_for_update()
    )
    open_segment = (await session.execute(stmt)).scalar_one_or_none()

    if open_segment is not None and open_segment.status == Status.MAINTENANCE.value:
        return False

    start_at = period_start
    if boundary_start is not None:
        start_at = max(start_at, boundary_start)
    if open_segment is not None:
        # If the entity entered the active watcher set during an already-open
        # Maintenance window (for example it was unpaused), never fabricate a
        # Maintenance period before its previous observed status ended.
        start_at = max(start_at, open_segment.end_time)
        if start_at > effective_at:
            start_at = effective_at
        # Close the gap this whole module exists to fix (see the module
        # docstring's "checker interval" problem): open_segment.end_time is
        # the last CONFIRMED check, which can predate the Maintenance
        # schedule boundary by up to one checker interval. Left unwritten,
        # that interval sits between the two segments covered by neither —
        # a hole in the Reports chart between "last normal check" and
        # "Maintenance start" that has nothing to do with the target's
        # actual behavior, only with how recently it happened to be
        # polled. Extending end_time to start_at (never past it — start_at
        # is already clamped to be >= open_segment.end_time above) closes
        # that hole without claiming anything past what was actually
        # observed: the old segment now reads as holding right up until
        # Maintenance took over, which is what a schedule-driven
        # transition — unlike a checker-driven one — lets us assert with
        # confidence.
        open_segment.end_time = start_at
        open_segment.is_open = False

    elif entity.created_at is not None:
        # A target created during Maintenance should not receive a segment
        # before it existed.
        created_at = entity.created_at
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=timezone.utc)
        start_at = max(start_at, created_at.astimezone(effective_at.tzinfo))
        if start_at > effective_at:
            start_at = effective_at

    session.add(
        EntityStatusSegment(
            entity_id=entity.id,
            status=Status.MAINTENANCE.value,
            start_time=start_at,
            end_time=effective_at,
            event_time=effective_at,
            message="Maintenance Mode",
            latency_avg_ms=None,
            latency_max_ms=None,
            latency_min_ms=None,
            latency_last_ms=None,
            sample_count=0,
            is_open=True,
        )
    )
    return True


async def reconcile_maintenance_segments(
    *,
    effective_at: datetime,
    target_ids: list[int] | None = None,
    boundary_start: datetime | None = None,
) -> int:
    """Reconcile exact Maintenance state for active targets.

    When the schedule is active, missing/open Maintenance segments are created
    for active targets. When it is inactive, open Maintenance segments are
    closed exactly at `effective_at`.

    `target_ids` is optional and is useful during a normal watcher resync. A
    full reconciliation is used for a transition event so targets that were
    not due for a checker still receive the exact boundary.
    """
    if effective_at.tzinfo is None:
        effective_at = effective_at.replace(tzinfo=timezone.utc)
    effective_at = effective_at.astimezone(timezone.utc)

    period = current_period(Status.MAINTENANCE, effective_at)
    active = period is not None

    async with AsyncSessionLocal() as session:
        if active:
            stmt = (
                select(Entity)
                .where(
                    Entity.enabled.is_(True),
                    Entity.check_enabled.is_(True),
                )
                .order_by(Entity.id)
            )
            if target_ids:
                stmt = stmt.where(Entity.id.in_(target_ids))
            entities = (await session.execute(stmt)).scalars().all()

            # Bulk-lock parents once (ordered) so we do not accumulate
            # sequential per-entity locks across a long reconcile loop.
            if entities:
                entity_ids = [entity.id for entity in entities]
                await session.execute(
                    select(Entity.id)
                    .where(Entity.id.in_(entity_ids))
                    .order_by(Entity.id)
                    .with_for_update()
                )

            changed = 0
            for entity in entities:
                if await _ensure_maintenance_for_entity(
                    session,
                    entity,
                    effective_at,
                    period.start.astimezone(timezone.utc),
                    boundary_start=boundary_start,
                    parent_already_locked=True,
                ):
                    changed += 1
        else:
            # Match ingestion's lock order: parent Entity rows first, then
            # segment rows. Re-read segments after acquiring the locks so a
            # concurrent ingestion cannot leave this reconciliation stale.
            entity_ids_stmt = select(EntityStatusSegment.entity_id).where(
                EntityStatusSegment.is_open.is_(True),
                EntityStatusSegment.status == Status.MAINTENANCE.value,
            )
            if target_ids:
                entity_ids_stmt = entity_ids_stmt.where(
                    EntityStatusSegment.entity_id.in_(target_ids)
                )
            entity_ids = sorted(set((await session.execute(entity_ids_stmt)).scalars().all()))
            if entity_ids:
                await session.execute(
                    select(Entity.id)
                    .where(Entity.id.in_(entity_ids))
                    .order_by(Entity.id)
                    .with_for_update()
                )

            stmt = (
                select(EntityStatusSegment)
                .where(
                    EntityStatusSegment.is_open.is_(True),
                    EntityStatusSegment.status == Status.MAINTENANCE.value,
                )
                .with_for_update()
            )
            if target_ids:
                stmt = stmt.where(EntityStatusSegment.entity_id.in_(target_ids))

            segments = (await session.execute(stmt)).scalars().all()
            changed = 0
            for segment in segments:
                segment.end_time = max(segment.start_time, effective_at)
                segment.is_open = False
                changed += 1

        await session.commit()

    if changed:
        log.info(
            "Maintenance segment reconciliation: active=%s effective_at=%s changed=%s",
            active,
            effective_at.isoformat(),
            changed,
        )
    return changed
