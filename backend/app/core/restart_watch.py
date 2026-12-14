"""Lets the data-management worker restart the application process (design v1.3, section 6.4).

The worker has no Docker socket. After it switched the system into maintenance, and again once a restore is over
(successfully or not), it writes `restart_requested` into <backups>/.dm/state.json. This loop - the only consumer -
notices the request, acknowledges it (clears the field, so the restarted process does not restart again) and stops
the process gracefully; `restart: unless-stopped` brings it back. The new process re-reads the database, rebuilds its
connection pool and caches, and - while a write lock or an unfinished restore is recorded - starts in the read-only
shell (see main.py / ops_state.boot_blocked).

A request written BEFORE this process started is stale (the restart it asked for already happened) and is only cleared.
"""

from __future__ import annotations

import asyncio
import os
import signal
from datetime import UTC, datetime

from app.core import ops_state
from app.core.logger import get_logger

log = get_logger(__name__)

POLL_SECONDS = 2.0
_STAMP = "%Y-%m-%dT%H:%M:%SZ"
PROCESS_STARTED_AT = datetime.now(UTC).strftime(_STAMP)


def pending_request(
    state: ops_state.OpsState, started_at: str = PROCESS_STARTED_AT
) -> dict | None:
    """The restart request that is addressed to this process, or None. Stale requests are cleared on the way."""
    request = state.snapshot().get("restart_requested")
    if not request:
        return None
    if (request.get("at") or "") >= started_at:
        return request

    def drop(doc: dict) -> None:
        current = doc.get("restart_requested")
        if current and (current.get("at") or "") < started_at:
            doc["restart_requested"] = None

    try:
        state.mutate(drop)
    except OSError as exc:  # read-only mount / unreadable file: harmless, it is ignored next time as well
        log.warning("cannot clear a stale restart request: %s", exc)
    return None


def acknowledge(state: ops_state.OpsState) -> bool:
    """Clear the request. False when that was not possible (then the process must NOT exit: it would loop)."""
    try:
        state.mutate(lambda doc: doc.update(restart_requested=None))
        return True
    except OSError as exc:
        log.error("cannot acknowledge the restart request (%s): not restarting", exc)
        return False


def stop_process() -> None:
    os.kill(os.getpid(), signal.SIGTERM)  # uvicorn: graceful shutdown, exit status 0


async def restart_watch_loop(
    state: ops_state.OpsState | None = None, *, poll_seconds: float = POLL_SECONDS, stop=stop_process
) -> None:
    state = state or ops_state.default_state()
    while True:
        try:
            request = await asyncio.to_thread(pending_request, state)
            if request is not None:
                log.warning(
                    "restart requested by %s (task %s): stopping the process so it is restarted",
                    request.get("set_by") or "unknown",
                    request.get("task_id") or "-",
                )
                if await asyncio.to_thread(acknowledge, state):
                    stop()
                    return
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a watcher must not die of a bad state file
            log.error("restart watcher: %s", exc)
        await asyncio.sleep(poll_seconds)
