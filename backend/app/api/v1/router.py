# app/api/v1/router.py
from fastapi import APIRouter

from app.api.v1 import (
    checkers,
    config,
    entities,
    groups,
    health,
    ingest,
    meta,
    notification_events,
    stats,
    system_info,
    updates,
)
from app.data_mgmt.router import router as data_mgmt_router

api_router = APIRouter()

# Health usually lives at the root path without the /api/v1 prefix
api_router.include_router(health.router, tags=["health"])

# Other business routes consistently use the /api/v1 prefix
api_router.include_router(ingest.router, prefix="/api/v1/ingest", tags=["ingest"])

api_router.include_router(entities.router, prefix="/api/v1/entities", tags=["entities"])

api_router.include_router(groups.router, prefix="/api/v1/groups", tags=["groups"])

api_router.include_router(config.router, prefix="/api/v1/config", tags=["config"])

api_router.include_router(
    meta.router,
    prefix="/api",
    tags=["meta"],
)

api_router.include_router(
    checkers.router,
    prefix="/api/v1/checkers",
    tags=["checkers"],
)

api_router.include_router(
    stats.router,
    prefix="/api/v1/stats",
    tags=["stats"],
)

api_router.include_router(system_info.router, prefix="/api/v1/system", tags=["system-info"])

api_router.include_router(updates.router, prefix="/api/v1/updates", tags=["updates"])

api_router.include_router(
    notification_events.router,
    prefix="/api/v1/notification-events",
    tags=["notification-events"],
)

# Schema backups: read-only catalog/verify/download, protected by the shared API token.
api_router.include_router(data_mgmt_router, prefix="/api/v1/data-mgmt", tags=["data-mgmt"])
