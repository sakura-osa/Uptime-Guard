"""
Entity REST endpoints (async).

Mount (example)::

    from app.api.v1.entities import router as entities_router
    app.include_router(entities_router, prefix="/api/v1/entities", tags=["entities"])

Or if the router already carries the prefix, include without duplicating it.

Static paths (/tree, /enabled, "") MUST be declared before /{entity_id}.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.db.database import get_db, get_read_db
from app.schemas.entity import (
    EntityBriefOut,
    EntityControlsUpdate,
    EntityCreate,
    EntityOut,
    EntityUpdate,
)
from app.services.entity import (
    EntityService,
    entity_out_dict,
    get_entity_tree,
    load_enabled_entities,
    load_entities_history_by_timespan,
    load_entity_history_by_timespan,
)

# If this module is mounted with prefix="/api/v1/entities", keep prefix empty here.
# If mounted at root, set: APIRouter(prefix="/api/v1/entities", tags=["entities"])
router = APIRouter()

log = get_logger(__name__)


def get_entity_service(
    db: Annotated[AsyncSession, Depends(get_db)],
) -> EntityService:
    return EntityService(db)


# ------------------------------------------------------------------
# Static paths FIRST (before /{entity_id})
# ------------------------------------------------------------------


@router.get("/tree")
async def entities_tree(db: AsyncSession = Depends(get_read_db)):
    return await get_entity_tree(db)


@router.get("/enabled", response_model=list[EntityBriefOut])
async def enabled_entities(db: AsyncSession = Depends(get_read_db)):
    return await load_enabled_entities(db)


@router.get(
    "",
    response_model=list[EntityOut],
    summary="List entities",
)
async def list_entities(
    group_id: int | None = Query(None, description="Filter by group"),
    enabled: bool | None = Query(None, description="Filter by enabled flag"),
    check_enabled: bool | None = Query(None, description="Filter by check_enabled"),
    notify_enabled: bool | None = Query(None, description="Filter by notify_enabled"),
    check_type: str | None = Query(None, description="HTTP / HTTP_TIMESTAMP / …"),
    q: str | None = Query(None, description="Search name / url / tags / description"),
    offset: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=500),
    svc: EntityService = Depends(get_entity_service),
):
    return await svc.list(
        group_id=group_id,
        enabled=enabled,
        check_enabled=check_enabled,
        notify_enabled=notify_enabled,
        check_type=check_type,
        q=q,
        offset=offset,
        limit=limit,
    )


@router.get("/_meta/count", summary="Count entities")
async def count_entities(
    group_id: int | None = None,
    enabled: bool | None = None,
    check_type: str | None = None,
    q: str | None = None,
    svc: EntityService = Depends(get_entity_service),
):
    return {
        "total": await svc.count(
            group_id=group_id,
            enabled=enabled,
            check_type=check_type,
            q=q,
        )
    }


@router.post(
    "",
    response_model=EntityOut,
    status_code=status.HTTP_201_CREATED,
    summary="Create entity",
)
async def create_entity(
    body: EntityCreate,
    svc: EntityService = Depends(get_entity_service),
):
    return await svc.create(body)


# ------------------------------------------------------------------
# History (more specific than bare /{entity_id})
# ------------------------------------------------------------------


@router.get("/{entity_id}/history_in_hours_single_entity")
async def get_entity_history_single(
    entity_id: int,
    db: AsyncSession = Depends(get_read_db),
    hours: int = 0,
    max_blocks: int | None = 240,
):
    return await load_entity_history_by_timespan(
        db,
        entity_id=entity_id,
        hours=hours,
        max_blocks=max_blocks,
    )


# Core endpoint for this app
@router.get("/{entity_ids}/history_in_hours")
async def get_entities_history(
    entity_ids: str,
    db: AsyncSession = Depends(get_read_db),
    hours: int = 0,
    max_blocks: int | None = 240,
):
    ids = [int(x) for x in entity_ids.split(",") if x.strip()]
    # t0 = time.perf_counter()

    data = await load_entities_history_by_timespan(
        # data = await load_entities_history_by_timespan_diag(
        db,
        entity_ids=ids,
        hours=hours,
        max_blocks=max_blocks,
    )

    # t1 = time.perf_counter()

    # log.info(
    #     "[PERF] route service=%.1fms",
    #     (t1 - t0) * 1000,
    # )

    return data
    # return {"count": len(data)}


# ------------------------------------------------------------------
# Item CRUD — parameterized routes LAST
# ------------------------------------------------------------------


@router.get(
    "/{entity_id}",
    response_model=EntityOut,
    summary="Get entity by id",
)
async def get_entity(
    entity_id: int,
    svc: EntityService = Depends(get_entity_service),
):
    return await svc.get(entity_id)


@router.put(
    "/{entity_id}",
    response_model=EntityOut,
    summary="Update entity",
)
async def update_entity(
    entity_id: int,
    body: EntityUpdate,
    svc: EntityService = Depends(get_entity_service),
):
    # log.debug("E---------------ntityUpdate body = %r", body)
    # log.debug("E---------------ntityUpdate fields = %r", body.model_dump())
    return await svc.update(entity_id, body)


@router.patch(
    "/{entity_id}",
    response_model=EntityOut,
    summary="Partial update",
)
async def patch_entity(
    entity_id: int,
    body: EntityUpdate,
    svc: EntityService = Depends(get_entity_service),
):
    return await svc.update(entity_id, body)


@router.patch(
    "/{entity_id}/controls",
    response_model=EntityOut,
    summary="Update entity check/notify controls",
)
async def patch_entity_controls(
    entity_id: int,
    body: EntityControlsUpdate,
    svc: EntityService = Depends(get_entity_service),
):
    """Dashboard toggles: only check_enabled / notify_enabled."""
    entity = await svc.patch_controls(entity_id, body)
    return entity_out_dict(entity)


@router.delete(
    "/{entity_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete entity",
)
async def delete_entity(
    entity_id: int,
    svc: EntityService = Depends(get_entity_service),
):
    await svc.delete(entity_id)
