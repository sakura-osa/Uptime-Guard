"""Update-check API (phase 1). Container upgrade endpoints reserved for phase 2."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response

from app.data_mgmt.auth import require_admin_if_configured
from app.updates.service import get_update_status, run_check_if_due, run_forced_check

router = APIRouter()


@router.get("/status")
async def updates_status(response: Response) -> dict[str, Any]:
    """Current version, policy, last check state, and whether an update is available."""
    response.headers["Cache-Control"] = "no-store"
    return get_update_status()


async def _run_check(force: bool, source: str) -> dict[str, Any]:
    if force or source == "manual":
        return await run_forced_check()
    if source == "system":
        result = await run_check_if_due(source="system")
        return result or get_update_status()
    result = await run_check_if_due(source="task")
    return result or get_update_status()


@router.get("/check", dependencies=[Depends(require_admin_if_configured)])
async def updates_check_get(
    response: Response,
    force: bool = True,
    source: str = "manual",
) -> dict[str, Any]:
    """Run a release check (GET — same convention as /api/v1/checkers/* manual rechecks)."""
    response.headers["Cache-Control"] = "no-store"
    return await _run_check(force, source)


@router.post("/check", dependencies=[Depends(require_admin_if_configured)])
async def updates_check_post(
    response: Response,
    force: bool = True,
    source: str = "manual",
) -> dict[str, Any]:
    """Same as GET /check; POST kept for clients that prefer mutation semantics."""
    response.headers["Cache-Control"] = "no-store"
    return await _run_check(force, source)


@router.post("/upgrade", dependencies=[Depends(require_admin_if_configured)])
async def updates_upgrade() -> dict[str, Any]:
    """Phase 2 placeholder."""
    raise HTTPException(status_code=501, detail="Container upgrade is not implemented yet")
