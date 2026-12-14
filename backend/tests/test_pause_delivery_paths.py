"""Every path that can send a notification must honor the pause guarantee.

1. Static guard: the only production call site that sends notifications is the
   Watcher. A new one (for example a dispatcher worker) fails this test until it is
   reviewed against design/.../DESIGN_..._v2.md section 5.7 and added below.
2. Every public Watcher entry point (scheduler, check-all, check-by-ids,
   check-by-groups) reaches the admission gate, so a stale snapshot is never probed.
"""

from __future__ import annotations

import ast
import asyncio
import inspect
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

import app.services.watcher as watcher_module
from app.checks.base import BaseChecker
from app.core import check_control
from app.core.check_control import check_enabled_change
from app.services.watcher import Watcher

APP_DIR = Path(watcher_module.__file__).resolve().parents[1]

# (file relative to app/, receiver, method) -> why it is allowed to send
ALLOWED_SEND_SITES = {
    ("services/watcher.py", "notification_manager", "notify"):
        "guarded by pause choke points #1 and #2 in Watcher.check_target",
    ("core/notifications/manager.py", "notification.notifier", "send"):
        "channel hand-off inside NotificationManager._send, reached only via notify()",
}
SEND_METHODS = {"notify", "notify_lite", "send", "async_notify"}
SEND_RECEIVER_HINTS = ("notification_manager", "notifier", "apprise", "_app")


def _send_calls():
    for path in sorted(APP_DIR.rglob("*.py")):
        rel = path.relative_to(APP_DIR).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                receiver = ast.unparse(node.func.value)
                if node.func.attr in SEND_METHODS and any(h in receiver for h in SEND_RECEIVER_HINTS):
                    yield rel, receiver, node.func.attr


def test_only_reviewed_call_sites_send_notifications():
    found = {(rel, receiver, method) for rel, receiver, method in _send_calls()}
    # apprise.py hands over to the library; it is the leaf of NotificationManager.
    found = {f for f in found if not f[0].endswith("core/notifications/apprise.py")}
    unexpected = found - set(ALLOWED_SEND_SITES)
    assert not unexpected, (
        f"New notification send site(s): {sorted(unexpected)}. Apply the pause rule "
        "(design v2 section 5.7: check delivery_blocked_by_pause right before the send, "
        "purge on pause, refund budget and token) and then add the site to ALLOWED_SEND_SITES."
    )
    assert {site for site in ALLOWED_SEND_SITES} <= found, "allow-list entry no longer exists; update it"


def test_watcher_checks_pause_before_it_sends():
    source = inspect.getsource(Watcher.check_target)
    drop_check = source.index("_pause_drop_reason(")
    final_gate = source.index("is_entity_blocked(")
    send = source.index("notification_manager.notify(")
    assert drop_check < final_gate < send


# --------------------------------------------------------------------------
# Entry points
# --------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _clean_gate():
    check_control._blocked_entities.clear()
    check_control._active_tasks.clear()
    yield
    check_control._blocked_entities.clear()
    check_control._active_tasks.clear()


ITEM = {"id": 901, "entity_id": 901, "name": "stale", "url": "https://example.invalid",
        "check_type": "HTTP", "check_enabled": True, "interval": 60}


def _entry_points(watcher):
    return {
        "scheduler": lambda: watcher.check_target_items([dict(ITEM)]),
        "check_all": watcher.check_all,
        "check_targets": lambda: watcher.check_targets([901]),
        "check_groups": lambda: watcher.check_groups([5]),
    }


@pytest.fixture
def stale_snapshot(monkeypatch):
    """Every loader hands out the stale item (check_enabled=True) a queue would hold."""
    for name in ("get_watch_targets", "get_watch_targets_by_ids", "get_watch_targets_by_group_ids"):
        monkeypatch.setattr(BaseChecker, name, AsyncMock(return_value=[dict(ITEM)]))
    monkeypatch.setattr(BaseChecker, "get_paused_targets", AsyncMock(return_value=[]))
    check = AsyncMock()
    monkeypatch.setattr(Watcher, "check_target", check)
    return check


@pytest.mark.parametrize("entry", ["scheduler", "check_all", "check_targets", "check_groups"])
def test_every_entry_point_skips_a_target_that_was_just_paused(stale_snapshot, entry):
    async def scenario():
        async with check_enabled_change([901], False):
            pass  # Pause committed; the loaders still return the stale snapshot
        await _entry_points(Watcher())[entry]()

    asyncio.run(scenario())
    stale_snapshot.assert_not_awaited()


@pytest.mark.parametrize("entry", ["scheduler", "check_all", "check_targets", "check_groups"])
def test_control_every_entry_point_checks_an_enabled_target(stale_snapshot, entry):
    asyncio.run(_entry_points(Watcher())[entry]())
    stale_snapshot.assert_awaited_once()
