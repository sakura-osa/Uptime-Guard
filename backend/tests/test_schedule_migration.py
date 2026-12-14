"""The single-store migration (c4e9a27b51d8), run by Alembic against a real PostgreSQL.

Needs TEST_PG_HOST / TEST_PG_USER (/ TEST_PG_PASS, TEST_PG_PORT) and the psql client, like the other
PostgreSQL tests; skipped otherwise.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

import pytest

HOST = os.environ.get("TEST_PG_HOST", "")
PORT = os.environ.get("TEST_PG_PORT", "5432")
USER = os.environ.get("TEST_PG_USER", "")
PASSWORD = os.environ.get("TEST_PG_PASS", "")
BACKEND = Path(__file__).resolve().parents[1]
PREVIOUS = "a1c7f4e9b3d2"
HEAD_FILE = "c4e9a27b51d8_schedule_rules_single_store.py"

pytestmark = pytest.mark.skipif(
    not (HOST and USER) or not shutil.which("psql"),
    reason="needs TEST_PG_HOST/TEST_PG_USER and psql",
)


def _env(db: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG_")}
    env.update(
        DB_MODE="external", PG_HOST=HOST, PG_PORT=PORT, PG_DB=db, PG_USER=USER, PG_PASS=PASSWORD,
        PYTHONPATH=str(BACKEND),
    )
    return env


def psql(db: str, sql: str) -> str:
    r = subprocess.run(
        ["psql", "-h", HOST, "-p", PORT, "-U", USER, "-d", db, "-v", "ON_ERROR_STOP=1", "-At", "-c", sql],
        env={**os.environ, "PGPASSWORD": PASSWORD}, capture_output=True, text=True,
    )
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()


def alembic(db: str, *args: str, cwd: Path = BACKEND) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "alembic", *args], cwd=cwd, env=_env(db), capture_output=True, text=True
    )


@pytest.fixture()
def db():
    name = f"sched_mig_{uuid.uuid4().hex[:10]}"
    admin = ["psql", "-h", HOST, "-p", PORT, "-U", USER, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c"]
    envp = {**os.environ, "PGPASSWORD": PASSWORD}
    subprocess.run([*admin, f"CREATE DATABASE {name}"], env=envp, check=True, capture_output=True)
    try:
        yield name
    finally:
        subprocess.run([*admin, f"DROP DATABASE IF EXISTS {name} WITH (FORCE)"], env=envp, capture_output=True)


def setting(db: str, key: str):
    out = psql(db, f"SELECT value::text FROM uptime_monitor.system_settings WHERE key = '{key}'")
    return json.loads(out) if out else None


def put(db: str, key: str, value) -> None:
    psql(
        db,
        f"INSERT INTO uptime_monitor.system_settings (key, value, category) VALUES ('{key}', "
        f"'{json.dumps(value)}'::jsonb, 'time_windows') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    )


def table_exists(db: str) -> bool:
    return psql(db, "SELECT to_regclass('uptime_monitor.time_windows') IS NOT NULL") == "t"


def at_previous(db: str) -> None:
    r = alembic(db, "upgrade", PREVIOUS)
    assert r.returncode == 0, r.stderr


def test_schedules_are_converted_and_the_table_is_dropped(db):
    at_previous(db)
    lines = ["23:50-05:20", "09:00-12:00 MON 13:00-17:00 TUE"]
    put(db, "time_windows.maintenance.schedules", lines)
    gen_before = int(psql(db, "SELECT generation FROM uptime_monitor.config_meta WHERE id = 1"))
    r = alembic(db, "upgrade", "head")
    assert r.returncode == 0, r.stderr

    rules = setting(db, "time_windows.maintenance.rules")
    assert [x["schedule"] for x in rules] == ["23:50-05:20", "09:00-12:00 MON", "13:00-17:00 TUE"]
    assert all(x["type"] == "time_window" for x in rules)
    assert setting(db, "time_windows.maintenance.schedules") is None
    assert setting(db, "time_windows.dnd.schedules") is None
    assert not table_exists(db)
    assert int(psql(db, "SELECT generation FROM uptime_monitor.config_meta WHERE id = 1")) == gen_before + 1

    # The migration's own parser agrees with the application's normalization (ids included).
    from app.core.schedule_rules import normalize_schedule_block

    expected = normalize_schedule_block({"enabled": True, "schedules": lines}, strict=True).rules
    assert [(x["id"], x["schedule"]) for x in rules] == [(e.id, e.schedule) for e in expected]


def test_table_rows_are_used_when_there_is_no_schedules_key(db):
    at_previous(db)
    psql(db, "DELETE FROM uptime_monitor.system_settings WHERE key LIKE 'time_windows.%.schedules'")
    psql(db, "DELETE FROM uptime_monitor.time_windows")
    psql(
        db,
        "INSERT INTO uptime_monitor.time_windows (kind, enabled, start_time, end_time, days_of_week) VALUES "
        "('maintenance', true, '22:00', '23:00', '[0, 2]'), ('maintenance', false, '01:00', '02:00', NULL), "
        "('dnd', true, '12:00', '13:00', NULL)",
    )
    assert alembic(db, "upgrade", "head").returncode == 0
    assert [x["schedule"] for x in setting(db, "time_windows.maintenance.rules")] == ["22:00-23:00 MON, WED"]
    assert [x["schedule"] for x in setting(db, "time_windows.dnd.rules")] == ["12:00-13:00"]


def test_development_rules_get_the_new_type_names(db):
    at_previous(db)
    put(db, "time_windows.maintenance.rules", [
        {"id": "w-1", "type": "window", "schedule": "10:00-11:00"},
        {"id": "c-1", "type": "cron", "expression": "0 2 * * *", "duration_minutes": 30},
    ])
    put(db, "time_windows.maintenance.schedules", ["10:00-11:00"])
    assert alembic(db, "upgrade", "head").returncode == 0
    rules = setting(db, "time_windows.maintenance.rules")
    assert [x["type"] for x in rules] == ["time_window", "cron_window"]
    assert rules[1]["expression"] == "0 2 * * *"
    assert setting(db, "time_windows.maintenance.schedules") is None


def test_downgrade_restores_windows_and_reports_dropped_cron(db):
    at_previous(db)
    assert alembic(db, "upgrade", "head").returncode == 0
    put(db, "time_windows.maintenance.rules", [
        {"id": "w-a", "type": "time_window", "schedule": "10:00-11:00 MON, FRI"},
        {"id": "c-b", "type": "cron_window", "expression": "0 3 * * 0", "duration_minutes": 90},
    ])
    # Downgrade through later revisions to this migration's parent; -1 only
    # reverses the newest revision and never reaches the schedule migration.
    r = alembic(db, "downgrade", PREVIOUS)
    assert r.returncode == 0, r.stderr
    output = r.stdout + r.stderr  # Alembic logging may be configured for either stream.
    assert "cannot be expressed" in output and "0 3 * * 0" in output
    assert setting(db, "time_windows.maintenance.rules") is None
    assert setting(db, "time_windows.maintenance.schedules") == ["10:00-11:00 MON, FRI"]
    assert table_exists(db)
    rows = psql(db, "SELECT kind, start_time, end_time, days_of_week::text FROM uptime_monitor.time_windows "
                    "WHERE kind = 'maintenance'")
    assert rows == "maintenance|10:00:00|11:00:00|[0, 4]"
    # up again: the windows come back as rules, the table goes away again
    assert alembic(db, "upgrade", "head").returncode == 0
    assert [x["schedule"] for x in setting(db, "time_windows.maintenance.rules")] == ["10:00-11:00 MON, FRI"]
    assert not table_exists(db)


def test_a_fresh_database_ends_with_the_code_defaults_and_one_copy(db):
    assert alembic(db, "upgrade", "head").returncode == 0
    from app.core.settings_defaults import default_settings

    for kind in ("maintenance", "dnd"):
        assert setting(db, f"time_windows.{kind}.rules") == default_settings()["time_windows"][kind]["rules"]
        assert setting(db, f"time_windows.{kind}.schedules") is None
    assert not table_exists(db)


def test_an_older_image_refuses_to_start_on_a_migrated_database(db, tmp_path):
    assert alembic(db, "upgrade", "head").returncode == 0
    old = tmp_path / "old"
    shutil.copytree(BACKEND / "alembic", old / "alembic")
    shutil.copy(BACKEND / "alembic.ini", old / "alembic.ini")
    (old / "alembic" / "versions" / HEAD_FILE).unlink()
    r = alembic(db, "upgrade", "head", cwd=old)
    assert r.returncode != 0
    assert "c4e9a27b51d8" in r.stderr
    assert "KeyError" in r.stderr or "Can't locate revision" in r.stderr
