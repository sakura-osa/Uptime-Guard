"""
Group domain service (async).

Existing read helpers + CRUD for admin UI.
"""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import HTTPException, status
from sqlalchemy import or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload, with_loader_criteria

from app.core.check_control import check_enabled_change
from app.core.logger import get_logger
from app.db.models import Entity, Group
from app.schemas.group import GroupControlsUpdate, GroupCreate, GroupUpdate

log = get_logger(__name__)


# ------------------------------------------------------------------
# Internal helpers
# ------------------------------------------------------------------
UNGROUPED_GROUP_ID = 1000


async def _get_enabled_group(db: AsyncSession, id: int, *options) -> Group:
    """
    Shared "fetch one enabled Group by id or 404" query.

    get_group_by_id / get_group_with_entities / get_group_with_entities_histories
    previously repeated this same WHERE clause + not-found check, differing
    only in the .options(...) eager-load plan — that plan is now the only
    thing each caller supplies.
    """
    stmt = select(Group).where(Group.is_enabled.is_(True), Group.id == id)
    if options:
        stmt = stmt.options(*options)
    result = await db.execute(stmt)
    group = result.scalar_one_or_none()
    if group is None:
        raise HTTPException(status_code=404, detail="Group not found")
    return group


async def _ensure_group_name_unique(
    db: AsyncSession,
    name: str,
    *,
    exclude_group_id: int | None = None,
) -> None:
    """
    Shared uniqueness check used by create_group / update_group.

    Only selects Group.id (not the full row) and caps the scan at one match
    via LIMIT 1 — the callers only ever needed to know "does a row exist",
    so this is a pure read-cost reduction with identical pass/raise behavior.
    """
    stmt = select(Group.id).where(Group.name == name)
    if exclude_group_id is not None:
        stmt = stmt.where(Group.id != exclude_group_id)
    stmt = stmt.limit(1)

    existing = await db.scalars(stmt)
    if existing.first() is not None:
        raise HTTPException(status_code=409, detail=f"group name already exists: {name}")


# ------------------------------------------------------------------
# Existing reads
# ------------------------------------------------------------------


async def get_group_by_id(id: int, db: AsyncSession) -> Group:
    return await _get_enabled_group(db, id)


async def get_groups(db: AsyncSession) -> list[Group]:
    """List enabled groups (dashboard / simple list)."""
    result = await db.execute(
        select(Group).where(Group.is_enabled.is_(True)).order_by(Group.id.asc())
    )
    return list(result.scalars().all())


async def get_group_with_entities(id: int, db: AsyncSession) -> Group:
    return await _get_enabled_group(
        db,
        id,
        selectinload(Group.entities),
        with_loader_criteria(Entity, Entity.enabled.is_(True)),
    )


async def get_entities_by_group_id(id: int, db: AsyncSession) -> list[Entity]:
    group = await get_group_with_entities(id, db)
    return list(group.entities)


async def get_group_with_entities_histories(id: int, db: AsyncSession) -> Group:
    return await _get_enabled_group(
        db,
        id,
        selectinload(Group.entities).selectinload(Entity.history),
        with_loader_criteria(Entity, Entity.enabled.is_(True)),
    )


# ------------------------------------------------------------------
# Admin list (all groups, including disabled) + CRUD
# ------------------------------------------------------------------


async def list_groups_admin(
    db: AsyncSession,
    *,
    is_enabled: bool | None = None,
    check_enabled: bool | None = None,
    notify_enabled: bool | None = None,
    q: str | None = None,
    offset: int = 0,
    limit: int = 200,
) -> list[Group]:
    stmt = select(Group)
    if is_enabled is not None:
        stmt = stmt.where(Group.is_enabled.is_(is_enabled))
    if check_enabled is not None:
        stmt = stmt.where(Group.check_enabled.is_(check_enabled))
    if notify_enabled is not None:
        stmt = stmt.where(Group.notify_enabled.is_(notify_enabled))
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(
            or_(
                Group.name.ilike(like),
                Group.description.ilike(like),
                Group.tags.ilike(like),
            )
        )
    stmt = stmt.order_by(Group.id.asc()).offset(max(0, offset)).limit(min(max(1, limit), 500))
    result = await db.scalars(stmt)
    return list(result.all())


async def get_group_admin(db: AsyncSession, group_id: int) -> Group:
    """Get by id regardless of is_enabled (for admin edit)."""
    obj = await db.get(Group, group_id)
    if obj is None:
        raise HTTPException(status_code=404, detail="Group not found")
    return obj


async def create_group(db: AsyncSession, data: GroupCreate) -> Group:
    name = data.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="name is required")

    await _ensure_group_name_unique(db, name)

    obj = Group(
        name=name,
        is_enabled=data.is_enabled,
        check_enabled=getattr(data, "check_enabled", True),
        notify_enabled=getattr(data, "notify_enabled", True),
        dnd_exempt=getattr(data, "dnd_exempt", False),
        description=data.description,
        icon_url=data.icon_url,
        tags=data.tags,
    )
    db.add(obj)
    await db.commit()
    await db.refresh(obj)
    return obj


async def update_group(db: AsyncSession, group_id: int, data: GroupUpdate) -> Group:
    obj = await get_group_admin(db, group_id)
    payload = data.model_dump(exclude_unset=True)
    if not payload:
        return obj

    # Built-in Non-Grouped bucket must remain active (visible on the dashboard).
    if group_id == UNGROUPED_GROUP_ID and "is_enabled" in payload:
        if payload["is_enabled"] is False:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="The built-in Non-Grouped group must remain active",
            )
        payload["is_enabled"] = True

    if "name" in payload and payload["name"] is not None:
        payload["name"] = str(payload["name"]).strip()
        if not payload["name"]:
            raise HTTPException(status_code=422, detail="name cannot be empty")
        await _ensure_group_name_unique(db, payload["name"], exclude_group_id=group_id)

    # Serialize pause state changes with check admission. Block and cancel
    # before touching the DB; a failed transaction rolls the gate back.
    async def _member_ids():
        return list(await db.scalars(select(Entity.id).where(Entity.group_id == group_id)))

    async with check_enabled_change(_member_ids, payload.get("check_enabled")):
        try:
            for k, v in payload.items():
                setattr(obj, k, v)

            # Cascade control flags to member targets (Admin form + list toggles).
            # Group.is_enabled -> Entity.enabled (Active / soft-archive).
            cascade = {}
            for k, v in payload.items():
                if k in ("check_enabled", "notify_enabled", "dnd_exempt"):
                    cascade[k] = v
                elif k == "is_enabled":
                    cascade["enabled"] = v
            if cascade:
                await db.execute(
                    update(Entity).where(Entity.group_id == group_id).values(**cascade)
                )

            await db.commit()
        except BaseException:
            await db.rollback()
            raise

    await db.refresh(obj)
    return obj

async def delete_group(db: AsyncSession, group_id: int) -> None:
    if group_id == UNGROUPED_GROUP_ID:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot delete the built-in ungrouped group",
        )

    obj = await get_group_admin(db, group_id)

    result = await db.execute(
        update(Entity)
        .where(Entity.group_id == group_id)
        .values(group_id=UNGROUPED_GROUP_ID, updated_at=datetime.now(timezone.utc))
    )
    log.debug("reassigned entities: rowcount=%s", result.rowcount)

    # bulk update 不会完整同步 session 里已加载对象的 relationship 状态
    # （尤其是 Group.entities 用了 lazy="selectin" 提前加载）。
    # 显式让这批旧对象过期, 避免 delete 时 ORM 拿着 stale 的 collection
    # 触发多余的级联 UPDATE 把刚设好的值覆盖掉。
    db.expire_all()

    await db.delete(obj)
    await db.commit()


async def patch_controls_many(
    db: AsyncSession,
    group_ids: list[int],
    data: GroupControlsUpdate,
) -> list[Group]:
    """Update group controls and cascaded entity controls atomically with check admission."""
    group_ids = list(set(group_ids))
    if not group_ids:
        return []

    payload = data.model_dump(exclude_unset=True)
    if not payload:
        result = await db.scalars(select(Group).where(Group.id.in_(group_ids)))
        return list(result.all())

    async def _member_ids():
        return list(
            await db.scalars(select(Entity.id).where(Entity.group_id.in_(group_ids)))
        )

    async with check_enabled_change(_member_ids, payload.get("check_enabled")):
        try:
            await db.execute(
                update(Group)
                .where(Group.id.in_(group_ids))
                .values(**payload)
                .execution_options(synchronize_session=False)
            )
            await db.execute(
                update(Entity)
                .where(Entity.group_id.in_(group_ids))
                .values(**payload)
                .execution_options(synchronize_session=False)
            )
            await db.commit()
        except BaseException:
            await db.rollback()
            raise

    result = await db.scalars(select(Group).where(Group.id.in_(group_ids)))
    return list(result.all())


async def patch_controls(db: AsyncSession, group_id: int, data: GroupControlsUpdate) -> Group:
    """
    Partial update for check_enabled / notify_enabled / dnd_exempt on the group,
    then cascade to member entities. (Active/is_enabled uses update_group / PATCH body.)
    """
    payload = data.model_dump(exclude_unset=True)
    if not payload:
        return await get_group_admin(db, group_id)

    # update_group already cascades check_enabled / notify_enabled
    return await update_group(db, group_id, GroupUpdate(**payload))
