"""Pause guarantee: once a pause request has returned, the affected targets start no
probe and send no notification, while PAUSED history rows are still written.

Covers every write path that can flip check_enabled, the notification choke
points, and the alert budget that a dropped alert must not burn.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

import app.services.entity as entity_module
import app.services.group as group_module
import app.services.pause_guard as pause_guard_module
import app.services.watcher as watcher_module
from app.checks.alert_state import (
    AlertDecision,
    decide_failure,
    load_state,
    refund_failure_alert,
    save_state,
    state_path,
)
from app.checks.base import CHECKER_REGISTRY, BaseChecker
from app.core import check_control
from app.core.check_control import (
    check_control_lock,
    check_enabled_change,
    is_entity_blocked,
    set_entities_paused,
)
from app.core.models.check_result import CheckResult
from app.enums.status_type import Status
from app.schemas.entity import EntityControlsUpdate
from app.schemas.group import GroupControlsUpdate, GroupUpdate
from app.services.notify_rate_gate import TokenBucket
from app.services.watcher import Watcher


@pytest.fixture(autouse=True)
def _clean_gate():
    check_control._blocked_entities.clear()
    check_control._active_tasks.clear()
    yield
    check_control._blocked_entities.clear()
    check_control._active_tasks.clear()


# --------------------------------------------------------------------------
# Pure helpers
# --------------------------------------------------------------------------


def test_refund_restores_budget_only_when_state_has_not_moved_on():
    state = {"fail_count": 0, "alert_count": 0, "last_alert": 111}
    decision = decide_failure(state, max_alert=7, intervals=[0, 5], now=10_000)
    assert decision.send and state["alert_count"] == 1
    assert decision.prev_last_alert == 111

    assert refund_failure_alert(state, decision) is True
    assert state["alert_count"] == 0 and state["last_alert"] == 111
    assert state["fail_count"] == 1  # an observed failure stays counted

    # A later decision must never be clobbered by a stale refund.
    state["alert_count"] = 3
    assert refund_failure_alert(state, decision) is False
    assert state["alert_count"] == 3

    not_sent = AlertDecision(False, "x", 1, 0, None, None)
    assert refund_failure_alert(state, not_sent) is False
    assert refund_failure_alert(state, None) is False


def test_token_bucket_give_back_is_capped_and_noop_when_disabled():
    bucket = TokenBucket(60, burst=2)
    assert bucket.take_if_available() and bucket.take_if_available()
    bucket.give_back()
    assert bucket.tokens >= 1.0
    bucket.give_back()
    bucket.give_back()
    assert bucket.tokens <= bucket.capacity

    disabled = TokenBucket(0)
    disabled.give_back()  # must not raise
    assert disabled.take_if_available()


# --------------------------------------------------------------------------
# check_enabled_change: the single gate for every write path
# --------------------------------------------------------------------------


def test_change_without_check_enabled_takes_no_lock():
    async def scenario():
        async with check_control_lock():
            # Lock is held elsewhere; a non-pause write must not wait for it.
            async with asyncio.timeout(1):
                async with check_enabled_change([1], None):
                    pass

    asyncio.run(scenario())


def test_pause_blocks_before_body_and_resume_unblocks_after_it():
    async def scenario():
        seen = {}
        async with check_enabled_change([1, 2], False):
            seen["during_pause"] = is_entity_blocked(1) and is_entity_blocked(2)
        assert seen["during_pause"] and is_entity_blocked(1)

        async with check_enabled_change([1], True):
            seen["during_resume"] = is_entity_blocked(1)
        # Still closed while the commit has not finished, open afterwards.
        assert seen["during_resume"] is True
        assert not is_entity_blocked(1) and is_entity_blocked(2)

    asyncio.run(scenario())


def test_failed_pause_restores_previous_gate_and_failed_resume_keeps_it():
    async def scenario():
        async with check_enabled_change([1], False):
            pass  # entity 1 was already paused before

        with pytest.raises(RuntimeError):
            async with check_enabled_change([1, 2], False):
                raise RuntimeError("commit failed")
        assert is_entity_blocked(1), "an already-paused entity must stay blocked"
        assert not is_entity_blocked(2), "a failed pause must not leave a block behind"

        with pytest.raises(RuntimeError):
            async with check_enabled_change([1], True):
                raise RuntimeError("commit failed")
        assert is_entity_blocked(1), "the DB still says paused, so the gate stays closed"

    asyncio.run(scenario())


def test_ids_are_resolved_while_the_lock_is_held():
    async def scenario():
        async def member_ids():
            assert check_control._control_lock.locked()
            return [5, 6]

        async with check_enabled_change(member_ids, False):
            assert is_entity_blocked(5) and is_entity_blocked(6)

    asyncio.run(scenario())


# --------------------------------------------------------------------------
# Service paths (no database): group Pause All, entity pause/resume, delete
# --------------------------------------------------------------------------


class _Rows(list):
    def all(self):
        return list(self)


def _group_db(member_ids, on_commit=None):
    db = MagicMock()
    db.scalars = AsyncMock(return_value=_Rows(member_ids))
    db.execute = AsyncMock()
    db.refresh = AsyncMock()
    db.rollback = AsyncMock()
    db.commit = AsyncMock(side_effect=on_commit)
    return db


def test_pause_all_blocks_members_before_the_commit(monkeypatch):
    async def scenario():
        blocked_at_commit = []

        async def on_commit():
            blocked_at_commit.append(is_entity_blocked(1) and is_entity_blocked(2))

        db = _group_db([1, 2], on_commit)
        await group_module.patch_controls_many(db, [10], GroupControlsUpdate(check_enabled=False))
        assert blocked_at_commit == [True]
        assert is_entity_blocked(1) and is_entity_blocked(2)

        await group_module.patch_controls_many(db, [10], GroupControlsUpdate(check_enabled=True))
        assert not is_entity_blocked(1) and not is_entity_blocked(2)

    asyncio.run(scenario())


def test_failed_pause_all_commit_rolls_the_gate_back():
    async def scenario():
        db = _group_db([1, 2], AsyncMock(side_effect=RuntimeError("db down")))
        with pytest.raises(RuntimeError):
            await group_module.patch_controls_many(db, [10], GroupControlsUpdate(check_enabled=False))
        db.rollback.assert_awaited()
        assert not is_entity_blocked(1) and not is_entity_blocked(2)

    asyncio.run(scenario())


def test_update_group_pause_uses_the_same_gate(monkeypatch):
    async def scenario():
        group = SimpleNamespace(id=10, check_enabled=True)
        monkeypatch.setattr(group_module, "get_group_admin", AsyncMock(return_value=group))
        db = _group_db([1, 2])
        await group_module.update_group(db, 10, GroupUpdate(check_enabled=False))
        assert is_entity_blocked(1) and is_entity_blocked(2)
        await group_module.update_group(db, 10, GroupUpdate(check_enabled=True))
        assert not is_entity_blocked(1)

    asyncio.run(scenario())


def _entity_service(on_commit=None):
    db = MagicMock()
    db.commit = AsyncMock(side_effect=on_commit)
    db.rollback = AsyncMock()
    db.refresh = AsyncMock()
    db.delete = AsyncMock()
    service = entity_module.EntityService(db)
    obj = SimpleNamespace(
        id=1, check_enabled=True, check_type="HTTP", interval=60, max_age_minutes=None,
        updated_at=None, last_change_time=None,
    )
    service.get = AsyncMock(return_value=obj)
    return service, db


def test_single_entity_pause_and_resume_go_through_the_gate():
    async def scenario():
        seen = []

        async def on_commit():
            seen.append(is_entity_blocked(1))

        service, _ = _entity_service(on_commit)
        await service.patch_controls(1, EntityControlsUpdate(check_enabled=False))
        assert seen == [True] and is_entity_blocked(1)

        await service.patch_controls(1, EntityControlsUpdate(check_enabled=True))
        assert not is_entity_blocked(1)

    asyncio.run(scenario())


def test_reenabling_one_entity_after_a_group_pause_lifts_only_its_own_block():
    """Regression: the single-entity override must not stay blocked until restart."""

    async def scenario():
        await group_module.patch_controls_many(
            _group_db([1, 2]), [10], GroupControlsUpdate(check_enabled=False)
        )
        assert is_entity_blocked(1) and is_entity_blocked(2)

        service, _ = _entity_service()
        await service.patch_controls(1, EntityControlsUpdate(check_enabled=True))
        assert not is_entity_blocked(1)
        assert is_entity_blocked(2)

    asyncio.run(scenario())


def test_entity_update_that_leaves_check_enabled_alone_does_not_touch_the_gate():
    async def scenario():
        async with check_enabled_change([1], False):
            pass
        service, _ = _entity_service()
        async with check_control_lock():  # would deadlock if update() took the lock
            async with asyncio.timeout(1):
                await service.patch_controls(1, EntityControlsUpdate(notify_enabled=False))
        assert is_entity_blocked(1)

    asyncio.run(scenario())


def test_failed_entity_pause_commit_leaves_no_block():
    async def scenario():
        service, db = _entity_service(AsyncMock(side_effect=RuntimeError("db down")))
        with pytest.raises(RuntimeError):
            await service.patch_controls(1, EntityControlsUpdate(check_enabled=False))
        db.rollback.assert_awaited()
        assert not is_entity_blocked(1)

    asyncio.run(scenario())


def test_deleting_an_entity_clears_its_gate_entry():
    async def scenario():
        async with check_enabled_change([1], False):
            pass
        service, _ = _entity_service()
        await service.delete(1)
        assert not is_entity_blocked(1)

    asyncio.run(scenario())


# --------------------------------------------------------------------------
# Watcher: notification choke points and alert budget
# --------------------------------------------------------------------------


class _AlertingChecker(BaseChecker):
    """Fails once and spends the alert budget the way the real checkers do."""

    CHECK_TYPE = "PAUSE_GUARANTEE"
    hang_after_decision = False
    ingest_skipped_value: str | None = None

    async def check(self, session, item, in_dnd, in_maintenance):
        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        send = self.on_failure(state, item, in_dnd, in_maintenance)
        save_state(state_file, state)
        if self.hang_after_decision:
            await asyncio.Event().wait()  # stands for the post_status() await
        if self.ingest_skipped_value:
            self.ingest_skipped = self.ingest_skipped_value
        return CheckResult(
            triggered=send,
            status=Status.ABNORMAL,
            event="reachability",
            message="down",
            data={"title": "Down", "content": "target is down"},
        )


@pytest.fixture
def alerting(monkeypatch, tmp_path):
    monkeypatch.setattr(_AlertingChecker, "STATE_DIR", tmp_path, raising=False)
    monkeypatch.setitem(CHECKER_REGISTRY, "PAUSE_GUARANTEE", _AlertingChecker)
    monkeypatch.setattr(_AlertingChecker, "hang_after_decision", False)
    monkeypatch.setattr(_AlertingChecker, "ingest_skipped_value", None)
    monkeypatch.setattr(BaseChecker, "can_notify", lambda self, *a, **k: True)

    bucket = TokenBucket(60, burst=1)
    monkeypatch.setattr("app.checks.base.get_rate_bucket", lambda *a, **k: bucket)
    monkeypatch.setattr(watcher_module, "get_rate_bucket", lambda *a, **k: bucket)

    notify = AsyncMock()
    monkeypatch.setattr(watcher_module.notification_manager, "notify", notify)

    db_state = {"check_enabled": True}

    async def fake_read(entity_id):
        return db_state["check_enabled"]

    monkeypatch.setattr(pause_guard_module, "read_check_enabled", fake_read)

    recorder = MagicMock()
    watcher = Watcher()
    watcher._recorder = recorder
    item = {
        "id": 801, "entity_id": 801, "name": "alerting", "url": "https://example.invalid",
        "check_type": "PAUSE_GUARANTEE", "check_enabled": True, "notify_enabled": True,
        "interval": 60,
    }
    return SimpleNamespace(
        watcher=watcher, item=item, notify=notify, bucket=bucket, db=db_state,
        recorder=recorder, state_file=state_path(tmp_path, item),
    )


def _delivery_statuses(recorder):
    return [c.kwargs["status"] for c in recorder.record_delivery.call_args_list]


def test_control_case_an_enabled_target_still_alerts(alerting):
    asyncio.run(alerting.watcher.check_target_items([alerting.item]))
    alerting.notify.assert_awaited_once()
    assert load_state(alerting.state_file)["alert_count"] == 1
    assert _delivery_statuses(alerting.recorder) == ["sent"]


def test_notifier_reporting_false_is_recorded_as_failed_not_sent(alerting):
    # NotificationManager swallows channel errors/timeouts and returns False.
    alerting.notify.return_value = False

    asyncio.run(alerting.watcher.check_target_items([alerting.item]))

    alerting.notify.assert_awaited_once()
    assert _delivery_statuses(alerting.recorder) == ["failed"]
    kwargs = alerting.recorder.record_delivery.call_args.kwargs
    assert kwargs["error"] == watcher_module.SEND_FAILED_ERROR


def test_notifier_returning_true_is_recorded_as_sent_without_error(alerting):
    alerting.notify.return_value = True

    asyncio.run(alerting.watcher.check_target_items([alerting.item]))

    assert _delivery_statuses(alerting.recorder) == ["sent"]
    assert alerting.recorder.record_delivery.call_args.kwargs["error"] is None


def test_pause_landing_after_the_probe_drops_the_alert_and_keeps_the_budget(alerting):
    alerting.db["check_enabled"] = False  # Pause All committed while the probe was running

    asyncio.run(alerting.watcher.check_target_items([alerting.item]))

    alerting.notify.assert_not_awaited()
    state = load_state(alerting.state_file)
    assert state["alert_count"] == 0 and state["last_alert"] == 0
    assert state["fail_count"] == 1
    assert alerting.bucket.tokens >= 1.0, "the rate-limit token must be given back"
    assert _delivery_statuses(alerting.recorder) == ["suppressed"]
    kwargs = alerting.recorder.record_delivery.call_args.kwargs
    assert kwargs["suppress_reason"] == "entity_paused"
    assert "error" not in kwargs, "a suppression reason is not an error"
    alerting.recorder.observe.assert_not_called()


def test_discarded_ingest_result_never_notifies_even_if_the_target_was_resumed(alerting, monkeypatch):
    monkeypatch.setattr(_AlertingChecker, "ingest_skipped_value", "entity_paused")
    alerting.db["check_enabled"] = True  # pause + quick resume: DB looks enabled again

    asyncio.run(alerting.watcher.check_target_items([alerting.item]))

    alerting.notify.assert_not_awaited()
    assert load_state(alerting.state_file)["alert_count"] == 0


def test_pause_during_the_database_check_is_caught_by_the_final_in_memory_gate(alerting, monkeypatch):
    async def read_then_pause(entity_id):
        # The DB still says enabled, then Pause All starts before the send.
        async with check_control_lock():
            await set_entities_paused([entity_id], True)
        return True

    monkeypatch.setattr(pause_guard_module, "read_check_enabled", read_then_pause)
    # The pause cancels the registered probe task only; the in-memory gate is
    # what stops the send, so run the item without task registration.
    alerting.item["check_enabled"] = False  # skips registration, keeps the notify path
    monkeypatch.setattr(BaseChecker, "short_circuit_if_needed", AsyncMock(return_value=None))

    asyncio.run(alerting.watcher.check_target_items([alerting.item]))

    alerting.notify.assert_not_awaited()
    assert load_state(alerting.state_file)["alert_count"] == 0


def test_in_flight_probe_cancelled_by_pause_does_not_burn_the_alert_budget(alerting, monkeypatch):
    monkeypatch.setattr(_AlertingChecker, "hang_after_decision", True)

    async def scenario():
        dispatch = asyncio.create_task(alerting.watcher.check_target_items([alerting.item]))
        for _ in range(100):  # wait until the decision was made and the probe hangs
            await asyncio.sleep(0.01)
            if alerting.state_file.exists() and load_state(alerting.state_file)["alert_count"] == 1:
                break
        assert load_state(alerting.state_file)["alert_count"] == 1

        async with check_enabled_change([801], False):
            pass  # cancels and awaits the in-flight probe

        await asyncio.wait_for(dispatch, timeout=2)

    asyncio.run(scenario())

    alerting.notify.assert_not_awaited()
    state = load_state(alerting.state_file)
    assert state["alert_count"] == 0 and state["last_alert"] == 0
    assert alerting.bucket.tokens >= 1.0


def test_stale_snapshot_after_entity_level_pause_starts_no_probe(alerting, monkeypatch):
    probes = []
    monkeypatch.setattr(
        _AlertingChecker, "check",
        lambda self, *a, **k: probes.append(1) or asyncio.sleep(0),
    )

    async def scenario():
        service, _ = _entity_service()
        service.get.return_value.id = 801
        await service.patch_controls(801, EntityControlsUpdate(check_enabled=False))
        await alerting.watcher.check_target_items([alerting.item])  # stale: check_enabled=True

    asyncio.run(scenario())
    assert probes == []


def test_post_status_records_an_ingest_side_pause_discard():
    async def scenario():
        checker = _AlertingChecker()

        class Resp:
            async def json(self, content_type=None):
                return {"success": True, "skipped": "entity_paused"}

        await checker._note_ingest_skip(Resp())
        assert checker.ingest_skipped == "entity_paused"

        other = _AlertingChecker()

        class Plain:
            async def json(self, content_type=None):
                return {"success": True}

        await other._note_ingest_skip(Plain())
        assert other.ingest_skipped is None

    asyncio.run(scenario())
