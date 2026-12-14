"""The worker: backups, quiesce switches, deletes, recovery. The tool is a stub script, so every failure path
(crash, timeout, stop, bad checksum) can be provoked; the real script is exercised in test_data_mgmt_pg.py."""

from __future__ import annotations

import json
import os
import stat
import threading
import time
from pathlib import Path

import pytest

from app.core import ops_state
from app.core.ops_state import OpsState, make_flag
from app.data_mgmt import audit, catalog, tasks, worker
from app.data_mgmt.tasks import TaskStore
from app.data_mgmt.worker import Worker, WorkerConfig
from app.db.url import DatabaseTarget

PASSWORD = "hunter2-db-secret"

FAKE_TOOL = r"""#!/bin/sh
# stand-in for db-migrate.sh: behaviour is chosen by $BACKUP_DIR/.fake-mode
mode=$(cat "$BACKUP_DIR/.fake-mode" 2>/dev/null || echo ok)
[ "$1" = dump ] || exit 64
env | sed 's/=.*//' | sort > "$BACKUP_DIR/.fake-env-names"
cp "$BACKUP_DIR/.dm/state.json" "$BACKUP_DIR/.fake-state-during" 2>/dev/null
case "$mode" in
  fail) echo "pg_dump: error: connection failed: password=$SRC_PASS host=db" >&2; exit 1 ;;
  slow) sleep 30 ;;
esac
payload="PGDMP-fake-$OUT_NAME"
printf %s "$payload" > "$BACKUP_DIR/$OUT_NAME.dump"
sha=$(printf %s "$payload" | sha256sum | cut -d' ' -f1)
[ "$mode" = badsha ] && sha=0000000000000000000000000000000000000000000000000000000000000000
[ "$mode" = nomanifest ] && exit 0
{
  echo format=1; echo created=20261017T010203Z; echo "source_db=$SRC_DB"; echo "quiesced=$QUIESCED"
  echo "sha256=$sha"; echo schema=uptime_monitor; echo "size_bytes=${#payload}"; echo "trigger=$BACKUP_TRIGGER"
  [ -n "$BACKUP_NOTE" ] && echo "note=$BACKUP_NOTE"
  [ -n "$APP_VERSION_HINT" ] && echo "app_version=$APP_VERSION_HINT"
  [ "$QUIESCED" = 1 ] && echo table.entity=3
} > "$BACKUP_DIR/$OUT_NAME.dump.manifest"
echo "dump written"
"""

# stand-in for psql: prints the contents of <sessions file> (default 0). The worker gives psql a minimal
# environment on purpose, so the file's path is written into the script itself.
FAKE_PSQL = """#!/bin/sh
cat "{sessions}" 2>/dev/null || echo 0
"""



def _events(root, limit=100, action=None):
    """Newest-first audit events (the list only; read_events also returns the total)."""
    return audit.read_events(root, limit, 0, action)[0]

@pytest.fixture()
def root(tmp_path):
    (tmp_path / ".dm").mkdir()
    catalog.clear_cache()
    return tmp_path


@pytest.fixture(autouse=True)
def no_state_cache(monkeypatch):
    monkeypatch.setattr(ops_state, "CACHE_TTL_SECONDS", 0.0)


def write_script(path: Path, body: str) -> Path:
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return path


@pytest.fixture()
def tool(tmp_path_factory):
    return write_script(tmp_path_factory.mktemp("tool") / "db-migrate.sh", FAKE_TOOL)


@pytest.fixture()
def fake_psql(tmp_path_factory, monkeypatch, root):
    d = tmp_path_factory.mktemp("bin")
    sessions = root / ".fake-sessions"
    write_script(d / "psql", FAKE_PSQL.format(sessions=sessions))
    monkeypatch.setenv("PATH", f"{d}:{os.environ['PATH']}")
    return sessions


def make_worker(root, tool, **kw) -> Worker:
    cfg = WorkerConfig(
        backup_dir=root,
        tool_path=tool,
        db=DatabaseTarget("external", "db.example", 5432, "stats_db", "dbuser", PASSWORD),
        poll_seconds=0.2,
        backup_timeout=kw.pop("backup_timeout", 20.0),
        quiesce_wait=kw.pop("quiesce_wait", 2.0),
        app_version=kw.pop("app_version", "1.0.1"),
        app_commit=kw.pop("app_commit", "abc1234"),
        **kw,
    )
    return Worker(cfg, state=OpsState(root))


def queue(root, n=0, *, type_="backup", backup_id=None, **params):
    store = TaskStore(root)
    t, _ = store.create(
        type_,
        parameters={"trigger": "manual", **params},
        requested_by="admin-token",
        idempotency_key=f"key-{n:08d}",
        backup_id=backup_id,
    )
    return t["task_id"]


def run_one(w: Worker) -> dict:
    assert w.run_once() is True
    return w.store.all()[0]


def mode(root, value: str) -> None:
    (root / ".fake-mode").write_text(value)


def state_during(root) -> dict:
    return json.loads((root / ".fake-state-during").read_text())


# ---- backup: happy path and what the tool sees ---------------------------------------------------------------
def test_backup_completes_and_is_listed(root, tool):
    w = make_worker(root, tool)
    tid = queue(root, note="before upgrade")
    task = run_one(w)
    assert task["task_id"] == tid and task["status"] == "completed" and task["stage"] == "done"
    assert task["error_code"] is None and task["finished_at"]
    stem = task["backup_id"]
    assert stem.endswith("-stats_db")
    backup = catalog.load_backup(root, stem)
    assert backup.status == "completed" and backup.trigger == "manual"
    assert (backup.note, backup.app_version, backup.quiesced) == ("before upgrade", "1.0.1", False)
    ev = _events(root, 5, "backup.create")[0]
    assert (ev["actor"], ev["object"], ev["task_id"], ev["result"]) == ("worker", stem, tid, "ok")


def test_no_task_means_run_once_is_false(root, tool):
    assert make_worker(root, tool).run_once() is False


def test_the_tool_gets_a_minimal_environment(root, tool, monkeypatch):
    monkeypatch.setenv("SOME_UNRELATED_SECRET", "x")
    monkeypatch.setenv("DATA_MGMT_ADMIN_TOKEN", "t" * 32)
    w = make_worker(root, tool)
    queue(root)
    run_one(w)
    names = set((root / ".fake-env-names").read_text().split())
    assert {
        "SRC_HOST",
        "SRC_PORT",
        "SRC_USER",
        "SRC_PASS",
        "SRC_DB",
        "BACKUP_DIR",
        "OUT_NAME",
        "BACKUP_TRIGGER",
    } <= names
    assert "SOME_UNRELATED_SECRET" not in names and "DATA_MGMT_ADMIN_TOKEN" not in names
    assert not {n for n in names if n.startswith("DST_")}


def test_the_task_records_progress_and_never_keeps_the_password(root, tool):
    w = make_worker(root, tool)
    queue(root)
    task = run_one(w)
    assert PASSWORD not in json.dumps(task)


def test_two_backups_in_the_same_second_get_distinct_names(root, tool, monkeypatch):
    monkeypatch.setattr(worker.time, "strftime", lambda fmt, t=None: "20261017T010203Z")
    w = make_worker(root, tool)
    queue(root, 1)
    queue(root, 2)
    w.run_once()
    w.run_once()
    ids = sorted(t["backup_id"] for t in w.store.all())
    assert ids == ["20261017T010203Z-stats_db", "20261017T010203Z-stats_db-2"]


# ---- backup: failure paths -------------------------------------------------------------------------------------
def test_dump_failure_is_reported_without_the_password(root, tool):
    mode(root, "fail")
    w = make_worker(root, tool)
    queue(root)
    task = run_one(w)
    assert task["status"] == "failed" and task["error_code"] == "dump_failed"
    assert PASSWORD not in json.dumps(task) and "***" in task["log_tail"]
    assert not list(root.glob("*.dump"))


def test_a_bad_checksum_fails_the_task(root, tool):
    mode(root, "badsha")
    w = make_worker(root, tool)
    queue(root)
    assert run_one(w)["error_code"] == "verify_failed"


def test_a_dump_without_a_manifest_is_not_a_success(root, tool):
    mode(root, "nomanifest")
    w = make_worker(root, tool)
    queue(root)
    assert run_one(w)["error_code"] == "publish_failed"


def test_missing_tool_fails_cleanly(root, tmp_path):
    w = make_worker(root, tmp_path / "nope.sh")
    queue(root)
    assert run_one(w)["error_code"] == "tool_missing"


def test_timeout_stops_the_tool_and_fails(root, tool):
    mode(root, "slow")
    w = make_worker(root, tool, backup_timeout=1.0)
    queue(root)
    start = time.monotonic()
    task = run_one(w)
    assert task["error_code"] == "timeout" and time.monotonic() - start < 15
    assert w._current_proc is None


def test_a_stop_request_ends_the_running_backup(root, tool):
    mode(root, "slow")
    w = make_worker(root, tool)
    queue(root)
    threading.Timer(0.8, w.stop_event.set).start()
    assert run_one(w)["error_code"] == "worker_stopped"


def test_a_crash_in_a_handler_ends_the_task_not_the_worker(root, tool, monkeypatch):
    w = make_worker(root, tool)
    monkeypatch.setattr(w, "_new_stem", lambda: (_ for _ in ()).throw(RuntimeError("boom")))
    queue(root, 1)
    queue(root, 2)
    first = w.run_once()
    assert first and w.run_once() is True  # the second task still gets picked up
    assert {t["error_code"] for t in w.store.all()} == {"internal_error"}


def test_an_unknown_task_type_is_rejected(root, tool):
    w = make_worker(root, tool)
    store = TaskStore(root)
    t, _ = store.create("explode", parameters={}, requested_by="x", idempotency_key="key-00000001")
    w.run_once()
    assert store.get(t["task_id"])["error_code"] == "unknown_task_type"


def test_a_task_cancelled_before_it_starts_is_never_run(root, tool):
    w = make_worker(root, tool)
    tid = queue(root)
    w.store.request_cancel(tid)
    assert w.run_once() is False and not list(root.glob("*.dump"))


# ---- quiesce -----------------------------------------------------------------------------------------------
def test_quiesced_backup_holds_both_switches_only_while_dumping(root, tool, fake_psql):
    w = make_worker(root, tool)
    queue(root, quiesce=True)
    task = run_one(w)
    assert task["status"] == "completed"
    during = state_during(root)
    assert (
        during["forced_maintenance"]["reason"] == "backup"
        and during["write_lock"]["task_id"] == task["task_id"]
    )
    after = OpsState(root).snapshot()
    assert after["forced_maintenance"] is None and after["write_lock"] is None
    assert catalog.load_backup(root, task["backup_id"]).quiesced is True


def test_a_plain_backup_touches_no_switches(root, tool):
    w = make_worker(root, tool)
    queue(root)
    run_one(w)
    during = state_during(root) if (root / ".fake-state-during").exists() else {}
    assert not during.get("forced_maintenance") and not during.get("write_lock")


def test_switches_are_released_when_the_dump_fails(root, tool, fake_psql):
    mode(root, "fail")
    w = make_worker(root, tool)
    queue(root, quiesce=True)
    assert run_one(w)["status"] == "failed"
    s = OpsState(root).snapshot()
    assert s["forced_maintenance"] is None and s["write_lock"] is None


def test_quiesce_waits_for_the_application_to_go_idle(root, tool, fake_psql):
    fake_psql.write_text("2")
    w = make_worker(root, tool, quiesce_wait=10.0)
    queue(root, quiesce=True)
    threading.Timer(1.2, lambda: fake_psql.write_text("0")).start()
    start = time.monotonic()
    assert run_one(w)["status"] == "completed" and time.monotonic() - start >= 1.0


def test_quiesce_gives_up_if_the_application_never_goes_idle(root, tool, fake_psql):
    fake_psql.write_text("4")
    w = make_worker(root, tool, quiesce_wait=1.0)
    queue(root, quiesce=True)
    task = run_one(w)
    assert task["error_code"] == "quiesce_timeout"
    assert not list(root.glob("*.dump"))
    s = OpsState(root).snapshot()
    assert s["forced_maintenance"] is None and s["write_lock"] is None


def test_manual_maintenance_is_left_alone(root, tool, fake_psql):
    OpsState(root).mutate(lambda d: d.update(forced_maintenance=make_flag("manual", "admin-token")))
    w = make_worker(root, tool)
    queue(root, quiesce=True)
    run_one(w)
    s = OpsState(root).snapshot()
    assert s["forced_maintenance"]["reason"] == "manual" and s["write_lock"] is None


@pytest.mark.parametrize("setup", ["write_lock", "restore_phase"])
def test_quiesced_backup_refuses_to_run_during_a_restore(root, tool, fake_psql, setup):
    def change(d):
        if setup == "write_lock":
            d["write_lock"] = make_flag("restore", "worker", task_id="R1")
        else:
            d["restore"] = {"task_id": "R1", "phase": "restore_started", "backup_id": "b"}

    OpsState(root).mutate(change)
    w = make_worker(root, tool)
    queue(root, quiesce=True)
    task = run_one(w)
    assert task["error_code"] == "system_locked" and not list(root.glob("*.dump"))
    s = OpsState(root).snapshot()
    assert (s["write_lock"] or {}).get(
        "task_id", "R1"
    ) == "R1"  # the restore's lock was not touched
    if setup == "restore_phase":
        assert s["restore"]["phase"] == "restore_started"


def test_missing_psql_is_a_clear_failure(root, tool, monkeypatch):
    monkeypatch.setenv("PATH", "/nonexistent")
    w = make_worker(root, tool)
    queue(root, quiesce=True)
    task = run_one(w)
    assert task["error_code"] == "psql_missing"
    s = OpsState(root).snapshot()
    assert s["write_lock"] is None


# ---- delete --------------------------------------------------------------------------------------------------
def make_files(root, stem, *, manifest=True, cron=False):
    (root / f"{stem}.dump").write_bytes(b"PGDMP")
    if manifest:
        (root / f"{stem}.dump.manifest").write_text("format=1\nsha256=ab\n")
    if cron:
        (root / f"{stem}.dump.cron.sql").write_text("select 1;")


def test_delete_removes_every_file_of_the_backup_and_audits(root, tool):
    make_files(root, "b1", cron=True)
    make_files(root, "b2")
    w = make_worker(root, tool)
    tid = queue(root, type_="delete", backup_id="b1")
    task = run_one(w)
    assert task["status"] == "completed" and task["task_id"] == tid
    assert sorted(p.name for p in root.glob("b*")) == ["b2.dump", "b2.dump.manifest"]
    ev = _events(root, 5, "backup.delete")[0]
    assert (ev["object"], ev["actor"], ev["detail"]["files"]) == ("b1", "worker", 3)


def test_delete_can_remove_an_incomplete_dump(root, tool):
    make_files(root, "half", manifest=False)
    w = make_worker(root, tool)
    queue(root, type_="delete", backup_id="half")
    assert run_one(w)["status"] == "completed" and not (root / "half.dump").exists()


def test_delete_of_a_missing_or_invalid_backup_fails(root, tool):
    w = make_worker(root, tool)
    queue(root, 1, type_="delete", backup_id="nope")
    queue(root, 2, type_="delete", backup_id="../etc/passwd")
    w.run_once()
    w.run_once()
    assert {t["error_code"] for t in w.store.all()} == {"backup_not_found"}


def test_delete_never_follows_a_symlink(root, tool, tmp_path_factory):
    outside = tmp_path_factory.mktemp("o") / "keep.dump"
    outside.write_bytes(b"precious")
    (root / "evil.dump").symlink_to(outside)
    w = make_worker(root, tool)
    queue(root, type_="delete", backup_id="evil")
    assert run_one(w)["error_code"] == "backup_not_found"
    assert outside.read_bytes() == b"precious"


def test_delete_is_refused_while_another_task_uses_the_backup(root, tool):
    make_files(root, "b1")
    w = make_worker(root, tool)
    busy = queue(root, 1, type_="delete", backup_id="b1")
    w.store.update(busy, lambda t: t.update(status="running"))  # stands in for e.g. a restore of b1
    queue(root, 2, type_="delete", backup_id="b1")
    w.run_once()
    states = {t["task_id"]: t for t in w.store.all()}
    failed = [t for t in states.values() if t["error_code"] == "backup_in_use"]
    assert len(failed) == 1 and (root / "b1.dump").exists()


# ---- recovery and lifecycle --------------------------------------------------------------------------------
def test_recover_fails_orphaned_running_tasks_and_clears_backup_switches(root, tool):
    w = make_worker(root, tool)
    tid = queue(root, quiesce=True)
    w.store.claim_next("dead-worker")
    OpsState(root).mutate(
        lambda d: d.update(
            forced_maintenance=make_flag("backup", "worker", task_id=tid),
            write_lock=make_flag("backup", "worker", task_id=tid),
        )
    )
    w.recover()
    task = w.store.get(tid)
    assert task["status"] == "failed" and task["error_code"] == "worker_lost"
    s = OpsState(root).snapshot()
    assert s["forced_maintenance"] is None and s["write_lock"] is None


def test_recover_leaves_switches_it_does_not_own(root, tool):
    OpsState(root).mutate(
        lambda d: d.update(
            forced_maintenance=make_flag("manual", "admin-token"),
            write_lock=make_flag("restore", "worker", task_id="R1"),
            restore={"task_id": "R1", "phase": "recovery_required", "backup_id": "b"},
        )
    )
    make_worker(root, tool).recover()
    s = OpsState(root).snapshot()
    assert s["forced_maintenance"]["reason"] == "manual" and s["write_lock"]["reason"] == "restore"
    assert s["restore"]["phase"] == "recovery_required"


def test_recover_keeps_switches_of_a_task_that_is_still_queued(root, tool):
    w = make_worker(root, tool)
    tid = queue(root)
    OpsState(root).mutate(
        lambda d: d.update(forced_maintenance=make_flag("backup", "worker", task_id=tid))
    )
    w.recover()
    assert OpsState(root).snapshot()["forced_maintenance"] is not None


def test_only_one_worker_per_backup_directory(root, tool):
    a, b = make_worker(root, tool), make_worker(root, tool)
    a.acquire_singleton()
    with pytest.raises(RuntimeError, match="already running"):
        b.acquire_singleton()


def test_heartbeat_is_published(root, tool):
    w = make_worker(root, tool)
    assert tasks.worker_status(root)["alive"] is False
    w.beat(force=True)
    st = tasks.worker_status(root)
    assert st["alive"] and st["worker_id"] == w.worker_id and st["version"] == "1.0.1"


def test_run_forever_processes_queued_tasks_until_stopped(root, tool):
    w = make_worker(root, tool)
    queue(root)
    t = threading.Thread(target=w.run_forever)
    t.start()
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and not all(
        x["status"] == "completed" for x in w.store.all()
    ):
        time.sleep(0.1)
    w.stop_event.set()
    t.join(timeout=5)
    assert not t.is_alive() and all(x["status"] == "completed" for x in w.store.all())
    assert tasks.worker_status(root)["alive"]


def test_config_is_read_from_the_environment(tmp_path):
    from app.core.env_provider import EnvProvider

    cfg = worker.load_worker_config(
        EnvProvider(
            {
                "DATA_MGMT_BACKUP_DIR": str(tmp_path),
                "DM_DB_MIGRATE_SH": "/x/db-migrate.sh",
                "DB_MODE": "external",
                "PG_HOST": "h",
                "PG_PORT": "5433",
                "PG_DB": "d",
                "PG_USER": "u",
                "PG_PASS": "p",
                "DM_BACKUP_TIMEOUT_SECONDS": "5",
            }
        )
    )
    assert cfg.backup_dir == tmp_path and cfg.tool_path == Path("/x/db-migrate.sh")
    assert (cfg.db.host, cfg.db.port, cfg.db.database) == ("h", 5433, "d")
    assert cfg.backup_timeout == 10.0 and cfg.secrets == ("p",)  # clamped to the minimum
