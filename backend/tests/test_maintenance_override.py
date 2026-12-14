"""forced_maintenance / write_lock wired into the application: no probes, no alerts, no writes."""

from __future__ import annotations

import asyncio
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from app.checks.base import CHECKER_REGISTRY, BaseChecker
from app.core import ops_state, scheduler
from app.core.ops_state import OpsState, make_flag
from app.enums.status_type import Status
from app.services.watcher import Watcher


@pytest.fixture(autouse=True)
def state(tmp_path, monkeypatch):
    monkeypatch.setattr(ops_state, "CACHE_TTL_SECONDS", 0.0)
    s = OpsState(tmp_path)
    ops_state.set_default_state(s)
    yield s
    ops_state.set_default_state(None)


def force_maintenance(s: OpsState, on: bool = True) -> None:
    s.mutate(lambda d: d.update(forced_maintenance=make_flag("manual", "test") if on else None))


def lock_writes(s: OpsState, on: bool = True) -> None:
    s.mutate(
        lambda d: d.update(write_lock=make_flag("restore", "worker", task_id="T1") if on else None)
    )


# ---- scheduler: the switch is part of the "now" check only -----------------------------------------------
def test_is_in_period_honours_the_switch_for_maintenance_only(state):
    assert not scheduler.is_in_period(Status.MAINTENANCE)
    force_maintenance(state)
    assert scheduler.is_in_period(Status.MAINTENANCE)
    assert not scheduler.is_in_period(Status.DND)  # DND is untouched
    force_maintenance(state, False)
    assert not scheduler.is_in_period(Status.MAINTENANCE)


def test_schedule_functions_stay_pure(state):
    """Segment/report boundaries are derived from the configured windows, never from the switch."""
    force_maintenance(state)
    at = datetime.now(scheduler.TZ)
    assert not scheduler.is_in_period_at(Status.MAINTENANCE, at)
    assert not scheduler.is_in_period_for_check_at(Status.MAINTENANCE, at)
    assert not scheduler.get_schedule_state(None, at).maintenance
    assert not scheduler.get_schedule_state_for_check(None, at).maintenance


# ---- watcher: every resolution path -------------------------------------------------------------------
@pytest.mark.parametrize(
    "make_watcher",
    [
        lambda: Watcher(),
        lambda: Watcher(
            in_maintenance=False, in_dnd=False
        ),  # explicit values, as the manual API may pass
    ],
)
@pytest.mark.parametrize("scheduled", [False, True])
def test_watcher_resolves_maintenance_while_forced(state, make_watcher, scheduled):
    item = {"id": 1, "_scheduled_at": datetime.now(scheduler.TZ)} if scheduled else {"id": 1}
    assert make_watcher()._resolve_schedule_state(item) == (False, False)
    force_maintenance(state)
    assert make_watcher()._resolve_schedule_state(item) == (False, True)


# ---- the regression that matters: no real probe while Maintenance is on -----------------------------------
class CountingChecker(BaseChecker):
    probes = 0
    posted: list[str] = []

    async def check(self, session, item, in_dnd, in_maintenance):
        CountingChecker.probes += 1

    async def post_status(self, session, item, status, message, start_time, *args, **kwargs):
        CountingChecker.posted.append(status)


@pytest.fixture()
def counting(monkeypatch):
    CountingChecker.probes = 0
    CountingChecker.posted = []
    monkeypatch.setitem(CHECKER_REGISTRY, "T3STUB", CountingChecker)
    return CountingChecker


def item(**extra) -> dict:
    return {
        "id": 7,
        "entity_id": 7,
        "name": "stub",
        "check_type": "T3STUB",
        "interval": 60,
        **extra,
    }


def test_probe_runs_when_nothing_is_forced(state, counting):
    asyncio.run(Watcher().check_target(None, item()))
    assert counting.probes == 1 and counting.posted == []


@pytest.mark.parametrize("scheduled", [False, True])
def test_no_probe_while_forced_maintenance_is_on(state, counting, scheduled):
    force_maintenance(state)
    it = item(_scheduled_at=datetime.now(scheduler.TZ)) if scheduled else item()
    asyncio.run(Watcher().check_target(None, it))
    assert counting.probes == 0
    assert counting.posted == [Status.MAINTENANCE.value]


def test_probing_resumes_when_the_switch_is_cleared(state, counting):
    force_maintenance(state)
    asyncio.run(Watcher().check_target(None, item()))
    force_maintenance(state, False)
    asyncio.run(Watcher().check_target(None, item()))
    assert counting.probes == 1


def test_batch_path_used_by_the_watcher_loop_and_manual_api_also_skips(state, counting):
    force_maintenance(state)
    asyncio.run(Watcher().check_target_items([item(), item(id=8, entity_id=8)]))
    assert counting.probes == 0 and counting.posted == [Status.MAINTENANCE.value] * 2


def test_notification_runtime_reports_maintenance_while_forced(state):
    """notify_gate derives its Maintenance flag from is_in_period, so alerts are held back too."""
    from app.services.notify_gate import get_notify_runtime

    assert not get_notify_runtime().in_maintenance
    force_maintenance(state)
    assert get_notify_runtime().in_maintenance


# ---- write gate ------------------------------------------------------------------------------------------
@pytest.fixture()
def client(monkeypatch):
    from app.core import api_auth
    from app.main import app

    token = "t" * 64
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: token)
    return TestClient(
        app,
        headers={"Authorization": f"Bearer {token}"},
    )  # no `with`: the lifespan (background tasks, DB) is not started


def test_writes_pass_the_gate_when_unlocked(state, client):
    assert client.post("/api/v1/anything", json={}).status_code != 503


def test_writes_are_refused_while_locked_but_reads_are_not(state, client):
    lock_writes(state)
    for method in ("post", "put", "patch", "delete"):
        resp = getattr(client, method)("/api/v1/anything")
        assert resp.status_code == 503, method
        assert resp.json()["detail"] == {
            "code": "system_maintenance",
            "message": "The system is in maintenance; writes are temporarily refused.",
            "task_id": "T1",
        }
        assert resp.headers["retry-after"] == "30"
    assert client.get("/api/v1/anything").status_code != 503
    assert client.options("/api/v1/anything").status_code != 503
    assert client.get("/healthz").status_code != 503


def test_data_management_is_exempt_from_the_write_gate(state, client):
    lock_writes(state)
    resp = client.post("/api/v1/data-mgmt/state/maintenance", json={"enabled": True})
    assert resp.status_code != 503  # answered by the module itself (404 or 401, never the gate)


def test_gate_response_still_carries_cors_headers(state, client):
    lock_writes(state)
    resp = client.post("/api/v1/anything", headers={"Origin": "http://localhost:8088"})
    assert resp.status_code == 503 and resp.headers.get("access-control-allow-origin")


def test_gate_lifts_when_the_lock_is_released(state, client):
    lock_writes(state)
    assert client.post("/api/v1/anything").status_code == 503
    lock_writes(state, False)
    assert client.post("/api/v1/anything").status_code != 503


def test_forced_maintenance_alone_does_not_reject_writes(state, client):
    force_maintenance(state)
    assert client.post("/api/v1/anything").status_code != 503


# ---- boot gate ---------------------------------------------------------------------------------------
class _Touched(Exception):
    pass


def _run_lifespan(monkeypatch):
    """Run the app lifespan with fakes; returns (started task names, db touched?)."""
    import app.main as m

    started: list[str] = []

    async def fake(name):
        started.append(name)
        await asyncio.sleep(3600)

    class DB:
        touched = False

        def __call__(self):
            DB.touched = True
            raise _Touched

    monkeypatch.setattr(m, "watcher_loop", lambda: fake("watcher"))
    monkeypatch.setattr(m, "stat_cleanup_task", lambda: fake("stat"))
    monkeypatch.setattr(m, "history_cleanup_task", lambda **kw: fake("history"))
    monkeypatch.setattr(m, "AsyncSessionLocal", DB())

    async def go():
        async with m.lifespan(m.app):
            await asyncio.sleep(0)  # let created tasks begin

    asyncio.run(go())
    return started, DB.touched


def test_normal_boot_starts_the_background_tasks(state, monkeypatch):
    started, _ = _run_lifespan(monkeypatch)
    assert sorted(started) == ["history", "stat", "watcher"]


@pytest.mark.parametrize("how", ["write_lock", "restore_started", "recovery_required"])
def test_boot_gate_starts_nothing_and_never_touches_the_database(state, monkeypatch, how):
    if how == "write_lock":
        lock_writes(state)
    else:
        state.mutate(lambda d: d.update(restore={"task_id": "T", "phase": how, "backup_id": "b"}))
    started, touched = _run_lifespan(monkeypatch)
    assert started == [] and touched is False


def test_boot_gate_ignores_forced_maintenance_alone(state, monkeypatch):
    force_maintenance(state)
    started, _ = _run_lifespan(monkeypatch)
    assert len(started) == 3


# ---- background writers pause under the write lock --------------------------------------------------------
class _Stop(Exception):
    pass


def _sleeper(calls):
    async def sleep(seconds):
        calls.append(seconds)
        if len(calls) >= 2:
            raise _Stop

    return sleep


def test_watcher_loop_does_nothing_while_locked(state, monkeypatch):
    from app.tasks import watcher_task

    lock_writes(state)
    sleeps: list[float] = []
    touched = []
    monkeypatch.setattr(watcher_task.asyncio, "sleep", _sleeper(sleeps))
    monkeypatch.setattr(BaseChecker, "get_watch_targets", lambda *a, **k: touched.append(1))
    with pytest.raises(_Stop):
        asyncio.run(watcher_task.watcher_loop())
    assert touched == [] and sleeps == [watcher_task.WRITE_LOCK_POLL_SECONDS] * 2


def test_history_cleanup_skips_while_locked(state, monkeypatch):
    from app.tasks import history_cleanup

    lock_writes(state)
    sleeps: list[float] = []
    monkeypatch.setattr(history_cleanup.asyncio, "sleep", _sleeper(sleeps))

    def factory():
        raise AssertionError("database session opened while the write lock is set")

    with pytest.raises(_Stop):
        asyncio.run(
            history_cleanup.history_cleanup_task(session_factory=factory, interval_seconds=3600)
        )
    assert sleeps == [60, 60]


def test_stat_cleanup_skips_while_locked(state, monkeypatch):
    from app.tasks import stat_cleanup

    lock_writes(state)
    sleeps: list[float] = []

    async def first_sleep(seconds):  # the task waits 30s for startup before its loop
        sleeps.append(seconds)
        if len(sleeps) >= 3:
            raise _Stop

    ran: list[int] = []

    async def record():  # the loop swallows exceptions, so count calls instead of raising
        ran.append(1)

    monkeypatch.setattr(stat_cleanup.asyncio, "sleep", first_sleep)
    monkeypatch.setattr(stat_cleanup, "cleanup_once", record)
    with pytest.raises(_Stop):
        asyncio.run(stat_cleanup.stat_cleanup_task())
    assert ran == [] and sleeps[0] == 30 and sleeps[1:] == [60, 60]


# ---- migration at container start --------------------------------------------------------------------
def test_migration_is_skipped_while_blocked(state, monkeypatch, capsys):
    from app.db import migrate

    def boom():
        raise AssertionError("migration ran during a restore")

    monkeypatch.setattr(migrate, "_run", boom)
    lock_writes(state)
    assert migrate.main() == 0
    assert "skipped" in capsys.readouterr().err


def test_migration_runs_when_not_blocked(state, monkeypatch):
    from app.db import migrate

    ran = []
    monkeypatch.setattr(migrate, "_run", lambda: ran.append(1))
    assert migrate.main() == 0 and ran == [1]


def test_database_sessions_are_named_for_the_worker():
    from app.db import database

    assert database.APP_DB_APPLICATION_NAME == "uptime-guard-app"
    assert database.engine.dialect.name == "postgresql"


# ---- the browser UI calls the API cross-origin: preflights for its methods and headers must pass -------------
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/v1/data-mgmt/overview"),
        ("POST", "/api/v1/data-mgmt/backups"),
        ("DELETE", "/api/v1/data-mgmt/backups/b1"),
        ("POST", "/api/v1/data-mgmt/state/maintenance"),
    ],
)
def test_cors_preflight_allows_the_data_tab_requests(client, method, path):
    resp = client.options(
        path,
        headers={
            "Origin": "http://localhost:8088",
            "Access-Control-Request-Method": method,
            "Access-Control-Request-Headers": "authorization,idempotency-key,content-type",
        },
    )
    assert resp.status_code == 200
    assert method in resp.headers["access-control-allow-methods"]
    allowed = resp.headers["access-control-allow-headers"].lower()
    assert "authorization" in allowed and "idempotency-key" in allowed
