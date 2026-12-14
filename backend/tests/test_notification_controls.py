from __future__ import annotations

import pytest

from app.checks.alert_state import RATE_LIMITED, decide_failure, parse_alert_intervals, register_failure, register_recovery
from app.core.settings_defaults import prepare_checkers_patch
from app.services.notify_rate_gate import TokenBucket
from app.services.notify_gate import _as_bool


def test_notification_settings_validation_normalizes_and_rejects_invalid_values():
    normalized = prepare_checkers_patch(
        {
            "alert_intervals": "0,5,15,30",
            "retry_count": "3",
            "retry_delay": "2",
            "notifications": {
                "enabled": "false",
                "rate_limit_per_minute": "12",
            },
        }
    )

    assert normalized["alert_intervals"] == [0, 5, 15, 30]
    assert normalized["retry_count"] == "3"
    assert normalized["notifications"] == {
        "enabled": "false",
        "rate_limit_per_minute": "12",
    }

    for invalid in ("0,15,5", "0,-1,5", "0,5,nope", ""):
        with pytest.raises(ValueError):
            prepare_checkers_patch({"alert_intervals": invalid})

    with pytest.raises(ValueError):
        prepare_checkers_patch({"retry_count": "0"})

    with pytest.raises(ValueError):
        prepare_checkers_patch({"notifications": {"rate_limit_per_minute": "-1"}})


def test_rate_limited_failure_does_not_spend_incident_alert_budget():
    state = {}

    sent = register_failure(
        state,
        max_alert=5,
        intervals=[0, 5, 15],
        rate_limit_check=lambda: False,
    )

    assert sent is False
    assert state["alert_count"] == 0
    assert state["_last_decision"].reason == RATE_LIMITED


def test_rate_limited_recovery_is_recorded_as_suppressed():
    state = {
        "fail_count": 3,
        "alert_count": 1,
        "last_alert": 123,
        "incident_id": "incident-1",
    }

    announced = register_recovery(
        state,
        send_recovery=True,
        rate_limit_check=lambda: False,
    )

    assert announced is False
    assert state["_last_recovery"].reason == f"gate:{RATE_LIMITED}"
    assert state["fail_count"] == 0
    assert state["alert_count"] == 0


def test_token_bucket_reserves_tokens_atomically_and_refills():
    now = [0.0]
    bucket = TokenBucket(2, burst=1, clock=lambda: now[0])

    assert bucket.take_if_available() is True
    assert bucket.take_if_available() is False

    now[0] = 30.0
    assert bucket.take_if_available() is True
    assert bucket.take_if_available() is False


def test_decision_does_not_reserve_rate_token_before_interval_is_due():
    state = {"fail_count": 1, "alert_count": 1, "last_alert": 100}
    called = []

    decision = decide_failure(
        state,
        max_alert=5,
        intervals=[0, 5, 15],
        now=101,
        rate_limit_check=lambda: called.append(True) or True,
    )

    assert decision.send is False
    assert decision.reason == "interval_wait"
    assert called == []


def test_legacy_invalid_interval_ladder_falls_back_to_safe_default():
    assert parse_alert_intervals("0,15,5") == [0, 5, 10, 15, 30, 60, 120]
    assert parse_alert_intervals("0,5,15") == [0, 5, 15]


def test_global_notification_switch_parses_string_false():
    assert _as_bool("false") is False
    assert _as_bool("true") is True
