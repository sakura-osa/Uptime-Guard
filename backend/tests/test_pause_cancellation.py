"""Pause controls must stop active and stale queued probes without blocking PAUSED writes."""

from __future__ import annotations

import asyncio

from app.checks.base import CHECKER_REGISTRY, BaseChecker
from app.core.check_control import check_control_lock, set_entities_paused
from app.enums.status_type import Status
from app.services.watcher import Watcher


def _item(*, check_enabled: bool = True) -> dict:
    return {
        "id": 701,
        "entity_id": 701,
        "name": "pause-regression",
        "url": "https://example.invalid",
        "check_enabled": check_enabled,
        "interval": 60,
    }


def test_pause_cancels_and_awaits_an_active_check(monkeypatch):
    async def scenario():
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def blocking_check(self, session, item, **kwargs):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        monkeypatch.setattr(Watcher, "check_target", blocking_check)
        watcher = Watcher()
        dispatch = asyncio.create_task(watcher.check_target_items([_item()]))
        await asyncio.wait_for(started.wait(), timeout=2)

        async with check_control_lock():
            await set_entities_paused([701], True)

        await asyncio.wait_for(dispatch, timeout=2)
        assert cancelled.is_set()

        # A stale queue snapshot cannot start another probe after Pause All.
        calls = []

        async def record_check(self, session, item, **kwargs):
            calls.append(item["entity_id"])

        monkeypatch.setattr(Watcher, "check_target", record_check)
        await watcher.check_target_items([_item()])
        assert calls == []

        # A newly loaded paused item remains eligible for its PAUSED write path.
        await watcher.check_target_items([_item(check_enabled=False)])
        assert calls == [701]

        async with check_control_lock():
            await set_entities_paused([701], False)

        await watcher.check_target_items([_item()])
        assert calls == [701, 701]

    asyncio.run(scenario())



def test_paused_status_write_is_preserved_while_entity_is_blocked(monkeypatch):
    class NeverProbeChecker(BaseChecker):
        async def check(self, session, item, in_dnd, in_maintenance):
            raise AssertionError("paused targets must not be probed")

    async def scenario():
        statuses = []

        async def record_status(self, session, item, status, message, start_time, *args, **kwargs):
            statuses.append(status)

        monkeypatch.setattr(BaseChecker, "post_status", record_status)
        monkeypatch.setitem(CHECKER_REGISTRY, "PAUSE_GATE_TEST", NeverProbeChecker)

        async with check_control_lock():
            await set_entities_paused([702], True)

        paused_item = {
            **_item(check_enabled=False),
            "id": 702,
            "entity_id": 702,
            "check_type": "PAUSE_GATE_TEST",
        }
        await Watcher().check_target_items([paused_item])
        assert statuses == [Status.PAUSED.value]

        async with check_control_lock():
            await set_entities_paused([702], False)

    asyncio.run(scenario())
