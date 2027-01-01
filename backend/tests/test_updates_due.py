"""Unit tests for update-check due logic (interval / clock / system)."""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import patch

from app.updates.due import interval_hours, is_check_due, next_clock_after


def test_interval_hours_hours_and_days_bounds():
    assert interval_hours({"interval_unit": "hours", "interval_value": 6}) == 6
    assert interval_hours({"interval_unit": "days", "interval_value": 2}) == 48
    assert interval_hours({"interval_unit": "hours", "interval_value": 999}) == 168
    assert interval_hours({"interval_unit": "days", "interval_value": 99}) == 30 * 24
    assert interval_hours({"interval_unit": "hours", "interval_value": 0}) == 1
    assert interval_hours({}) == 6


def test_interval_mode_due_when_never_attempted():
    prefs = {"mode": "interval", "interval_unit": "hours", "interval_value": 6}
    assert is_check_due(prefs, {"last_attempt_at": 0}, source="task") is True


def test_interval_mode_not_due_inside_window():
    now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    prefs = {"mode": "interval", "interval_unit": "hours", "interval_value": 6}
    state = {"last_attempt_at": now_ms - 60_000}
    assert is_check_due(prefs, state, source="task") is False


def test_interval_mode_due_after_window():
    now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    prefs = {"mode": "interval", "interval_unit": "hours", "interval_value": 1}
    state = {"last_attempt_at": now_ms - 2 * 3600 * 1000}
    assert is_check_due(prefs, state, source="task") is True


def test_system_mode_only_system_or_manual_sources():
    prefs = {"mode": "system"}
    state = {"last_attempt_at": 0}
    assert is_check_due(prefs, state, source="task") is False
    assert is_check_due(prefs, state, source="page") is False
    assert is_check_due(prefs, state, source="system") is True
    assert is_check_due(prefs, state, source="manual") is True


def test_force_always_due():
    prefs = {"mode": "system"}
    assert is_check_due(prefs, {}, force=True, source="task") is True

def test_cron_mode_due_after_next_trigger():
    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            base = datetime(2027, 1, 15, 11, 0, 0)
            if tz is not None:
                return base.replace(tzinfo=tz)
            return base

    prefs = {"mode": "cron", "cron": "0 */2 * * *"}
    last = int(datetime(2027, 1, 15, 8, 0, tzinfo=timezone.utc).timestamp() * 1000)
    with patch("app.updates.due.datetime", FixedDatetime):
        assert is_check_due(prefs, {"last_attempt_at": last}, source="task") is True


def test_next_clock_after_future_slot_today():
    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            base = datetime(2027, 1, 15, 9, 0, 0)
            if tz is not None:
                return base.replace(tzinfo=tz)
            return base

    with patch("app.updates.due.datetime", FixedDatetime):
        due_ms = next_clock_after(0, "10:30", "day")
        due = datetime.fromtimestamp(due_ms / 1000.0)
        assert due.hour == 10 and due.minute == 30


def test_next_clock_after_past_slot_without_attempt_is_due_now_slot():
    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            base = datetime(2027, 1, 15, 18, 0, 0)
            if tz is not None:
                return base.replace(tzinfo=tz)
            return base

    with patch("app.updates.due.datetime", FixedDatetime):
        due_ms = next_clock_after(0, "10:30", "day")
        due = datetime.fromtimestamp(due_ms / 1000.0)
        assert due.hour == 10 and due.minute == 30
        assert due.day == 15


def test_clock_mode_due_matches_next_clock():
    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            base = datetime(2027, 1, 15, 11, 0, 0)
            if tz is not None:
                return base.replace(tzinfo=timezone.utc if tz is timezone.utc else tz)
            return base

        @classmethod
        def fromtimestamp(cls, ts, tz=None):
            return datetime.fromtimestamp(ts, tz=tz)

    prefs = {"mode": "clock", "clock_time": "10:30", "clock_period": "day"}
    with patch("app.updates.due.datetime", FixedDatetime):
        assert is_check_due(prefs, {"last_attempt_at": 0}, source="task") is True
