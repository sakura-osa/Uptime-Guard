"""Background loop: run scheduled GitHub release checks."""

from __future__ import annotations

import asyncio

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.updates.service import run_check_if_due

log = get_logger(__name__)
env = get_env_provider()


async def update_check_task() -> None:
    """Poll due logic on a short interval; actual GitHub calls only when due."""
    poll = env.get_int_min("UG_UPDATE_CHECK_POLL_SECONDS", 60, minimum=15)
    # Stagger startup so boot is not competing with watcher.
    await asyncio.sleep(min(30, poll))
    log.info("update-check task started poll=%ss", poll)
    while True:
        try:
            result = await run_check_if_due(source="task")
            if result and result.get("update_available"):
                log.info(
                    "update available current=%s latest=%s",
                    result.get("current_version"),
                    (result.get("state") or {}).get("latest", {}).get("tag"),
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("update-check task iteration failed: %s", exc)
        await asyncio.sleep(poll)
