"""Unit tests for app.core.schedule_rules (phase 1 of task_scheduler-improve-design)."""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from app.core.schedule_rules import (
    ScheduleRuleError,
    block_intervals,
    cron_min_interval_minutes,
    merge_intervals,
    normalize_schedule_block,
    parse_window_schedule,
    preview_triggers,
    rule_intervals,
    validate_cron_expression,
    ScheduleInterval,
    NormalizedRule,
)

TZ = ZoneInfo("Asia/Shanghai")
UTC = ZoneInfo("UTC")


def dt_local(y, m, d, hh, mm=0) -> datetime:
    return datetime(y, m, d, hh, mm, tzinfo=TZ)


# ---------------------------------------------------------------------------
# Bool / legacy / rules authority
# ---------------------------------------------------------------------------


def test_normalize_empty_block():
    b = normalize_schedule_block(None)
    assert b.enabled is False
    assert b.rules == []
    assert b.schedules == []


def test_normalize_legacy_schedules():
    b = normalize_schedule_block(
        {"enabled": True, "schedules": ["09:00-17:00 MON, TUE", "22:00-02:00"]}
    )
    assert b.enabled is True
    assert len(b.rules) == 2
    assert all(r.type == "time_window" for r in b.rules)
    assert b.schedules == ["09:00-17:00 MON, TUE", "22:00-02:00"]
    # Stable ids from content hash
    b2 = normalize_schedule_block(
        {"enabled": True, "schedules": ["09:00-17:00 MON, TUE", "22:00-02:00"]}
    )
    assert [r.id for r in b.rules] == [r.id for r in b2.rules]


def test_normalize_multi_segment_line_splits():
    """D3: one string with two ranges becomes two window rules."""
    b = normalize_schedule_block(
        {"enabled": True, "schedules": ["09:00-12:00 MON 13:00-17:00 TUE"]}
    )
    assert len(b.rules) == 2
    assert "09:00-12:00" in b.rules[0].schedule
    assert "13:00-17:00" in b.rules[1].schedule


def test_rules_key_empty_list_is_authoritative():
    """Empty rules list must NOT fall back to schedules."""
    b = normalize_schedule_block(
        {
            "enabled": False,
            "rules": [],
            "schedules": ["09:00-17:00"],
        }
    )
    assert b.rules == []
    assert b.schedules == []


def test_rules_key_present_ignores_schedules():
    b = normalize_schedule_block(
        {
            "enabled": True,
            "rules": [
                {"id": "w-1", "type": "time_window", "schedule": "10:00-11:00"},
            ],
            "schedules": ["should-be-ignored"],
        }
    )
    assert len(b.rules) == 1
    assert b.rules[0].schedule == "10:00-11:00"
    assert b.schedules == ["10:00-11:00"]


def test_enabled_string_false():
    b = normalize_schedule_block({"enabled": "false", "schedules": ["10:00-11:00"]})
    assert b.enabled is False


def test_enabled_string_true():
    b = normalize_schedule_block({"enabled": "true", "schedules": ["10:00-11:00"]})
    assert b.enabled is True


# ---------------------------------------------------------------------------
# Window parse
# ---------------------------------------------------------------------------


def test_parse_window_simple():
    start, end, days = parse_window_schedule("09:00-17:00")
    assert start.hour == 9 and end.hour == 17
    assert days is None


def test_parse_window_days():
    start, end, days = parse_window_schedule("09:00-17:00 MON, TUE")
    assert days == {0, 1}


def test_parse_window_rejects_multi_segment():
    with pytest.raises(ScheduleRuleError) as ei:
        parse_window_schedule("09:00-12:00 MON 13:00-17:00 TUE")
    assert ei.value.code == "window_schedule_invalid"


# ---------------------------------------------------------------------------
# Cron validation
# ---------------------------------------------------------------------------


def test_cron_valid_basic():
    assert validate_cron_expression("0 2 * * *") == "0 2 * * *"


def test_cron_rejects_six_fields():
    with pytest.raises(ScheduleRuleError) as ei:
        validate_cron_expression("0 0 2 * * *")
    assert ei.value.code == "cron_syntax_invalid"


def test_cron_rejects_macro():
    with pytest.raises(ScheduleRuleError) as ei:
        validate_cron_expression("@daily")
    assert ei.value.code == "cron_syntax_invalid"


def test_cron_rejects_question_and_w():
    with pytest.raises(ScheduleRuleError):
        validate_cron_expression("0 0 ? * *")
    with pytest.raises(ScheduleRuleError):
        validate_cron_expression("0 0 15W * *")


def test_cron_supports_L_and_hash():
    # N4: support L and #
    assert validate_cron_expression("0 0 L * *")
    assert validate_cron_expression("0 0 * * 5#1")
    assert validate_cron_expression("0 0 * * 5L")


def test_cron_never_fires():
    with pytest.raises(ScheduleRuleError) as ei:
        validate_cron_expression("0 0 31 2 *")
    assert ei.value.code in ("cron_never_fires", "cron_value_invalid")


def test_cron_normalize_whitespace():
    assert validate_cron_expression("  0   2  *  *  *  ") == "0 2 * * *"


def test_strict_cron_rule_in_block():
    with pytest.raises(ScheduleRuleError) as ei:
        normalize_schedule_block(
            {
                "enabled": True,
                "rules": [
                    {
                        "type": "cron_window",
                        "expression": "0 0 31 2 *",
                        "duration_minutes": 30,
                    }
                ],
            },
            strict=True,
        )
    assert ei.value.code in ("cron_never_fires", "cron_value_invalid")


def test_duration_bounds():
    with pytest.raises(ScheduleRuleError) as ei:
        normalize_schedule_block(
            {
                "enabled": True,
                "rules": [
                    {"type": "cron_window", "expression": "0 2 * * *", "duration_minutes": 0}
                ],
            },
            strict=True,
        )
    assert ei.value.code == "duration_invalid"

    with pytest.raises(ScheduleRuleError) as ei:
        normalize_schedule_block(
            {
                "enabled": True,
                "rules": [
                    {
                        "type": "cron_window",
                        "expression": "0 2 * * *",
                        "duration_minutes": 10081,
                    }
                ],
            },
            strict=True,
        )
    assert ei.value.code == "duration_too_long"


def test_unknown_field_rejected_strict():
    with pytest.raises(ScheduleRuleError) as ei:
        normalize_schedule_block(
            {
                "enabled": True,
                "rules": [
                    {
                        "type": "time_window",
                        "schedule": "10:00-11:00",
                        "extra": "nope",
                    }
                ],
            },
            strict=True,
        )
    assert ei.value.code == "rule_field_unknown"


def test_duplicate_ids_strict():
    with pytest.raises(ScheduleRuleError) as ei:
        normalize_schedule_block(
            {
                "enabled": True,
                "rules": [
                    {"id": "w-same", "type": "time_window", "schedule": "10:00-11:00"},
                    {"id": "w-same", "type": "time_window", "schedule": "12:00-13:00"},
                ],
            },
            strict=True,
        )
    assert ei.value.code == "rule_id_duplicate"


def test_mixed_rules():
    b = normalize_schedule_block(
        {
            "enabled": True,
            "rules": [
                {"id": "w-1", "type": "time_window", "schedule": "09:00-17:00 MON"},
                {
                    "id": "c-1",
                    "type": "cron_window",
                    "expression": "0 2 * * *",
                    "duration_minutes": 30,
                },
            ],
        },
        strict=True,
    )
    assert len(b.rules) == 2
    assert b.schedules == ["09:00-17:00 MON"]


# ---------------------------------------------------------------------------
# Interval generation & merge
# ---------------------------------------------------------------------------


def test_window_interval_basic():
    rule = NormalizedRule(id="w-1", type="time_window", schedule="10:00-11:00")
    lo = dt_local(2026, 9, 20, 0, 0)
    hi = dt_local(2026, 9, 21, 0, 0)
    intervals = rule_intervals(rule, lo, hi, tz=TZ)
    assert len(intervals) >= 1
    # 10:00-11:00 Asia/Shanghai on 2026-09-20
    assert any(
        i.start.astimezone(TZ).hour == 10 and i.end.astimezone(TZ).hour == 11
        for i in intervals
    )


def test_window_overnight():
    rule = NormalizedRule(id="w-1", type="time_window", schedule="22:00-02:00")
    lo = dt_local(2026, 9, 20, 20, 0)
    hi = dt_local(2026, 9, 21, 4, 0)
    intervals = rule_intervals(rule, lo, hi, tz=TZ)
    assert len(intervals) >= 1
    # Should cover 22:00 day0 → 02:00 day1
    assert any(
        i.start.astimezone(TZ).hour == 22 and i.end.astimezone(TZ).hour == 2
        for i in intervals
    )


def test_merge_overlapping():
    a = ScheduleInterval(dt_local(2026, 9, 20, 10), dt_local(2026, 9, 20, 12))
    b = ScheduleInterval(dt_local(2026, 9, 20, 11), dt_local(2026, 9, 20, 13))
    m = merge_intervals([a, b])
    assert len(m) == 1
    assert m[0].start == a.start
    assert m[0].end == b.end


def test_merge_adjacent():
    a = ScheduleInterval(dt_local(2026, 9, 20, 10), dt_local(2026, 9, 20, 12))
    b = ScheduleInterval(dt_local(2026, 9, 20, 12), dt_local(2026, 9, 20, 14))
    m = merge_intervals([a, b])
    assert len(m) == 1
    assert m[0].end == b.end


def test_cron_interval_daily():
    rule = NormalizedRule(
        id="c-1",
        type="cron_window",
        expression="0 2 * * *",
        duration_minutes=30,
    )
    lo = dt_local(2026, 9, 20, 0, 0)
    hi = dt_local(2026, 9, 23, 0, 0)
    intervals = rule_intervals(rule, lo, hi, tz=TZ)
    # Expect one per day at 02:00 for 30 min
    assert len(intervals) == 3
    for i in intervals:
        local_start = i.start.astimezone(TZ)
        assert local_start.hour == 2
        assert local_start.minute == 0
        assert (i.end - i.start) == timedelta(minutes=30)


def test_block_disabled_yields_empty():
    b = normalize_schedule_block(
        {"enabled": False, "schedules": ["10:00-11:00"]}
    )
    lo = dt_local(2026, 9, 20, 0)
    hi = dt_local(2026, 9, 21, 0)
    assert block_intervals(b, lo, hi, tz=TZ) == []


def test_preview_triggers():
    rows = preview_triggers("0 2 * * *", 30, count=3, from_dt=dt_local(2026, 9, 20, 0), tz=TZ)
    assert len(rows) == 3
    assert "start_local" in rows[0]
    assert "end_utc" in rows[0]


def test_cron_min_interval_default():
    # default is 1; cache may already be warm
    cron_min_interval_minutes.cache_clear()
    assert cron_min_interval_minutes() == 1
    cron_min_interval_minutes.cache_clear()


# ---------------------------------------------------------------------------
# prepare_time_windows_patch
# ---------------------------------------------------------------------------


def test_prepare_stores_rules_only_and_never_a_schedules_copy():
    from app.core.settings_defaults import prepare_time_windows_patch

    out = prepare_time_windows_patch(
        {
            "maintenance": {
                "enabled": True,
                "rules": [
                    {"type": "time_window", "schedule": "09:00-17:00 MON"},
                    {
                        "type": "cron_window",
                        "expression": "0 2 * * *",
                        "duration_minutes": 30,
                    },
                ],
            }
        },
        current={},
    )
    maint = out["maintenance"]
    assert "schedules" not in maint  # the only stored copy is `rules`
    assert len(maint["rules"]) == 2
    assert maint["rules"][1]["type"] == "cron_window"


def test_prepare_rejects_enabled_empty_rules():
    from app.core.settings_defaults import prepare_time_windows_patch
    from app.core.schedule_rules import ScheduleRuleError

    with pytest.raises(ScheduleRuleError) as ei:
        prepare_time_windows_patch(
            {"maintenance": {"enabled": True, "rules": []}},
            current={},
        )
    assert ei.value.code == "rules_required_when_enabled"


def test_prepare_old_client_preserves_cron():
    from app.core.settings_defaults import prepare_time_windows_patch

    current = {
        "maintenance": {
            "enabled": True,
            "rules": [
                {"id": "w-1", "type": "time_window", "schedule": "10:00-11:00"},
                {
                    "id": "c-1",
                    "type": "cron_window",
                    "expression": "0 3 * * *",
                    "duration_minutes": 15,
                },
            ],
            "schedules": ["10:00-11:00"],
        }
    }
    # Old client only sends schedules
    out = prepare_time_windows_patch(
        {"maintenance": {"schedules": ["12:00-13:00"]}},
        current=current,
    )
    types = {r["type"] for r in out["maintenance"]["rules"]}
    assert "cron_window" in types
    assert "schedules" not in out["maintenance"]  # the legacy key is dropped, not stored again
    assert [r["schedule"] for r in out["maintenance"]["rules"] if r["type"] == "time_window"] == ["12:00-13:00"]
    assert "time_window" in types


def test_transitions_between_long_span_d1():
    """D1 regression: transitions_between must not drop events across >2 days."""
    from app.core import scheduler
    from app.enums.status_type import Status

    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["10:00-11:00"],
    }
    start = dt_local(2026, 9, 20, 0, 0)
    # 10 days → expect 20 boundaries (start+end each day)
    end = start + timedelta(days=10)
    ts = scheduler.transitions_between(Status.MAINTENANCE, start, end)
    assert len(ts) == 20


def test_current_period_merged_start_d2():
    """D2 regression: overlapping windows → current_period.start is continuous start."""
    from app.core import scheduler
    from app.enums.status_type import Status

    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["22:00-02:00", "01:00-05:00"],
    }
    # 2026-09-21 is Monday; overnight from Sunday 22:00
    at = datetime(2026, 9, 21, 3, 0, tzinfo=TZ)
    period = scheduler.current_period(Status.MAINTENANCE, at)
    assert period is not None
    # Merged continuous start should be previous day 22:00 (or the earliest of the overlap chain)
    assert period.start.astimezone(TZ).hour == 22


def test_legacy_type_names_are_accepted_and_written_back_as_the_new_names():
    b = normalize_schedule_block(
        {
            "enabled": True,
            "rules": [
                {"id": "w-1", "type": "window", "schedule": "10:00-11:00"},
                {"id": "c-1", "type": "cron", "expression": "0 2 * * *", "duration_minutes": 30},
            ],
        },
        strict=True,
    )
    assert [r["type"] for r in b.to_dict()["rules"]] == ["time_window", "cron_window"]


def test_default_rules_are_what_schedule_rules_would_produce_from_the_default_windows():
    """settings_defaults builds its default rules without importing schedule_rules (circular import); keep them equal."""
    from app.core.settings_defaults import default_settings

    for kind, window in (("dnd", "23:00-06:00"), ("maintenance", "23:50-05:20")):
        stored = default_settings()["time_windows"][kind]["rules"]
        produced = normalize_schedule_block({"enabled": True, "schedules": [window]}, strict=True)
        assert stored == [r.to_dict() for r in produced.rules]
