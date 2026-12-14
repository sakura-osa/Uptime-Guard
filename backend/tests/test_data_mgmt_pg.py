"""End to end against a REAL PostgreSQL and the REAL backend/tools/db-migrate.sh.

Skipped unless a server is configured (the user must be allowed to CREATE DATABASE):

    TEST_PG_HOST=127.0.0.1 TEST_PG_PORT=5432 TEST_PG_USER=postgres TEST_PG_PASS=... pytest tests/test_data_mgmt_pg.py

Needs psql, pg_dump, pg_restore, flock and sha256sum on PATH.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

import pytest

from app.core import ops_state
from app.core.ops_state import OpsState
from app.data_mgmt import catalog, tasks
from app.data_mgmt.worker import Worker, WorkerConfig
from app.db.url import DatabaseTarget

HOST = os.environ.get("TEST_PG_HOST", "")
PORT = os.environ.get("TEST_PG_PORT", "5432")
USER = os.environ.get("TEST_PG_USER", "")
PASSWORD = os.environ.get("TEST_PG_PASS", "")
TOOL = Path(__file__).resolve().parents[1] / "tools" / "db-migrate.sh"

pytestmark = pytest.mark.skipif(
    not (HOST and USER)
    or not all(shutil.which(t) for t in ("psql", "pg_dump", "pg_restore", "flock", "sha256sum")),
    reason="needs TEST_PG_HOST/TEST_PG_USER and the PostgreSQL client tools",
)

SEED = """
CREATE SCHEMA uptime_monitor;
CREATE TABLE uptime_monitor.alembic_version (version_num varchar(32) PRIMARY KEY);
INSERT INTO uptime_monitor.alembic_version VALUES ('d3f8a1c92e57');
CREATE TABLE uptime_monitor.entity (id serial PRIMARY KEY, name text NOT NULL);
INSERT INTO uptime_monitor.entity(name) VALUES ('a'), ('b'), ('c');
"""


def psql(db: str, sql: str, *, user: str = USER, password: str = PASSWORD) -> str:
    out = subprocess.run(
        [
            "psql",
            "-X",
            "-q",
            "-At",
            "-h",
            HOST,
            "-p",
            PORT,
            "-U",
            user,
            "-d",
            db,
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            sql,
        ],
        env={**os.environ, "PGPASSWORD": password},
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.strip()


@pytest.fixture()
def db():
    name = f"dm_pg_{uuid.uuid4().hex[:8]}"
    psql("postgres", f"CREATE DATABASE {name}")
    psql(name, SEED)
    yield name
    psql("postgres", f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")


@pytest.fixture()
def root(tmp_path, monkeypatch):
    (tmp_path / ".dm").mkdir()
    catalog.clear_cache()
    monkeypatch.setattr(ops_state, "CACHE_TTL_SECONDS", 0.0)
    return tmp_path


def make_worker(root, db, *, password: str = PASSWORD, quiesce_wait: float = 15.0) -> Worker:
    cfg = WorkerConfig(
        backup_dir=root,
        tool_path=TOOL,
        db=DatabaseTarget("external", HOST, int(PORT), db, USER, password),
        backup_timeout=60.0,
        quiesce_wait=quiesce_wait,
        app_version="9.9.9",
    )
    return Worker(cfg, state=OpsState(root))


def queue(root, **params) -> str:
    t, _ = tasks.TaskStore(root).create(
        "backup",
        parameters={"trigger": "manual", **params},
        requested_by="admin-token",
        idempotency_key=f"key-{uuid.uuid4().hex[:12]}",
    )
    return t["task_id"]


def test_plain_backup_with_the_real_tool(root, db):
    w = make_worker(root, db)
    tid = queue(root, note="real tool")
    assert w.run_once()
    task = w.store.get(tid)
    assert task["status"] == "completed", task
    b = catalog.load_backup(root, task["backup_id"])
    assert b.status == "completed" and b.trigger == "manual" and b.note == "real tool"
    assert b.app_version == "9.9.9" and b.quiesced is False and b.schema == "uptime_monitor"
    assert b.alembic == "d3f8a1c92e57" and b.pg_dump_version
    assert (root / f"{b.backup_id}.dump").stat().st_mode & 0o077 == 0  # owner-only
    assert not list((root / ".partial").glob("*"))


def test_quiesced_backup_waits_for_application_sessions_then_restores_and_verifies(root, db):
    # a session named like the application, running a statement for ~3 seconds
    holder = subprocess.Popen(
        [
            "psql",
            "-X",
            "-q",
            "-h",
            HOST,
            "-p",
            PORT,
            "-U",
            USER,
            "-d",
            db,
            "-c",
            "SELECT pg_sleep(3)",
        ],
        env={**os.environ, "PGPASSWORD": PASSWORD, "PGAPPNAME": "uptime-guard-app"},
    )
    time.sleep(0.7)
    w = make_worker(root, db)
    tid = queue(root, quiesce=True)
    seen = {}

    def watch():
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            s = OpsState(root).snapshot()
            if s["write_lock"]:
                seen["lock"] = s["write_lock"]
                return
            time.sleep(0.05)

    t = threading.Thread(target=watch)
    t.start()
    start = time.monotonic()
    assert w.run_once()
    elapsed = time.monotonic() - start
    t.join()
    holder.wait()
    task = w.store.get(tid)
    assert task["status"] == "completed", task
    assert elapsed >= 1.5, "the worker did not wait for the busy application session"
    assert seen["lock"]["reason"] == "backup" and seen["lock"]["task_id"] == tid
    s = OpsState(root).snapshot()
    assert s["write_lock"] is None and s["forced_maintenance"] is None

    b = catalog.load_backup(root, task["backup_id"])
    assert b.quiesced is True
    assert "table.entity=3" in (root / f"{b.backup_id}.dump.manifest").read_text()

    # the backup the worker made is restorable by the real tool, with row counts verified
    target = f"{db}_restored"
    psql("postgres", f"CREATE DATABASE {target}")
    try:
        out = subprocess.run(
            ["sh", str(TOOL), "restore"],
            env={
                "PATH": os.environ["PATH"],
                "DST_HOST": HOST,
                "DST_PORT": PORT,
                "DST_USER": USER,
                "DST_PASS": PASSWORD,
                "DST_DB": target,
                "BACKUP_DIR": str(root),
                "RESTORE_FILE": str(root / f"{b.backup_id}.dump"),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert out.returncode == 0, out.stdout + out.stderr
        assert psql(target, "SELECT count(*) FROM uptime_monitor.entity") == "3"
    finally:
        psql("postgres", f"DROP DATABASE IF EXISTS {target} WITH (FORCE)")


def test_wrong_password_fails_without_leaking_it(root, db):
    w = make_worker(root, db, password="wrong-password-123")
    tid = queue(root)
    assert w.run_once()
    task = w.store.get(tid)
    assert task["status"] == "failed" and task["error_code"] in ("dump_failed",)
    assert "wrong-password-123" not in str(task)
    assert not list(root.glob("*.dump")) and not list(root.glob("*.manifest"))


def test_delete_with_the_real_files(root, db):
    w = make_worker(root, db)
    tid = queue(root)
    w.run_once()
    stem = w.store.get(tid)["backup_id"]
    t, _ = w.store.create(
        "delete", parameters={}, requested_by="x", idempotency_key="key-delete-0001", backup_id=stem
    )
    assert w.run_once()
    assert w.store.get(t["task_id"])["status"] == "completed"
    assert not list(root.glob(f"{stem}*"))


def _create_role_and_database(db: str) -> tuple[str, str, str]:
    """A login role with its own empty database, created next to the source. Skips when the test user may not."""
    role = f"dm_r_{uuid.uuid4().hex[:8]}"
    password = f"pw-{uuid.uuid4().hex[:12]}"
    target = f"{db}_other"
    try:
        psql("postgres", f"CREATE ROLE {role} LOGIN PASSWORD '{password}'")
    except subprocess.CalledProcessError:
        pytest.skip("the test user may not CREATE ROLE")
    psql("postgres", f"CREATE DATABASE {target} OWNER {role}")
    return role, password, target


def _drop_role_and_database(role: str, target: str) -> None:
    psql("postgres", f"DROP DATABASE IF EXISTS {target} WITH (FORCE)")
    psql("postgres", f"DROP ROLE IF EXISTS {role}")


def _restore(root, backup_id: str, *, user: str, password: str, database: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["sh", str(TOOL), "restore"],
        env={
            "PATH": os.environ["PATH"],
            "DST_HOST": HOST,
            "DST_PORT": PORT,
            "DST_USER": user,
            "DST_PASS": password,
            "DST_DB": database,
            "BACKUP_DIR": str(root),
            "RESTORE_FILE": str(root / f"{backup_id}.dump"),
            "FORCE": "1",
        },
        capture_output=True,
        text=True,
        check=False,
    )


def test_backup_restores_into_another_database_as_another_role(root, db):
    """The credentials and the database name of the backup's origin do not matter: a restore always runs as the
    configured target role, in the configured target database."""
    role, password, target = _create_role_and_database(db)
    try:
        w = make_worker(root, db)
        tid = queue(root)
        assert w.run_once()
        backup_id = w.store.get(tid)["backup_id"]

        out = _restore(root, backup_id, user=role, password=password, database=target)
        assert out.returncode == 0, out.stdout + out.stderr
        assert psql(target, "SELECT count(*) FROM uptime_monitor.entity", user=role, password=password) == "3"
        owner = psql(target, "SELECT tableowner FROM pg_tables WHERE tablename = 'entity'", user=role, password=password)
        assert owner == role  # the objects belong to the role that restored them, not to the one that dumped them
    finally:
        _drop_role_and_database(role, target)


def test_restore_over_a_schema_owned_by_another_role_says_so_and_changes_nothing(root, db):
    role, password, target = _create_role_and_database(db)
    try:
        w = make_worker(root, db)
        tid = queue(root)
        assert w.run_once()
        backup_id = w.store.get(tid)["backup_id"]
        # the target already has the schema, but it belongs to the test user, not to the restoring role
        try:
            psql(target, f"CREATE SCHEMA uptime_monitor; GRANT ALL ON SCHEMA uptime_monitor TO {role}")
        except subprocess.CalledProcessError:
            pytest.skip("the test user may not create a schema in another role's database")

        out = _restore(root, backup_id, user=role, password=password, database=target)
        text = out.stdout + out.stderr
        assert out.returncode == 1, text  # 1 = the target was not modified
        assert "must be owner of schema uptime_monitor" in text
        assert f"REASSIGN OWNED BY {USER} TO {role}" in text
        assert psql(target, "SELECT count(*) FROM pg_namespace WHERE nspname = 'uptime_monitor'") == "1"
    finally:
        _drop_role_and_database(role, target)
