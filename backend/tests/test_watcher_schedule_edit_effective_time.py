"""Unit tests for schedule-edit / boundary helpers in watcher_task."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from app.enums.status_type import Status
from app.tasks.scheduler_queue import ScheduleQueue
from app.tasks.watcher_task import (
    _collect_transitions_for_status,
    _inject_boundary_checks,
    _split_recent_boundaries,
    _time_window_fingerprints,
)


TZ = timezone(timedelta(hours=8))


def _dt(h, m=0, s=0):
    return datetime(2026, 11, 26, h, m, s, tzinfo=TZ)


def test_collect_transitions_without_edit_uses_full_window():
    last = _dt(9, 50)
    now = _dt(10, 20)
    with patch("app.tasks.watcher_task.transitions_between", return_value=[_dt(10, 0)]) as tb:
        out = _collect_transitions_for_status(
            Status.MAINTENANCE, last_eval=last, now_wall=now, edit_at=None
        )
    tb.assert_called_once_with(Status.MAINTENANCE, last, now)
    assert out == [_dt(10, 0)]


def test_collect_transitions_with_edit_does_not_query_before_edit():
    last = _dt(9, 50)
    edit = _dt(10, 10)
    now = _dt(10, 20)
    with patch(
        "app.tasks.watcher_task.transitions_between",
        return_value=[],
    ) as tb:
        out = _collect_transitions_for_status(
            Status.MAINTENANCE, last_eval=last, now_wall=now, edit_at=edit
        )
    tb.assert_called_once_with(Status.MAINTENANCE, edit, now)
    assert out == [edit]


def test_collect_transitions_with_edit_includes_post_edit_boundaries():
    last = _dt(9, 50)
    edit = _dt(10, 10)
    now = _dt(11, 5)
    end = _dt(11, 0)
    with patch(
        "app.tasks.watcher_task.transitions_between",
        return_value=[end],
    ):
        out = _collect_transitions_for_status(
            Status.DND, last_eval=last, now_wall=now, edit_at=edit
        )
    assert out == [edit, end]


def test_boundary_injection_preserves_natural_due_timestamp():
    boundary = _dt(10, 0)
    natural_due = _dt(10, 0, 1)
    item = {"id": 1, "_scheduled_at": natural_due}
    due = {natural_due: [item]}

    class Queue:
        def __init__(self):
            self.calls = []

        def force_all_at(self, **kwargs):
            self.calls.append(kwargs)
            return []

    queue = Queue()
    _inject_boundary_checks(
        queue,
        due,
        [boundary],
        now_mono=100.0,
        wall_now=_dt(10, 0, 2),
    )

    assert due == {natural_due: [item]}
    assert item["_scheduled_at"] == natural_due
    assert queue.calls[0]["scheduled_at"] == boundary
    assert queue.calls[0]["exclude_ids"] == set()


def test_boundary_injection_deduplicates_only_exact_boundary_due():
    boundary = _dt(10, 0)
    due = {boundary: [{"id": 7, "_scheduled_at": boundary}]}

    class Queue:
        def __init__(self):
            self.calls = []

        def force_all_at(self, **kwargs):
            self.calls.append(kwargs)
            return []

    queue = Queue()
    _inject_boundary_checks(
        queue,
        due,
        [boundary],
        now_mono=100.0,
        wall_now=boundary,
    )

    assert queue.calls[0]["exclude_ids"] == {7}
    assert len(due[boundary]) == 1


def test_time_window_fingerprint_ignores_rule_ids_and_order():
    maint_a = {
        "enabled": True,
        "rules": [
            {"id": "a", "type": "time_window", "schedule": "10:00-11:00"},
            {"id": "b", "type": "time_window", "schedule": "22:00-23:00"},
        ],
    }
    maint_equivalent = {
        "enabled": True,
        "rules": [
            {"id": "new-b", "type": "time_window", "schedule": "22:00-23:00"},
            {"id": "new-a", "type": "time_window", "schedule": "10:00-11:00"},
        ],
    }
    dnd = {"enabled": False, "rules": []}

    with patch("app.tasks.watcher_task.cfg") as cfg:
        cfg.get_maintenance.return_value = maint_a
        cfg.get_do_not_disturb.return_value = dnd
        fp1 = _time_window_fingerprints()

        cfg.get_maintenance.return_value = maint_equivalent
        assert _time_window_fingerprints() == fp1


def test_time_window_fingerprint_detects_behavior_changes():
    maint_a = {
        "enabled": True,
        "rules": [{"id": "a", "type": "time_window", "schedule": "10:00-11:00"}],
    }
    maint_changed = {
        "enabled": True,
        "rules": [{"id": "b", "type": "time_window", "schedule": "12:00-13:00"}],
    }
    dnd = {"enabled": False, "rules": []}

    with patch("app.tasks.watcher_task.cfg") as cfg:
        cfg.get_maintenance.return_value = maint_a
        cfg.get_do_not_disturb.return_value = dnd
        fp1 = _time_window_fingerprints()

        cfg.get_maintenance.return_value = maint_changed
        assert _time_window_fingerprints() != fp1

        cfg.get_maintenance.return_value = maint_a
        cfg.get_do_not_disturb.return_value = {
            "enabled": True,
            "rules": [{"id": "d", "type": "time_window", "schedule": "22:00-06:00"}],
        }
        assert _time_window_fingerprints() != fp1


def test_disabled_schedule_ignores_dormant_rule_changes():
    disabled_a = {
        "enabled": False,
        "rules": [{"id": "a", "type": "time_window", "schedule": "10:00-11:00"}],
    }
    disabled_b = {
        "enabled": False,
        "rules": [{"id": "b", "type": "time_window", "schedule": "12:00-13:00"}],
    }
    dnd = {"enabled": False, "rules": []}

    with patch("app.tasks.watcher_task.cfg") as cfg:
        cfg.get_maintenance.return_value = disabled_a
        cfg.get_do_not_disturb.return_value = dnd
        fp1 = _time_window_fingerprints()

        cfg.get_maintenance.return_value = disabled_b
        assert _time_window_fingerprints() == fp1


def test_time_window_fingerprints_track_maintenance_and_dnd_independently():
    maintenance_a = {
        "enabled": True,
        "rules": [{"id": "m", "type": "time_window", "schedule": "10:00-11:00"}],
    }
    maintenance_b = {
        "enabled": True,
        "rules": [{"id": "m2", "type": "time_window", "schedule": "12:00-13:00"}],
    }
    dnd_a = {
        "enabled": True,
        "rules": [{"id": "d", "type": "time_window", "schedule": "22:00-23:00"}],
    }

    with patch("app.tasks.watcher_task.cfg") as cfg:
        cfg.get_maintenance.return_value = maintenance_a
        cfg.get_do_not_disturb.return_value = dnd_a
        original = _time_window_fingerprints()

        cfg.get_maintenance.return_value = maintenance_b
        maintenance_only = _time_window_fingerprints()
        assert maintenance_only[0] != original[0]
        assert maintenance_only[1] == original[1]

        cfg.get_maintenance.return_value = maintenance_a
        cfg.get_do_not_disturb.return_value = {
            "enabled": True,
            "rules": [{"id": "d2", "type": "time_window", "schedule": "23:00-23:30"}],
        }
        dnd_only = _time_window_fingerprints()
        assert dnd_only[0] == original[0]
        assert dnd_only[1] != original[1]


def test_force_all_at_checks_each_boundary_without_duplicate_heap_entries():
    queue = ScheduleQueue()
    wall_now = _dt(10, 0)
    queue.sync(
        [{"id": 1, "interval": 120}, {"id": 2, "interval": 120}],
        now=100.0,
        wall_now=wall_now,
    )

    first_boundary = _dt(10, 5)
    second_boundary = _dt(10, 10)
    first = queue.force_all_at(
        scheduled_at=first_boundary,
        now=101.0,
        wall_now=wall_now,
        exclude_ids={2},
    )
    second = queue.force_all_at(
        scheduled_at=second_boundary,
        now=101.0,
        wall_now=wall_now,
        exclude_ids={2},
    )

    assert [item["id"] for item in first] == [1]
    assert [item["id"] for item in second] == [1]
    assert first[0]["_scheduled_at"] == first_boundary
    assert second[0]["_scheduled_at"] == second_boundary

    # Two original tuples plus one replacement tuple for target 1.
    # Repeated boundaries must not append another identical replacement.
    assert len(queue._heap) == 3
    assert queue._entries[1].next_run_at == 221.0
    assert queue._entries[2].next_run_at == 100.0
    assert queue._entries[2].next_run_wall == wall_now


def test_collect_transitions_edit_that_changes_no_state_omits_the_edit_instant():
    last = _dt(9, 50)
    edit = _dt(10, 10)
    now = _dt(11, 5)
    end = _dt(11, 0)
    with patch("app.tasks.watcher_task.transitions_between", return_value=[end]) as tb:
        out = _collect_transitions_for_status(
            Status.MAINTENANCE,
            last_eval=last,
            now_wall=now,
            edit_at=edit,
            include_edit_instant=False,
        )
    tb.assert_called_once_with(Status.MAINTENANCE, edit, now)
    assert out == [end], "later boundaries from the new rules still count"


def test_collect_transitions_edit_that_changes_no_state_and_no_later_boundary_is_empty():
    with patch("app.tasks.watcher_task.transitions_between", return_value=[]):
        out = _collect_transitions_for_status(
            Status.DND,
            last_eval=_dt(9, 50),
            now_wall=_dt(10, 20),
            edit_at=_dt(10, 10),
            include_edit_instant=False,
        )
    assert out == []


def test_split_recent_boundaries_splits_by_age_and_keeps_order():
    now = _dt(12, 0)
    times = [_dt(9, 0), _dt(11, 53), _dt(11, 58), _dt(12, 0)]

    recent, stale = _split_recent_boundaries(times, now, max_age=timedelta(minutes=5))

    assert recent == [_dt(11, 58), _dt(12, 0)]
    assert stale == [_dt(9, 0), _dt(11, 53)]


def test_a_boundary_exactly_at_the_max_age_is_still_recent():
    now = _dt(12, 0)
    recent, stale = _split_recent_boundaries([_dt(11, 55)], now, max_age=timedelta(minutes=5))
    assert (recent, stale) == ([_dt(11, 55)], [])
