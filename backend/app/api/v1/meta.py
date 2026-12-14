"""L0 meta — read-only deployment identity."""

from __future__ import annotations

from fastapi import APIRouter

from app.core.meta import get_meta
from app.core.settings_provider import get_settings_provider

router = APIRouter()


@router.get("/meta")
async def read_meta():
    """
    Public L0 identity + optional settings generation.
    Does not expose secrets or full settings.
    """
    meta = get_meta()
    sp = get_settings_provider()
    return {
        **meta,
        "config_generation": sp.generation,
    }
