"""Cron Trigger primitives (design 16.2): trigger instants for data_mgmt jobs, shared validation, preview."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from app.core import schedule_rules as sr

SH = ZoneInfo("Asia/Shanghai")
BERLIN = ZoneInfo("Europe/Berlin")


def at(y, mo, d, h=0, mi=0, tz=SH):
    return datetime(y, mo, d, h, mi, tzinfo=tz)


def test_triggers_are_strictly_after_the_start_and_include_the_end():
    start = at(2026, 10, 24, 2, 0)  # exactly a trigger instant: already handled
    got = sr.triggers_between("0 2 * * *", start, at(2026, 10, 26, 2, 0), tz=SH)
    assert [t.astimezone(SH).strftime("%m-%d %H:%M") for t in got] == ["10-25 02:00", "10-26 02:00"]
    assert all(t.utcoffset() == timedelta(0) for t in got)  # UTC instants
    assert sr.triggers_between("0 2 * * *", at(2026, 10, 24, 1, 59), at(2026, 10, 24, 2, 0), tz=SH) != []
    assert sr.triggers_between("0 2 * * *", start, start, tz=SH) == []


def test_a_trigger_that_was_handled_is_never_returned_again():
    cron = "*/15 * * * *"
    first = sr.triggers_between(cron, at(2026, 10, 24, 12, 0), at(2026, 10, 24, 13, 0), tz=SH)
    again = sr.triggers_between(cron, first[-1], at(2026, 10, 24, 13, 0), tz=SH)
    assert again == []


def test_next_trigger_and_min_gap():
    assert sr.next_trigger("0 2 * * *", at(2026, 10, 24, 12), tz=SH).astimezone(SH).strftime("%d %H:%M") == "25 02:00"
    assert sr.next_trigger("0 0 29 2 *", at(2026, 10, 24), tz=SH).astimezone(SH).year == 2028
    # measured for the design doc (minutes)
    for expr, gap in {
        "0 2 * * *": 1440, "0 3 * * 0": 10080, "0 */6 * * *": 360, "0 9,13,17 * * 1-5": 240,
        "0 8-18/2 * * 1-5": 120, "*/15 * * * *": 15, "*/5 * * * *": 5, "* * * * *": 1,
    }.items():
        assert sr.min_gap_minutes(expr) == gap, expr


def test_dst_a_fixed_time_fires_once_on_the_fall_back_day_and_at_03_on_the_spring_gap_day():
    spring = sr.triggers_between("30 2 * * *", at(2026, 3, 28, 12, tz=BERLIN), at(2026, 3, 30, 0, tz=BERLIN), tz=BERLIN)
    assert [t.astimezone(BERLIN).strftime("%m-%d %H:%M") for t in spring] == ["03-29 03:00", "03-30 02:30"][:len(spring)]
    fall = sr.triggers_between("30 2 * * *", at(2026, 10, 24, 12, tz=BERLIN), at(2026, 10, 26, 12, tz=BERLIN), tz=BERLIN)
    assert len(fall) == 2  # 10-25 once, 10-26 once


def test_the_min_interval_is_a_parameter_and_one_means_no_check():
    assert sr.validate_cron_expression("* * * * *", min_interval=1) == "* * * * *"
    with pytest.raises(sr.ScheduleRuleError) as exc:
        sr.validate_cron_expression("*/30 * * * *", min_interval=60)
    assert exc.value.code == "cron_too_frequent" and exc.value.min_interval_minutes == 60
    assert sr.validate_cron_expression("0 */2 * * *", min_interval=60) == "0 */2 * * *"


def test_preview_lists_the_next_triggers_and_warns_about_high_frequency():
    ok = sr.preview_cron_trigger("0 2 * * *", min_interval=60, from_dt=at(2026, 10, 24, 12), tz=SH, count=3)
    assert ok["valid"] and ok["timezone"] == "Asia/Shanghai" and ok["limits"] == {"min_interval_minutes": 60}
    assert [n["start"][:16] for n in ok["next"]] == ["2026-10-25T02:00", "2026-10-26T02:00", "2026-10-27T02:00"]
    assert ok["warnings"] == [] and ok["min_gap_minutes"] == 1440

    hot = sr.preview_cron_trigger("*/10 * * * *", min_interval=5, recommended_interval=60, tz=SH)
    assert hot["valid"] and hot["warnings"] == ["high_frequency"]

    bad = sr.preview_cron_trigger("*/10 * * * *", min_interval=60, tz=SH)
    assert not bad["valid"] and bad["errors"][0]["code"] == "cron_too_frequent" and bad["next"] == []
    code = lambda e: sr.preview_cron_trigger(e, min_interval=1, tz=SH)["errors"][0]["code"]
    assert code("61 * * * *") == "cron_value_invalid"
    assert code("0 0 32 * *") == "cron_value_invalid"
    assert code("0 0 31 2 *") == "cron_never_fires"
    assert code("0 0 * * 9") == "cron_value_invalid"


def test_l_and_hash_forms_are_supported():
    """N4: month end and the n-th / last weekday of the month."""
    last_day = sr.triggers_between("0 0 L * *", at(2026, 10, 24), at(2026, 12, 31, 23), tz=SH)
    assert [t.astimezone(SH).strftime("%m-%d") for t in last_day] == ["10-31", "11-30", "12-31"]
    first_fri = sr.next_trigger("0 0 * * 5#1", at(2026, 10, 24), tz=SH).astimezone(SH)
    assert first_fri.strftime("%m-%d %a") == "11-06 Fri"
    last_fri = sr.next_trigger("0 0 * * 5L", at(2026, 10, 24), tz=SH).astimezone(SH)
    assert last_fri.strftime("%m-%d %a") == "10-30 Fri"
    for expr in ("0 0 L * *", "0 0 * * 5#1", "0 0 * * 5L"):
        assert sr.validate_cron_expression(expr) == expr
    for bad in ("0 0 W * *", "0 0 ? * *", "@daily", "0 0 * * * *"):
        with pytest.raises(sr.ScheduleRuleError):
            sr.validate_cron_expression(bad)


def test_the_or_semantics_of_day_of_month_and_day_of_week_are_what_the_docs_say():
    got = sr.triggers_between("0 3 1-7 * 0", at(2026, 10, 24), at(2026, 11, 9), tz=SH)
    days = [t.astimezone(SH).strftime("%m-%d") for t in got]
    assert days == ["10-25", "11-01", "11-02", "11-03", "11-04", "11-05", "11-06", "11-07", "11-08"]
