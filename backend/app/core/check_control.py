"""In-process admission control and cancellation for paused entity checks."""

from __future__ import annotations

import asyncio
import inspect
from collections import defaultdict
from contextlib import asynccontextmanager
from typing import AsyncIterator, Awaitable, Callable, Iterable

_control_lock = asyncio.Lock()
_blocked_entities: set[int] = set()
_active_tasks: dict[int, set[asyncio.Task]] = defaultdict(set)


@asynccontextmanager
async def check_control_lock() -> AsyncIterator[None]:
    """Serialize check admission with DB-backed pause/unpause operations."""
    async with _control_lock:
        yield


def is_entity_blocked(entity_id: int) -> bool:
    return entity_id in _blocked_entities


def register_check_task(entity_id: int, task: asyncio.Task) -> None:
    _active_tasks[entity_id].add(task)


def unregister_check_task(entity_id: int, task: asyncio.Task) -> None:
    tasks = _active_tasks.get(entity_id)
    if tasks is None:
        return
    tasks.discard(task)
    if not tasks:
        _active_tasks.pop(entity_id, None)


async def set_entities_paused(entity_ids: list[int], paused: bool) -> None:
    """Update the in-memory admission gate and await cancellation of active probes.

    The caller must hold check_control_lock(). For a pause, call this before
    committing the DB update so cancellation begins immediately; if the DB
    update fails, clear the gate before releasing the lock. For a resume, call
    it only after the DB commit. Paused-status writers are not registered as
    probes and therefore are never cancelled here.
    """
    ids = {int(entity_id) for entity_id in entity_ids}
    if not ids:
        return

    if not paused:
        _blocked_entities.difference_update(ids)
        return

    _blocked_entities.update(ids)
    current = asyncio.current_task()
    tasks = {
        task
        for entity_id in ids
        for task in _active_tasks.get(entity_id, ())
        if task is not current and not task.done()
    }
    for task in tasks:
        task.cancel("entity paused")
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


@asynccontextmanager
async def check_enabled_change(
    entity_ids: Iterable[int] | Callable[[], Awaitable[Iterable[int]]],
    check_enabled: bool | None,
) -> AsyncIterator[None]:
    """Single entry point for any write that may flip Entity.check_enabled.

    Wrap the DB update AND its commit in this context manager. ``None`` means
    the write does not touch check_enabled: no lock is taken.

    - Pause (False): the lock is taken, the ids are blocked and their active
      probes are cancelled BEFORE the body runs. If the body raises (the DB
      transaction failed), the gate is restored to what it was before.
    - Resume (True): the gate is cleared only after the body completed, so a
      failed commit never opens a gate that the database still keeps closed.

    ``entity_ids`` may be a coroutine function, so the ids are resolved while
    the lock is held (a group's member list cannot change in between).
    """
    if check_enabled is None:
        yield
        return

    paused = not check_enabled
    async with _control_lock:
        raw_ids = entity_ids() if callable(entity_ids) else entity_ids
        if inspect.isawaitable(raw_ids):
            raw_ids = await raw_ids
        ids = {int(entity_id) for entity_id in raw_ids}
        already_blocked = ids & _blocked_entities

        if paused:
            await set_entities_paused(sorted(ids), True)
        try:
            yield
        except BaseException:
            if paused:
                await set_entities_paused(sorted(ids - already_blocked), False)
            raise
        if not paused:
            await set_entities_paused(sorted(ids), False)
