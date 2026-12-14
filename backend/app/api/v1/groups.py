"""
Group REST endpoints (async).

Mount::

    app.include_router(router, prefix="/api/v1/groups", tags=["groups"])
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.database import get_db, get_read_db
from app.schemas.entity import EntityOut
from app.schemas.group import (
    GroupControlsUpdate,
    GroupCreate,
    GroupOut,
    GroupUpdate,
    GroupWithEntitiesHistoriesOut,
    GroupWithEntitiesOut,
)
from app.services import group as group_service

router = APIRouter()


# ------------------------------------------------------------------
# Collection
# ------------------------------------------------------------------


@router.get("", response_model=list[GroupOut], summary="List groups")
@router.get("/", response_model=list[GroupOut], include_in_schema=False)
async def list_groups(
    is_enabled: bool | None = Query(None, description="Filter by is_enabled"),
    check_enabled: bool | None = Query(None, description="Filter by check_enabled"),
    notify_enabled: bool | None = Query(None, description="Filter by notify_enabled"),
    q: str | None = Query(None, description="Search name / description / tags"),
    admin: bool = Query(
        False,
        description="If true, include disabled groups (admin UI)",
    ),
    offset: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=500),
    db: AsyncSession = Depends(get_read_db),
):
    if (
        admin
        or is_enabled is not None
        or check_enabled is not None
        or notify_enabled is not None
        or q
    ):
        return await group_service.list_groups_admin(
            db,
            is_enabled=is_enabled if is_enabled is not None else (None if admin else True),
            check_enabled=check_enabled,
            notify_enabled=notify_enabled,
            q=q,
            offset=offset,
            limit=limit,
        )
    # default: enabled only (dashboard dropdown)
    return await group_service.get_groups(db)


@router.post(
    "",
    response_model=GroupOut,
    status_code=status.HTTP_201_CREATED,
    summary="Create group",
)
async def create_group(
    body: GroupCreate,
    db: AsyncSession = Depends(get_db),
):
    return await group_service.create_group(db, body)


# ------------------------------------------------------------------
# Nested under /{id}
# ------------------------------------------------------------------


@router.get(
    "/{id}/entities/histories",
    response_model=list[GroupWithEntitiesHistoriesOut],
)
async def group_entities_histories(id: int, db: AsyncSession = Depends(get_read_db)):
    # service returns a Group model; if response_model expects a list, adapt as needed
    group = await group_service.get_group_with_entities_histories(id, db)
    return [group]


@router.get("/{id}/entities", response_model=list[EntityOut])
async def group_entities(id: int, db: AsyncSession = Depends(get_read_db)):
    return await group_service.get_entities_by_group_id(id, db)


@router.get("/{id}", response_model=GroupOut | GroupWithEntitiesOut)
async def get_group(
    id: int,
    include: str | None = Query(None),
    db: AsyncSession = Depends(get_read_db),
):
    if include == "entities":
        return await group_service.get_group_with_entities(id, db)
    # admin may need disabled groups
    return await group_service.get_group_admin(db, id)


@router.put("/{id}", response_model=GroupOut, summary="Update group")
async def update_group(
    id: int,
    body: GroupUpdate,
    db: AsyncSession = Depends(get_db),
):
    return await group_service.update_group(db, id, body)


@router.patch("/{id}", response_model=GroupOut, summary="Partial update group")
async def patch_group(
    id: int,
    body: GroupUpdate,
    db: AsyncSession = Depends(get_db),
):
    return await group_service.update_group(db, id, body)


@router.patch(
    "/{id}/controls",
    response_model=GroupOut,
    summary="Update group check/notify controls",
)
async def patch_group_controls(
    id: int,
    body: GroupControlsUpdate,
    db: AsyncSession = Depends(get_db),
):
    """Dashboard toggles: only check_enabled / notify_enabled."""
    return await group_service.patch_controls(db, id, body)


@router.patch(
    "/{ids}/new_controls",
    response_model=list[GroupOut],
    summary="Update group check/notify controls",
)
async def patch_group_controls(
    ids: str,
    body: GroupControlsUpdate,
    db: AsyncSession = Depends(get_db),
):
    """Dashboard toggles: apply the same controls to multiple groups."""

    group_ids = [int(x) for x in ids.split(",")]

    return await group_service.patch_controls_many(
        db,
        group_ids,
        body,
    )


@router.delete(
    "/{id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete group",
)
async def delete_group(id: int, db: AsyncSession = Depends(get_db)):
    await group_service.delete_group(db, id)
