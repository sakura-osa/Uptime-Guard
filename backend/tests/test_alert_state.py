"""Alert flood control: alert_intervals / max_alert_count / recovery semantics."""

from app.checks.alert_state import (
    DEFAULT_ALERT_INTERVALS,
    parse_alert_intervals,
    register_failure,
    register_recovery,
)

MIN = 60
INTERVALS = [0, 5, 10, 15, 30, 60, 120]


def fresh() -> dict:
    return {"fail_count": 0, "alert_count": 0, "last_alert": 0}


def fail(state, minute, *, may_send=True, reopen=5, max_alert=7):
    return register_failure(
        state,
        max_alert=max_alert,
        intervals=INTERVALS,
        reopen_interval=reopen,
        may_send=may_send,
        now=1_000_000 + minute * MIN,
    )


def test_persistent_outage_follows_intervals_then_stops():
    state = fresh()
    sent = [m for m in range(0, 24 * 60) if fail(state, m)]
    # interval[n] = gap between alert n and n+1; 7 alerts max, then silence.
    assert sent == [0, 5, 15, 30, 60, 120, 240]
    assert state["alert_count"] == 7
    assert state["fail_count"] == 24 * 60


def test_suppressed_alerts_do_not_spend_the_budget():
    state = fresh()
    # DND for the first 10 hours: nothing sent, nothing consumed.
    for m in range(0, 600):
        assert fail(state, m, may_send=False) is False
    assert state["alert_count"] == 0 and state["last_alert"] == 0
    # First check after DND ends alerts immediately and the schedule restarts.
    assert fail(state, 600) is True
    assert fail(state, 604) is False
    assert fail(state, 605) is True


def test_flapping_is_damped_across_incidents():
    state = fresh()
    announced = []
    sent = []
    for cycle in range(6):  # fail, recover, fail, recover ... 1 minute apart
        t = cycle * 2
        if fail(state, t):
            sent.append(t)
        announced.append(register_recovery(state))
    # Only the first incident is announced; the rest fall inside the 5 minute
    # reopen window of the last alert (old code: an alert + a "Recovered" per flap).
    assert sent == [0, 6]
    assert announced == [True, False, False, True, False, False]


def test_recovery_only_after_an_alert_was_sent():
    state = fresh()
    fail(state, 0, may_send=False)  # DND-only incident
    assert register_recovery(state) is False
    assert state["fail_count"] == 0 and state["alert_count"] == 0


def test_recovery_can_be_disabled_per_checker_and_still_resets():
    state = fresh()
    assert fail(state, 0) is True
    assert register_recovery(state, send_recovery=False) is False
    assert state["fail_count"] == 0 and state["alert_count"] == 0
    assert state["last_alert"] != 0  # kept for flap damping


def test_recovery_suppressed_by_notify_gate():
    state = fresh()
    fail(state, 0)
    assert register_recovery(state, may_send=False) is False


def test_recovered_after_exposes_closed_incident_size():
    state = fresh()
    for m in range(3):
        fail(state, m)
    register_recovery(state)
    assert state["recovered_after"] == 3


def test_new_incident_after_long_quiet_period_alerts_immediately():
    state = fresh()
    fail(state, 0)
    register_recovery(state)
    assert fail(state, 600) is True


def test_parse_alert_intervals():
    assert parse_alert_intervals("0, 5,x,-1,10") == [0, 5, 10]
    assert parse_alert_intervals([0, "5", 15]) == [0, 5, 15]
    assert parse_alert_intervals("") == DEFAULT_ALERT_INTERVALS
    assert parse_alert_intervals(",,") == DEFAULT_ALERT_INTERVALS
    assert parse_alert_intervals([]) == DEFAULT_ALERT_INTERVALS
    assert parse_alert_intervals(None) == DEFAULT_ALERT_INTERVALS


def test_min_consecutive_failures_delays_first_alert_without_spending_budget():
    state = fresh()
    assert register_failure(
        state, max_alert=4, intervals=[0, 15, 30, 60], min_consecutive=3,
        now=1_000_000,
    ) is False
    assert state["fail_count"] == 1
    assert state["alert_count"] == 0
    assert state["last_alert"] == 0
    assert register_failure(
        state, max_alert=4, intervals=[0, 15, 30, 60], min_consecutive=3,
        now=1_000_060,
    ) is False
    assert state["fail_count"] == 2
    assert state["alert_count"] == 0
    assert register_failure(
        state, max_alert=4, intervals=[0, 15, 30, 60], min_consecutive=3,
        now=1_000_120,
    ) is True
    assert state["alert_count"] == 1


def test_reopen_interval_holds_new_incident_after_recovery():
    state = fresh()
    assert register_failure(
        state, max_alert=4, intervals=[0, 15, 30, 60], reopen_interval=30,
        now=1_000_000,
    ) is True
    assert register_recovery(state) is True
    assert register_failure(
        state, max_alert=4, intervals=[0, 15, 30, 60], reopen_interval=30,
        now=1_001_000,
    ) is False
    assert state["alert_count"] == 0
    assert register_failure(
        state, max_alert=4, intervals=[0, 15, 30, 60], reopen_interval=30,
        now=1_001_800,
    ) is True
