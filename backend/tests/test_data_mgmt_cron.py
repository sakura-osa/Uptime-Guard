"""data_mgmt schedules are Cron Triggers (design 16): policy version 2, due-trigger rules, the scheduler tick,
logging for overload, the policy/preview API and the min-interval setting."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_data_mgmt import TOKEN, make_backup
from test_data_mgmt_worker import (
    fake_psql,
    make_worker,
    mode,
    no_state_cache,
    queue,
    root,
    tool,
)

from app.data_mgmt import audit, auth, policy, tasks
from app.data_mgmt import config as dmconfig
from app.data_mgmt.config import DataMgmtConfig, get_config
from app.data_mgmt.router import router

TS = "%Y-%m-%dT%H:%M:%SZ"


def ts(dt):
    return dt.astimezone(UTC).strftime(TS)


def v2(root, **sections):
    """Save a version-2 policy built from overrides."""
    base = {"version": 2}
    base.update(sections)
    return policy.save_policy(root, base)


def set_runtime(root, job, **fields):
    return policy.update_runtime(root, job, **fields)


# ---- version 1 -> 2 ---------------------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("hours", "cron", "note"),
    [(24, "0 2 * * *", None), (6, "0 */6 * * *", None), (168, "0 2 * * 0", None), (36, "0 2 * * *", "interval_hours=36")],
)
def test_a_version_1_policy_is_converted_on_read(root, hours, cron, note):
    last = ts(datetime.now(UTC) - timedelta(hours=2))
    (root / ".dm").mkdir(exist_ok=True)
    (root / ".dm" / "policy.json").write_text(json.dumps({
        "enabled": True, "interval_hours": hours, "quiesce": True, "include_seed": False, "auto_cleanup": True,
        "timezone": "UTC", "window": "01:00-02:00", "max_failures": 4, "last_run_at": last,
        "last_success_at": last, "consecutive_failures": 1, "retention": {"keep_last": 3},
    }))
    p = policy.load_policy(root)
    assert p["version"] == 2
    assert p["backup"] == {"enabled": True, "cron": cron, "quiesce": True, "include_seed": False,
                           "misfire_grace_minutes": 120, "max_failures": 4}
    assert p["cleanup"]["enabled"] is True and p["cleanup"]["cron"] == "30 3 * * *"
    assert p["retention"]["keep_last"] == 3
    assert p["runtime"]["backup"]["last_trigger_at"] == last  # no extra backup right after the upgrade
    assert p["runtime"]["backup"]["consecutive_failures"] == 1
    assert p["migration_note"] == note
    assert "timezone" not in p and "window" not in p and "interval_hours" not in p
    assert policy.load_policy(root) == policy.save_policy(root, p)  # idempotent


# ---- saving ----------------------------------------------------------------------------------------------
def test_apply_patch_validates_each_job_and_names_the_job():
    cur = policy.load_policy.__globals__["_clamp_policy"]({"version": 2})
    with pytest.raises(policy.sr.ScheduleRuleError) as exc:
        policy.apply_patch(cur, {"backup": {"cron": "*/30 * * * *"}}, min_interval=60)
    d = exc.value.to_detail()
    assert d["code"] == "cron_too_frequent" and d["job"] == "backup" and d["min_interval_minutes"] == 60
    with pytest.raises(policy.sr.ScheduleRuleError) as exc:
        policy.apply_patch(cur, {"cleanup": {"cron": "61 * * * *"}}, min_interval=60)
    assert exc.value.to_detail()["job"] == "cleanup"


def test_enabling_or_changing_a_job_starts_it_from_now_and_records_the_gap():
    cur = policy.load_policy.__globals__["_clamp_policy"]({"version": 2})
    now = datetime(2026, 10, 26, 8, 0, tzinfo=UTC)
    new = policy.apply_patch(cur, {"backup": {"enabled": True, "cron": "0 */6 * * *"}}, min_interval=60, now=now)
    rt = new["runtime"]["backup"]
    assert rt["last_trigger_at"] == "2026-10-26T08:00:00Z" and rt["min_gap_minutes"] == 360
    # an unrelated edit does not reset the handled-trigger marker
    later = policy.apply_patch(new, {"ops_log_retain_days": 10}, min_interval=60, now=now + timedelta(days=1))
    assert later["runtime"]["backup"]["last_trigger_at"] == "2026-10-26T08:00:00Z"


def test_saving_rearms_a_paused_backup_and_clears_the_migration_note():
    cur = policy.load_policy.__globals__["_clamp_policy"]({"version": 2, "migration_note": "interval_hours=36"})
    cur["backup"]["enabled"] = True
    cur["runtime"]["backup"]["consecutive_failures"] = 3
    assert policy.schedule_paused(cur)
    new = policy.apply_patch(cur, {"retention": {"keep_last": 5}}, min_interval=60)
    assert not policy.schedule_paused(new) and new["migration_note"] is None


def test_backup_failures_pause_only_the_backup(root):
    v2(root, backup={"enabled": True, "max_failures": 2}, cleanup={"enabled": True})
    for _ in range(2):
        p = policy.record_scheduled_result(root, ok=False, error="dump_failed")
    assert policy.schedule_paused(p)
    assert policy.next_trigger_at(p, "backup") is None and policy.next_trigger_at(p, "cleanup") is not None
    p = policy.record_scheduled_result(root, ok=True)
    assert p["runtime"]["backup"]["consecutive_failures"] == 0 and p["runtime"]["backup"]["last_success_at"]


# ---- what is due ------------------------------------------------------------------------------------------
def test_due_trigger_rules():
    clamp = policy.load_policy.__globals__["_clamp_policy"]
    now = datetime(2026, 10, 26, 12, 7, tzinfo=UTC)
    base = clamp({"version": 2, "backup": {"enabled": True, "cron": "*/15 * * * *", "misfire_grace_minutes": 60}})

    assert policy.due_trigger(base, "backup", now) == {"baseline": now, "trigger": None}  # first tick: start from now

    def with_last(minutes_ago):
        p = clamp(json.loads(json.dumps(base)))
        p["runtime"]["backup"]["last_trigger_at"] = ts(now - timedelta(minutes=minutes_ago))
        return p

    assert policy.due_trigger(with_last(3), "backup", now) is None  # nothing since 12:04
    d = policy.due_trigger(with_last(20), "backup", now)  # 11:47 -> 12:00 is due
    assert ts(d["trigger"]) == "2026-10-26T12:00:00Z" and d["missed"] == 0 and not d["skipped"]
    assert d["key"] == "sched-backup-20261026T1200" and d["lag_seconds"] == 7 * 60
    d = policy.due_trigger(with_last(100), "backup", now)  # several missed: merged into the latest
    assert ts(d["trigger"]) == "2026-10-26T12:00:00Z" and d["missed"] >= 5 and not d["skipped"]
    stale = clamp({"version": 2, "backup": {"enabled": True, "cron": "0 2 * * *", "misfire_grace_minutes": 30}})
    stale["runtime"]["backup"]["last_trigger_at"] = ts(now - timedelta(days=2))
    d = policy.due_trigger(stale, "backup", now)  # the latest 02:00 (application time zone) is hours old, grace 30 min
    assert d["skipped"] and d["lag_seconds"] > 30 * 60
    off = clamp({"version": 2})
    assert policy.due_trigger(off, "backup", now) is None


# ---- the scheduler tick -----------------------------------------------------------------------------------
def prime(root, job="backup", *, cron="*/5 * * * *", minutes_ago=12, grace=120, now=None, **extra):
    section = {"enabled": True, "cron": cron, "misfire_grace_minutes": grace, **extra}
    v2(root, **{job: section})
    # saved through the API a job always has its smallest trigger gap recorded
    base = now or datetime.now(UTC)
    set_runtime(root, job, last_trigger_at=ts(base - timedelta(minutes=minutes_ago)),
                min_gap_minutes=policy.sr.min_gap_minutes(cron))


def test_the_first_tick_only_stores_a_baseline(root, tool):
    v2(root, backup={"enabled": True, "cron": "*/5 * * * *"})
    w = make_worker(root, tool)
    w._tick_scheduler()
    assert w.store.all() == []
    assert policy.load_policy(root)["runtime"]["backup"]["last_trigger_at"]


def test_a_due_trigger_queues_one_task_exactly_once(root, tool):
    prime(root)
    w = make_worker(root, tool)
    w._tick_scheduler()
    w._tick_scheduler()
    queued = w.store.all()
    assert len(queued) == 1 and queued[0]["type"] == tasks.TYPE_BACKUP
    assert queued[0]["parameters"]["trigger"] == "scheduled" and queued[0]["parameters"]["trigger_at"]
    assert queued[0]["idempotency_key"].startswith("sched-backup-")
    p = policy.load_policy(root)
    assert p["runtime"]["backup"]["last_trigger_at"] == queued[0]["parameters"]["trigger_at"]
    assert audit.read_events(root, 10, 0, "backup.scheduled")[0][0]["result"] == "queued"


def test_a_crash_between_enqueue_and_bookkeeping_does_not_duplicate_the_backup(root, tool, monkeypatch):
    prime(root)
    w = make_worker(root, tool)
    real = policy.update_runtime
    calls = {"n": 0}

    def flaky(*a, **k):
        calls["n"] += 1
        if calls["n"] == 1:  # after the task was enqueued, before last_trigger_at is stored
            raise OSError("disk full")
        return real(*a, **k)

    monkeypatch.setattr(policy, "update_runtime", flaky)
    with pytest.raises(OSError):
        w._tick_scheduler()
    assert len(w.store.all()) == 1
    # While that task is still queued/running the job is "busy", so the trigger just stays due (nothing duplicated)...
    w._tick_scheduler()
    assert len(w.store.all()) == 1
    # ...and once it is over the same trigger is derived again; the idempotency key recognises it as already enqueued.
    only = w.store.all()[0]
    w.store.update(only["task_id"], lambda t: t.update(status=tasks.COMPLETED))
    w._tick_scheduler()
    assert len(w.store.all()) == 1
    assert policy.load_policy(root)["runtime"]["backup"]["last_trigger_at"] == only["parameters"]["trigger_at"]


def test_a_trigger_older_than_the_grace_is_skipped_and_logged(root, tool, caplog, monkeypatch):
    # Freeze time so the latest */30 trigger (12:00) is always 20 minutes old — well past grace=1m.
    # Without this the test is flaky: when wall-clock is within ~1 minute of :00 or :30 the latest
    # trigger is still inside the grace window and gets enqueued instead of skipped.
    fixed_now = datetime(2026, 10, 26, 12, 20, 0, tzinfo=UTC)

    class _FixedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed_now if tz is None else fixed_now.astimezone(tz)

    monkeypatch.setattr("app.data_mgmt.worker.datetime", _FixedDateTime)
    monkeypatch.setattr("app.data_mgmt.policy.datetime", _FixedDateTime)

    prime(root, cron="*/30 * * * *", minutes_ago=300, grace=1, now=fixed_now)
    w = make_worker(root, tool)
    with caplog.at_level(logging.WARNING):
        w._tick_scheduler()
    assert w.store.all() == []
    ev = audit.read_events(root, 10, 0, "backup.scheduled")[0][0]
    assert ev["result"] == "skipped_misfire" and ev["detail"]["lag_seconds"] > 60
    assert "skipped_misfire job=backup" in caplog.text and "grace=1m" in caplog.text
    assert policy.load_policy(root)["runtime"]["backup"]["last_trigger_at"]  # advanced: it is not retried


def test_missed_triggers_are_coalesced_and_logged(root, tool, caplog):
    prime(root, minutes_ago=100)
    w = make_worker(root, tool)
    with caplog.at_level(logging.INFO):
        w._tick_scheduler()
    assert len(w.store.all()) == 1
    assert "coalesced job=backup missed=" in caplog.text and "trigger job=backup" in caplog.text
    rt = policy.load_policy(root)["runtime"]["backup"]
    assert int(rt.get("last_coalesced_missed") or 0) >= 1
    assert rt.get("last_coalesced_at")
    assert rt.get("last_coalesced_reason") == "downtime_or_busy"


def test_while_another_task_runs_the_trigger_stays_due_and_is_logged_once(root, tool, caplog):
    prime(root)
    w = make_worker(root, tool)
    running, _ = w.store.create(tasks.TYPE_BACKUP, parameters={"trigger": "manual"}, requested_by="admin",
                                idempotency_key="manual-run-0001", backup_id=None)
    w.store.update(running["task_id"], lambda t: t.update(status=tasks.RUNNING))
    before = policy.load_policy(root)["runtime"]["backup"]["last_trigger_at"]
    with caplog.at_level(logging.WARNING):
        w._tick_scheduler()
        w._tick_scheduler()
    assert len(w.store.all()) == 1
    assert policy.load_policy(root)["runtime"]["backup"]["last_trigger_at"] == before
    assert caplog.text.count("backlog job=backup") == 1  # throttled
    w.store.update(running["task_id"], lambda t: t.update(status=tasks.COMPLETED))
    w._tick_scheduler()  # still within the grace: it runs now
    assert len(w.store.all()) == 2


def test_cleanup_is_queued_only_when_there_is_something_to_clean(root, tool, caplog):
    prime(root, "cleanup", cron="*/5 * * * *", minutes_ago=12)
    w = make_worker(root, tool)
    with caplog.at_level(logging.INFO):
        w._tick_scheduler()
    assert w.store.all() == [] and "action=nothing_to_clean" in caplog.text
    old = (datetime.now(UTC) - timedelta(days=100)).strftime(TS)
    audit.audit_path(root).write_text(json.dumps({"ts": old, "action": "x"}) + "\n")
    v2(root, cleanup={"enabled": True, "cron": "*/5 * * * *"}, ops_log_retain_days=30)
    set_runtime(root, "cleanup", last_trigger_at=ts(datetime.now(UTC) - timedelta(minutes=12)))
    w._tick_scheduler()
    assert [t["type"] for t in w.store.all()] == [tasks.TYPE_CLEANUP]


def test_the_backup_and_cleanup_jobs_are_independent(root, tool):
    v2(root, backup={"enabled": False}, cleanup={"enabled": False})
    w = make_worker(root, tool)
    w._tick_scheduler()
    assert w.store.all() == []
    assert policy.load_policy(root)["runtime"]["backup"]["last_trigger_at"] is None


def test_a_finished_scheduled_backup_records_its_result_and_warns_when_it_overruns(root, tool, caplog):
    prime(root, cron="0 * * * *", minutes_ago=5)  # an hourly job
    set_runtime(root, "backup", min_gap_minutes=60)
    w = make_worker(root, tool)
    queue(root, trigger="scheduled", trigger_at=ts(datetime.now(UTC) - timedelta(minutes=50)))
    with caplog.at_level(logging.INFO):
        assert w.run_once()
    p = policy.load_policy(root)
    assert p["runtime"]["backup"]["last_success_at"] and p["runtime"]["backup"]["last_duration_seconds"] is not None
    assert "run_finished job=backup ok=True" in caplog.text
    # a run that lasted 55 minutes on a 60-minute gap
    task = w.store.all()[0]
    w.store.update(task["task_id"], lambda t: t.update(
        started_at=ts(datetime.now(UTC) - timedelta(minutes=55)), finished_at=ts(datetime.now(UTC))))
    caplog.clear()
    with caplog.at_level(logging.WARNING):
        w._log_run_finished(w.store.get(task["task_id"]), "backup", policy.load_policy(root), ok=True, error=None)
    assert "overrun job=backup" in caplog.text and "more than 80%" in caplog.text
    w.store.update(task["task_id"], lambda t: t.update(
        started_at=ts(datetime.now(UTC) - timedelta(minutes=70)), finished_at=ts(datetime.now(UTC))))
    caplog.clear()
    with caplog.at_level(logging.ERROR):
        w._log_run_finished(w.store.get(task["task_id"]), "backup", policy.load_policy(root), ok=True, error=None)
    assert "longer than the time between triggers" in caplog.text


@pytest.fixture()
def env():
    """Replace the process-wide environment provider for one test."""
    from app.core.env_provider import EnvProvider, set_env_provider

    def use(**values):
        dmconfig.schedule_min_interval_minutes.cache_clear()
        set_env_provider(EnvProvider({k: str(v) for k, v in values.items()}))

    yield use
    dmconfig.schedule_min_interval_minutes.cache_clear()
    set_env_provider(EnvProvider())


def test_the_worker_logs_the_schedule_floor_at_start(root, tool, caplog, env):
    env(DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES=5)
    w = make_worker(root, tool)
    with caplog.at_level(logging.INFO):
        w._log_schedule_settings()
    dmconfig.schedule_min_interval_minutes.cache_clear()
    assert "schedule min_interval=5m" in caplog.text and "very frequent backups" in caplog.text


# ---- the setting itself -----------------------------------------------------------------------------------
def test_the_data_mgmt_floor_defaults_to_60_and_rejects_out_of_range(env):
    def read(value):
        env(**({} if value is None else {"DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES": value}))
        return dmconfig.schedule_min_interval_minutes()

    assert read(None) == 60 and read("15") == 15 and read("1") == 1
    for bad in ("0", "10081"):
        with pytest.raises(ValueError):
            read(bad)


# ---- the API ------------------------------------------------------------------------------------------------
@pytest.fixture()
def client(root, monkeypatch):
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()
    cfg = DataMgmtConfig(admin_token=TOKEN, backup_dir=root, trusted_proxy=False, environment="Production", stale_days=7)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: cfg
    return TestClient(app)


H = {"Authorization": f"Bearer {TOKEN}"}
U = "/api/v1/data-mgmt"


@pytest.fixture()
def floor(monkeypatch):
    """Set the effective floor without touching the environment provider."""
    def setter(minutes):
        monkeypatch.setattr(dmconfig, "schedule_min_interval_minutes", lambda: minutes)
    setter(60)
    return setter


def test_get_policy_returns_both_jobs_the_next_runs_and_the_limit(client, root, floor):
    v2(root, backup={"enabled": True, "cron": "0 2 * * *"})
    r = client.get(f"{U}/policy", headers=H).json()
    assert r["limits"] == {"min_interval_minutes": 60}
    assert r["policy"]["backup"]["cron"] == "0 2 * * *" and r["next_scheduled_backup"] and r["next_scheduled_cleanup"] is None


def test_put_policy_saves_a_valid_schedule_and_reports_nothing_odd(client, root, floor):
    r = client.put(f"{U}/policy", json={"backup": {"enabled": True, "cron": "0 3 * * 1-5"},
                                       "cleanup": {"enabled": True, "cron": "30 4 * * *"}}, headers=H)
    assert r.status_code == 200 and r.json()["warnings"] == []
    saved = policy.load_policy(root)
    assert saved["backup"]["cron"] == "0 3 * * 1-5" and saved["cleanup"]["enabled"]
    assert saved["runtime"]["backup"]["min_gap_minutes"] == 1440
    assert audit.read_events(root, 5, 0, "policy.edit")[1] == 1


def test_put_policy_refuses_a_bad_or_too_frequent_cron_with_a_code_and_the_job(client, root, floor):
    r = client.put(f"{U}/policy", json={"backup": {"enabled": True, "cron": "*/10 * * * *"}}, headers=H)
    assert r.status_code == 400
    assert r.json()["detail"] == {"code": "cron_too_frequent", "field": "expression", "min_interval_minutes": 60,
                                  "job": "backup"}
    r = client.put(f"{U}/policy", json={"cleanup": {"cron": "0 0 31 2 *"}}, headers=H)
    assert r.json()["detail"]["code"] == "cron_never_fires" and r.json()["detail"]["job"] == "cleanup"
    assert policy.load_policy(root)["backup"]["enabled"] is False  # nothing was written


def test_a_lowered_floor_allows_a_frequent_schedule_with_a_warning(client, root, floor, caplog):
    floor(5)
    with caplog.at_level(logging.WARNING):
        r = client.put(f"{U}/policy", json={"backup": {"enabled": True, "cron": "*/10 * * * *"}}, headers=H)
    assert r.status_code == 200 and r.json()["warnings"] == [{"job": "backup", "code": "high_frequency"}]
    assert "high_frequency_schedule job=backup" in caplog.text
    ov = client.get(f"{U}/overview", headers=H).json()
    assert "high_frequency" in [w["code"] for w in ov["warnings"]]


def test_schedule_preview_endpoint(client, floor):
    r = client.post(f"{U}/schedule/preview", json={"cron": "0 2 * * *"}, headers=H).json()
    assert r["valid"] and len(r["next"]) == 5 and r["limits"] == {"min_interval_minutes": 60}
    bad = client.post(f"{U}/schedule/preview", json={"cron": "*/5 * * * *"}, headers=H).json()
    assert not bad["valid"] and bad["errors"][0]["code"] == "cron_too_frequent"
    assert client.post(f"{U}/schedule/preview", json={"cron": "0 2 * * *"}).status_code == 401
    ok = client.post(f"{U}/schedule/preview", json={"cron": "0 0 L * *"}, headers=H).json()
    assert ok["valid"]  # month end is supported


def test_overview_reports_overrun_migration_and_pause(client, root, floor):
    v2(root, backup={"enabled": True, "cron": "*/30 * * * *", "max_failures": 1}, migration_note="interval_hours=36")
    set_runtime(root, "backup", min_gap_minutes=30, last_duration_seconds=1700, consecutive_failures=1)
    codes = [w["code"] for w in client.get(f"{U}/overview", headers=H).json()["warnings"]]
    assert {"schedule_overrun", "schedule_migrated", "schedule_paused", "high_frequency"} <= set(codes)


def test_overview_reports_triggers_coalesced(client, root, floor):
    v2(root, backup={"enabled": True, "cron": "0 * * * *"})
    set_runtime(
        root,
        "backup",
        last_coalesced_missed=4,
        # last_coalesced_at="2026-11-09T01:00:00Z",
        last_coalesced_at=ts(datetime.now(UTC) - timedelta(hours=1)),
        last_coalesced_reason="downtime_or_busy",
    )
    body = client.get(f"{U}/overview", headers=H).json()
    coal = [w for w in body["warnings"] if w["code"] == "triggers_coalesced"]
    assert len(coal) == 1
    assert coal[0]["severity"] == "warning"
    assert coal[0].get("job") == "backup"
    assert int(coal[0].get("missed") or 0) == 4


def test_a_restore_leaves_the_policy_file_alone(root, tool, fake_psql):
    from test_data_mgmt_restore_policy import RESTORE_STUB, run_restore, write_script

    v2(root, backup={"enabled": True, "cron": "0 4 * * *"})
    before = (root / ".dm" / "policy.json").read_bytes()
    rtool = write_script(root.parent / "rtool-cron.sh", RESTORE_STUB)
    run_restore(root, rtool, 0)
    assert (root / ".dm" / "policy.json").read_bytes() == before
