"""Tests for notification_flood_reference.py. Run: python -m pytest -q"""
import random
import time

import notification_flood_reference as ref


# ---- verbatim copy of the CURRENT app/checks/alert_state.py functions (the behaviour that must not change) ----
def legacy_register_failure(state, *, max_alert, intervals, reopen_interval=0, may_send=True, now=None):
    state["fail_count"] = int(state.get("fail_count", 0)) + 1
    if not may_send:
        return False
    count = int(state.get("alert_count", 0))
    if count >= max_alert or not intervals:
        return False
    last = int(state.get("last_alert", 0))
    now = int(time.time()) if now is None else int(now)
    if last:
        required = intervals[min(count, len(intervals) - 1)]
        if count == 0:
            required = max(required, reopen_interval)
        if (now - last) // 60 < required:
            return False
    state["alert_count"] = count + 1
    state["last_alert"] = now
    return True


def legacy_register_recovery(state, *, send_recovery=True, may_send=True):
    failures = int(state.get("fail_count", 0))
    announce = bool(send_recovery) and may_send and failures > 0 and int(state.get("alert_count", 0)) > 0
    state["recovered_after"] = failures
    state["fail_count"] = 0
    state["alert_count"] = 0
    return announce


def test_defaults_are_bit_for_bit_identical_to_the_current_behaviour():
    rng = random.Random(7)
    for _ in range(3000):
        intervals = [rng.choice([0, 1, 5, 10, 30, 60]) for _ in range(rng.randint(0, 7))]
        max_alert, reopen = rng.randint(0, 8), rng.choice([0, 0, 15, 60])
        a = {"fail_count": 0, "alert_count": 0, "last_alert": 0}
        b = dict(a)
        t = 1_700_000_000
        for _step in range(60):
            t += rng.choice([30, 60, 120, 300, 900])
            if rng.random() < 0.08:                     # recovery in the middle
                send_r = rng.random() < 0.8
                may = rng.random() < 0.9
                exp = legacy_register_recovery(a, send_recovery=send_r, may_send=may)
                got = ref.decide_recovery(b, send_recovery=send_r, gate_reason=None if may else "x")
                assert got.announce == exp
            else:
                may = rng.random() < 0.85
                exp = legacy_register_failure(a, max_alert=max_alert, intervals=intervals, reopen_interval=reopen, may_send=may, now=t)
                got = ref.register_failure_compat(b, max_alert=max_alert, intervals=intervals, reopen_interval=reopen, may_send=may, now=t)
                assert got == exp
            assert {k: a[k] for k in ("fail_count", "alert_count", "last_alert")} == {k: b[k] for k in ("fail_count", "alert_count", "last_alert")}


def fresh():
    return {"fail_count": 0, "alert_count": 0, "last_alert": 0}


def test_consecutive_threshold_opens_the_incident_on_the_nth_failure_and_spends_nothing_before():
    s, t = fresh(), 1_000_000
    kw = dict(max_alert=7, intervals=[0, 5, 10], min_consecutive=3)
    d1 = ref.decide_failure(s, now=t, **kw); d2 = ref.decide_failure(s, now=t + 60, **kw)
    assert (d1.send, d1.reason, d2.send, d2.reason) == (False, ref.BELOW_THRESHOLD, False, ref.BELOW_THRESHOLD)
    assert s["alert_count"] == 0 and s["last_alert"] == 0, "no budget spent below the threshold"
    d3 = ref.decide_failure(s, now=t + 120, **kw)
    assert d3.send and d3.alert_no == 1 and d3.fail_count == 3


def test_a_success_in_between_restarts_the_threshold_count():
    s = fresh()
    kw = dict(max_alert=7, intervals=[0], min_consecutive=2)
    ref.decide_failure(s, now=10, **kw)
    ref.decide_recovery(s)                                # blip: failed once, recovered
    assert not ref.decide_failure(s, now=20, **kw).send   # counting starts again at 1
    assert ref.decide_failure(s, now=30, **kw).send


def test_reasons_are_reported_for_every_suppression():
    kw = dict(max_alert=2, intervals=[0, 5])
    T = 1_700_000_000                      # last_alert == 0 means "never alerted", so tests use realistic epochs
    s = fresh()
    assert ref.decide_failure(s, now=T, gate_reason="global_dnd", **kw).reason == "gate:global_dnd"
    assert ref.decide_failure(s, now=T, **kw).reason == ref.SENT
    d = ref.decide_failure(s, now=T + 60, **kw)
    assert (d.reason, d.next_alert_in_s) == (ref.INTERVAL_WAIT, 240)
    assert ref.decide_failure(s, now=T + 400, **kw).reason == ref.SENT
    assert ref.decide_failure(s, now=T + 10_000, **kw).reason == ref.MAX_ALERT
    # reopen hold: a new incident right after the previous one
    s2 = {"fail_count": 0, "alert_count": 0, "last_alert": T}
    assert ref.decide_failure(s2, now=T + 100, reopen_interval=30, **kw).reason == ref.REOPEN_HOLD


def test_recovery_reasons():
    s = {"fail_count": 4, "alert_count": 2}
    assert ref.decide_recovery(dict(s)).reason == "announced"
    assert ref.decide_recovery(dict(s), send_recovery=False).reason == "recovery_disabled"
    assert ref.decide_recovery({"fail_count": 4, "alert_count": 0}).reason == "not_announced"
    assert ref.decide_recovery(dict(s), gate_reason="global_dnd").reason == "gate:global_dnd"
    assert ref.decide_recovery(fresh()).reason == "no_failures"


def test_rate_limit_as_a_gate_leaves_nobody_unannounced_in_a_mass_outage():
    """The v1 design applied the limiter AFTER the per-entity budget. 100 entities down, 20 messages/minute."""
    class Clock:
        t = 0.0
        def __call__(self): return self.t
    clock = Clock()
    bucket = ref.TokenBucket(20, clock=clock)
    states = [fresh() for _ in range(100)]
    delivered = [0] * 100
    intervals, now0 = [0, 5, 10, 15, 30, 60, 120], 1_700_000_000
    for sec in range(0, 30 * 60):
        clock.t = float(sec)
        for i, st in enumerate(states):
            if sec % 120 != i % 120:                       # each entity is probed every 120 s, staggered
                continue
            gate = None if bucket.available() else ref.RATE_LIMITED
            d = ref.decide_failure(st, max_alert=7, intervals=intervals, gate_reason=gate, now=now0 + sec)
            if d.send:
                bucket.take()
                delivered[i] += 1
    assert min(delivered) >= 1, "every entity was announced at least once"
    assert all(s["alert_count"] == d for s, d in zip(states, delivered)), "budget used == messages actually sent"


def test_a_disabled_limiter_never_blocks():
    b = ref.TokenBucket(0)
    for _ in range(10_000):
        assert b.available()
        b.take()


def test_coalescer_turns_a_long_outage_into_a_handful_of_writes():
    c = ref.SuppressionCoalescer(flush_interval=3600)
    st, t = fresh(), 1_700_000_000
    inserts = updates = 0
    for _ in range(72 * 30):                               # 72 h of 120 s probes
        d = ref.decide_failure(st, max_alert=7, intervals=[0, 5, 10, 15, 30, 60, 120], now=t)
        if not d.send:
            for op in c.observe(1, "inc-1", "failure", d.reason, t):
                inserts += op.op == "insert"
                updates += op.op == "update"
        t += 120
    for op in c.close_incident(1, "inc-1", t):
        updates += op.op == "update"
    assert inserts <= 8 and updates <= 80, (inserts, updates)     # v1: ~2,150 rows


def test_coalescer_counts_are_exact_on_flush():
    c = ref.SuppressionCoalescer(flush_interval=10_000)
    for i in range(5):
        c.observe(1, "a", "failure", ref.MAX_ALERT, 100 + i)
    ops = c.close_incident(1, "a", 200)
    assert [(o.op, o.occurrences, o.first_seen, o.last_seen) for o in ops] == [("update", 5, 100, 104)]


def test_coalescer_starts_a_new_row_when_the_reason_changes_back():
    c = ref.SuppressionCoalescer()
    ops = []
    for r, t in [("interval_wait", 1), ("interval_wait", 2), ("max_alert", 3), ("max_alert", 4), ("interval_wait", 5)]:
        ops += c.observe(1, "a", "failure", r, t)
    kinds = [(o.op, o.key[-1], o.occurrences) for o in ops]
    assert ("insert", "interval_wait", 1) in kinds and ("update", "interval_wait", 2) in kinds
    assert ("insert", "max_alert", 1) in kinds and ("update", "max_alert", 2) in kinds


def test_redaction_removes_credentials_but_keeps_the_host_and_path():
    assert ref.redact_url("https://user:REDACTED@example.com:8443/a/b?token=abc&x=1#frag") == "https://example.com:8443/a/b?token=*&x=*"
    txt = "GET https://u:REDACTED@h.io/p?apikey=XYZ failed; Authorization: Bearer abcdefghijkl1234 password=hunter2"
    out = ref.redact_text(txt)
    for secret in ("u:p@", "XYZ", "abcdefghijkl1234", "hunter2"):
        assert secret not in out
    assert "h.io/p" in out and len(ref.redact_text("x" * 10_000, limit=100)) == 100
