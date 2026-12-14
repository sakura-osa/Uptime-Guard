"""Restore orchestration (T6), schedule/retention bookkeeping (T7), download auth, restart watcher, seed delete.

These paths had no coverage; the restore one failed on every run (wrong call in the protective-backup step)."""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core import restart_watch
from app.core.ops_state import OpsState
from app.data_mgmt import audit, auth, catalog, policy, tasks
from app.data_mgmt.config import DataMgmtConfig, get_config
from app.data_mgmt.router import router
from test_data_mgmt import TOKEN, make_backup
from test_data_mgmt_worker import (  # noqa: F401  (fixtures)
    FAKE_TOOL,
    tool,
    fake_psql,
    make_worker,
    mode,
    no_state_cache,
    queue,
    root,
    write_script,
)

RESTORE_STUB = FAKE_TOOL.replace(
    '[ "$1" = dump ] || exit 64',
    'if [ "$1" = restore ]; then\n  env | sed \'s/=.*//\' | sort > "$BACKUP_DIR/.fake-restore-env"\n'
    '  cp "$BACKUP_DIR/.dm/state.json" "$BACKUP_DIR/.fake-state-restore" 2>/dev/null\n'
    '  exit "$(cat "$BACKUP_DIR/.fake-restore-rc" 2>/dev/null || echo 0)"\nfi\n[ "$1" = dump ] || exit 64',
)


@pytest.fixture()
def rtool(tmp_path_factory):
    return write_script(tmp_path_factory.mktemp("rtool") / "db-migrate.sh", RESTORE_STUB)


def run_restore(root, rtool, rc):
    make_backup(root, "b1")
    (root / ".fake-restore-rc").write_text(str(rc))
    w = make_worker(root, rtool)
    queue(root, type_="restore", backup_id="b1")
    assert w.run_once()
    return w, w.store.all()[0], w.state.snapshot()


def test_restore_success_hands_the_system_back_and_restarts_the_app(root, rtool, fake_psql):
    w, task, snap = run_restore(root, rtool, 0)
    assert task["status"] == "completed", task
    assert snap["write_lock"] is None and snap["forced_maintenance"] is None and snap["restore"] is None
    assert snap["restart_requested"]["task_id"] == task["task_id"]
    assert task["parameters"]["safety_backup_id"] == "b1-target-before-replace"
    during = json.loads((root / ".fake-state-restore").read_text())
    assert during["write_lock"] and during["restore"]["phase"] == "restore_started"
    env = (root / ".fake-restore-env").read_text().split()
    assert "DATA_MGMT_ADMIN_TOKEN" not in env and "FORCE" in env  # minimal environment


def test_restore_failing_before_commit_releases_everything(root, rtool, fake_psql):
    w, task, snap = run_restore(root, rtool, 1)
    assert (task["status"], task["error_code"]) == ("failed", "restore_failed")
    assert snap["write_lock"] is None and snap["restore"] is None
    assert snap["restart_requested"] is not None  # the app must leave its maintenance shell


def test_restore_failing_after_commit_keeps_the_lock(root, rtool, fake_psql):
    w, task, snap = run_restore(root, rtool, 3)
    assert task["error_code"] == "restore_inconsistent"
    assert snap["write_lock"] and snap["restore"]["phase"] == "recovery_required"


def test_protective_backup_failure_aborts_and_unlocks(root, rtool, fake_psql):
    make_backup(root, "b1")
    mode(root, "fail")
    w = make_worker(root, rtool)
    queue(root, type_="restore", backup_id="b1")
    assert w.run_once()
    task, snap = w.store.all()[0], w.state.snapshot()
    assert task["error_code"] == "pre_restore_backup_failed"
    assert snap["write_lock"] is None and snap["forced_maintenance"] is None and snap["restore"] is None


def test_a_crash_before_restore_started_does_not_leave_the_system_locked(root, rtool, fake_psql, monkeypatch):
    make_backup(root, "b1")
    w = make_worker(root, rtool)
    monkeypatch.setattr(w, "_pre_restore_dump", lambda *a: (_ for _ in ()).throw(RuntimeError("boom")))
    queue(root, type_="restore", backup_id="b1")
    assert w.run_once()
    assert w.store.all()[0]["error_code"] == "internal_error"
    assert w.state.snapshot()["write_lock"] is None


def test_manual_maintenance_survives_a_restore(root, rtool, fake_psql):
    from app.core.ops_state import REASON_MANUAL, make_flag

    w = make_worker(root, rtool)
    w.state.mutate(lambda d: d.update(forced_maintenance=make_flag(REASON_MANUAL, "admin-token")))
    make_backup(root, "b1")
    queue(root, type_="restore", backup_id="b1")
    assert w.run_once()
    assert w.state.snapshot()["forced_maintenance"]["reason"] == "manual"


# ---- scheduler bookkeeping ------------------------------------------------------------------------------
# ---- API ---------------------------------------------------------------------------------------------------
@pytest.fixture()
def cfg(root):
    return DataMgmtConfig(admin_token=TOKEN, backup_dir=root, trusted_proxy=False, environment="Production", stale_days=7)


@pytest.fixture()
def client(cfg, monkeypatch):
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: cfg
    return TestClient(app)


H = {"Authorization": f"Bearer {TOKEN}"}
U = "/api/v1/data-mgmt"


def test_policy_put_keeps_ops_log_retain_days(client, root):
    r = client.put(f"{U}/policy", json={"ops_log_retain_days": 14}, headers=H)
    assert r.status_code == 200 and r.json()["policy"]["ops_log_retain_days"] == 14
    assert client.get(f"{U}/policy", headers=H).json()["policy"]["ops_log_retain_days"] == 14
    assert client.put(f"{U}/policy", json={"ops_log_retain_days": 0}, headers=H).json()["policy"]["ops_log_retain_days"] == 0


def test_download_routes_follow_the_token_rules(client, cfg, root):
    make_backup(root, "b1")
    # wrong token: 401, audited, and limited like every other route
    assert client.get(f"{U}/backups/b1/download", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert audit.read_events(root, 10, 0, "auth.failed")[1] == 1
    for _ in range(auth.MAX_FAILURES):
        client.get(f"{U}/backups/b1/download")
    assert client.get(f"{U}/backups/b1/download", headers=H).status_code == 429
    # module off: 404, not 401
    auth.limiter.reset()
    off = DataMgmtConfig(admin_token="", backup_dir=root, trusted_proxy=False, environment="", stale_days=7)
    client.app.dependency_overrides[get_config] = lambda: off
    assert client.get(f"{U}/backups/b1/download").status_code == 404
    assert client.get(f"{U}/seeds/x/download?ticket=1.2.3").status_code == 404


def test_forwarded_for_is_ignored_unless_trusted(client, root):
    make_backup(root, "b1")
    client.get(f"{U}/backups/b1/download", headers={"X-Forwarded-For": "203.0.113.9"})
    ev = audit.read_events(root, 5, 0, "auth.failed")[0][0]
    assert ev["src_ip"] != "203.0.113.9"


def test_seed_delete_goes_through_the_worker(client, root, tool):
    catalog.write_seed_file(root, "seed-1", b"{}")
    tasks.write_worker_heartbeat(root, {"worker_id": "w"})
    assert client.delete(f"{U}/seeds/seed-1", headers=H).status_code == 400  # needs an Idempotency-Key
    r = client.delete(f"{U}/seeds/seed-1", headers={**H, "Idempotency-Key": "k" * 12})
    assert r.status_code == 202 and (root / "seed-1.seed.json").exists()  # the API deletes nothing itself
    w = make_worker(root, tool)
    assert w.run_once()
    assert not (root / "seed-1.seed.json").exists()
    assert w.store.all()[0]["status"] == "completed"
    assert audit.read_events(root, 5, 0, "seed.delete")[1] == 1


def test_seed_with_a_dump_cannot_be_deleted_alone(client, root):
    make_backup(root, "b1")
    catalog.write_seed_file(root, "b1", b"{}")
    tasks.write_worker_heartbeat(root, {"worker_id": "w"})
    r = client.delete(f"{U}/seeds/b1", headers={**H, "Idempotency-Key": "k" * 12})
    assert r.status_code == 409


# ---- audit prune ---------------------------------------------------------------------------------------------
def test_prune_drops_only_old_lines_and_skips_the_rewrite_when_nothing_is_old(root):
    path = audit.audit_path(root)
    old = (datetime.now(UTC) - timedelta(days=100)).strftime("%Y-%m-%dT%H:%M:%SZ")
    new = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    path.write_text(
        json.dumps({"ts": old, "action": "a"}) + "\nnot json\n" + json.dumps({"ts": new, "action": "b"}) + "\n"
    )
    assert audit.prune_events(root, 90) == 1
    assert [json.loads(x).get("action") for x in path.read_text().splitlines() if x.startswith("{")] == ["b"]
    assert "not json" in path.read_text()
    inode = path.stat().st_ino
    assert audit.prune_events(root, 90) == 0 and path.stat().st_ino == inode


# ---- restart watcher -----------------------------------------------------------------------------------------
def test_restart_request_is_acted_on_once_and_stale_ones_are_only_cleared(root):
    st = OpsState(root)
    started = "2026-10-22T10:00:00Z"
    st.mutate(lambda d: d.update(restart_requested={"at": "2026-10-22T09:00:00Z", "task_id": "T0", "set_by": "worker"}))
    assert restart_watch.pending_request(st, started) is None
    assert st.snapshot()["restart_requested"] is None
    st.mutate(lambda d: d.update(restart_requested={"at": "2026-10-22T10:00:05Z", "task_id": "T1", "set_by": "worker"}))
    req = restart_watch.pending_request(st, started)
    assert req["task_id"] == "T1" and req["set_by"] == "worker"  # fields survive normalisation
    assert restart_watch.acknowledge(st) and st.snapshot()["restart_requested"] is None


def test_restart_loop_stops_the_process_after_acknowledging(root):
    import asyncio

    st = OpsState(root)
    st.mutate(lambda d: d.update(restart_requested={"at": "2999-01-01T00:00:00Z", "task_id": "T1", "set_by": "worker"}))
    stopped = []
    asyncio.run(restart_watch.restart_watch_loop(st, poll_seconds=0.01, stop=lambda: stopped.append(1)))
    assert stopped == [1] and st.snapshot()["restart_requested"] is None


# ---- seed app version, and the operations log being part of cleanup -----------------------------------------
def test_seed_listing_reads_the_app_version_from_the_seed_meta_block(root):
    catalog.write_seed_file(root, "seed-a", json.dumps({"meta": {"app_version": "1.4.2"}, "settings": {}}).encode())
    catalog.write_seed_file(root, "seed-old", json.dumps({"settings": {}}).encode())
    catalog.write_seed_file(root, "seed-bad", b"not json")
    by_id = {s["seed_id"]: s for s in catalog.list_seeds(root)}
    assert by_id["seed-a"]["app_version"] == "1.4.2"
    assert by_id["seed-old"]["app_version"] is None and by_id["seed-bad"]["app_version"] is None


def test_exported_seed_carries_the_worker_app_version(root, tool, monkeypatch):
    w = make_worker(root, tool, app_version="2.0.0", app_commit="cafe123")

    async def fake_export(session, redact=True):  # no database in this test
        return {"version": 1, "settings": {}, "time_windows": []}

    class _Engine:
        async def dispose(self):
            pass

    monkeypatch.setattr("app.services.seed_snapshot.export_snapshot", fake_export)
    monkeypatch.setattr("sqlalchemy.ext.asyncio.create_async_engine", lambda *a, **k: _Engine())

    class _Session:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *a):
            return False

    monkeypatch.setattr("sqlalchemy.ext.asyncio.async_sessionmaker", lambda *a, **k: (lambda: _Session()))
    monkeypatch.setattr("app.db.url.build_database_url", lambda: "postgresql+asyncpg://x")
    queue(root, type_="seed_export")
    assert w.run_once()
    task = w.store.all()[0]
    assert task["status"] == "completed", task
    seed = catalog.list_seeds(root)[0]
    assert seed["app_version"] == "2.0.0" and seed["source"] == "standalone"
    assert json.loads((root / f"{seed['seed_id']}.seed.json").read_text())["meta"]["app_commit"] == "cafe123"


def test_cleanup_previews_and_trims_the_operations_log(root, tool):
    old = (datetime.now(UTC) - timedelta(days=100)).strftime("%Y-%m-%dT%H:%M:%SZ")
    audit.audit_path(root).write_text(json.dumps({"ts": old, "action": "x"}) + "\n")
    audit.record(root, action="backup.verify", result="ok")
    policy.save_policy(root, {"ops_log_retain_days": 30})
    preview = policy.retention_preview(root)
    assert preview["would_prune_log_lines"] == 1 and preview["ops_log_retain_days"] == 30
    w = make_worker(root, tool)
    queue(root, type_="cleanup")
    assert w.run_once()
    assert policy.retention_preview(root)["would_prune_log_lines"] == 0
    ev = audit.read_events(root, 10, 0, "backup.cleanup")[0][0]
    assert ev["detail"]["log_lines_pruned"] == 1
    assert audit.read_events(root, 10, 0, "backup.verify")[1] == 1  # recent lines stay


