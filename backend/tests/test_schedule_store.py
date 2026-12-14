"""Maintenance / DND rules have ONE stored copy: write path, optimistic concurrency, Seed import (real PostgreSQL)."""

from __future__ import annotations

import asyncio
import os

import pytest
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from test_schedule_migration import (
    HOST,
    PASSWORD,
    USER,
    alembic,
    db,
    psql,
    setting,
)

pytestmark = pytest.mark.skipif(not (HOST and USER), reason="needs TEST_PG_HOST/TEST_PG_USER")

RULES = [
    {"type": "time_window", "schedule": "09:00-17:00 MON"},
    {"type": "cron_window", "expression": "0 2 * * *", "duration_minutes": 30},
]


@pytest.fixture()
def sessions(db):
    assert alembic(db, "upgrade", "head").returncode == 0
    # Not build_database_url(): the environment provider is a process-wide singleton that keeps the first database.
    url = URL.create("postgresql+asyncpg", username=USER, password=PASSWORD, host=HOST,
                     port=int(os.environ.get("TEST_PG_PORT", "5432")), database=db)
    engine = create_async_engine(url)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    yield db, maker
    asyncio.run(engine.dispose())


def run(coro):
    return asyncio.run(coro)


def generation(db: str) -> int:
    return int(psql(db, "SELECT generation FROM uptime_monitor.config_meta WHERE id = 1"))


def test_saving_rules_writes_only_rules_and_bumps_the_generation(sessions):
    db, maker = sessions
    from app.services.settings_admin import patch_settings_namespace

    async def go():
        async with maker() as s:
            await patch_settings_namespace(s, "time_windows", {"maintenance": {"enabled": True, "rules": RULES}})

    g0 = generation(db)
    run(go())
    stored = setting(db, "time_windows.maintenance.rules")
    assert [r["type"] for r in stored] == ["time_window", "cron_window"]
    assert all(r["id"] for r in stored)
    assert setting(db, "time_windows.maintenance.schedules") is None
    assert generation(db) == g0 + 1
    assert psql(db, "SELECT to_regclass('uptime_monitor.time_windows') IS NOT NULL") == "f"


def test_a_stale_expected_generation_is_refused_and_changes_nothing(sessions):
    db, maker = sessions
    from app.services.settings_admin import StaleGenerationError, patch_settings_namespace

    async def go():
        async with maker() as s:
            await patch_settings_namespace(s, "time_windows", {"dnd": {"enabled": True, "rules": RULES[:1]}})
        async with maker() as s:
            await patch_settings_namespace(
                s, "time_windows", {"dnd": {"enabled": True, "rules": RULES}}, expected_generation=0
            )

    before = setting(db, "time_windows.dnd.rules")
    with pytest.raises(StaleGenerationError) as exc:
        run(go())
    assert exc.value.expected == 0 and exc.value.current == generation(db)
    assert [r["schedule"] for r in setting(db, "time_windows.dnd.rules") if r["type"] == "time_window"] == ["09:00-17:00 MON"]
    assert before != setting(db, "time_windows.dnd.rules")  # the first (valid) write did happen


def test_of_two_concurrent_saves_with_the_same_generation_exactly_one_wins(sessions):
    db, maker = sessions
    from app.services.settings_admin import StaleGenerationError, patch_settings_namespace

    g = generation(db)

    async def save(rule):
        async with maker() as s:
            try:
                await patch_settings_namespace(
                    s, "time_windows", {"maintenance": {"enabled": True, "rules": [rule]}}, expected_generation=g
                )
                return "ok"
            except StaleGenerationError:
                return "stale"

    async def go():
        return await asyncio.gather(
            save({"type": "time_window", "schedule": "01:00-02:00"}),
            save({"type": "time_window", "schedule": "03:00-04:00"}),
        )

    results = run(go())
    assert sorted(results) == ["ok", "stale"]
    assert generation(db) == g + 1  # one increment, none lost


def test_an_old_client_that_only_sends_schedules_keeps_the_cron_rules(sessions):
    db, maker = sessions
    from app.services.settings_admin import patch_settings_namespace

    async def go():
        async with maker() as s:
            await patch_settings_namespace(s, "time_windows", {"maintenance": {"enabled": True, "rules": RULES}})
        async with maker() as s:
            await patch_settings_namespace(s, "time_windows", {"maintenance": {"schedules": ["12:00-13:00"]}})

    run(go())
    stored = setting(db, "time_windows.maintenance.rules")
    assert [r["type"] for r in stored] == ["time_window", "cron_window"]
    assert stored[0]["schedule"] == "12:00-13:00"
    assert setting(db, "time_windows.maintenance.schedules") is None


def test_enabling_without_rules_is_refused(sessions):
    db, maker = sessions
    from app.core.schedule_rules import ScheduleRuleError
    from app.services.settings_admin import patch_settings_namespace

    async def go():
        async with maker() as s:
            with pytest.raises(ScheduleRuleError) as exc:
                await patch_settings_namespace(s, "time_windows", {"dnd": {"enabled": True, "rules": []}})
        # ...but an empty list is fine while it is off, and it stays empty (nothing falls back to the defaults)
        async with maker() as s:
            await patch_settings_namespace(s, "time_windows", {"dnd": {"enabled": False, "rules": []}})
        return exc.value.to_detail()["code"]

    assert run(go()) == "rules_required_when_enabled"
    assert setting(db, "time_windows.dnd.rules") == []


def test_export_has_no_time_window_rows_and_a_legacy_snapshot_imports_as_rules(sessions):
    db, maker = sessions
    from app.core.settings_provider import get_settings_provider
    from app.services.seed_snapshot import export_snapshot, import_snapshot

    async def go():
        async with maker() as s:
            exported = await export_snapshot(s)
        legacy = {
            "version": 1,
            "settings": {"time_windows": {"maintenance": {"enabled": True, "schedules": ["05:00-06:00 SAT"]}}},
            "time_windows": [
                {"kind": "do_not_disturb", "enabled": True, "start_time": "12:00", "end_time": "13:00",
                 "days_of_week": [0, 4]},
                {"kind": "do_not_disturb", "enabled": False, "start_time": "01:00", "end_time": "02:00"},
            ],
        }
        async with maker() as s:
            await import_snapshot(s, legacy, mode="replace")
        return exported

    exported = run(go())
    assert "time_windows" not in exported and "rules" in exported["settings"]["time_windows"]["maintenance"]
    assert [r["schedule"] for r in setting(db, "time_windows.maintenance.rules")] == ["05:00-06:00 SAT"]
    assert [r["schedule"] for r in setting(db, "time_windows.dnd.rules")] == ["12:00-13:00 MON, FRI"]
    assert setting(db, "time_windows.maintenance.schedules") is None
    assert psql(db, "SELECT to_regclass('uptime_monitor.time_windows') IS NOT NULL") == "f"
    get_settings_provider()  # imported without error


def test_an_invalid_snapshot_is_refused_without_writing(sessions):
    db, maker = sessions
    from app.services.seed_snapshot import import_snapshot

    bad = {"version": 1, "settings": {"time_windows": {"dnd": {"enabled": True, "rules": [
        {"type": "cron_window", "expression": "61 * * * *", "duration_minutes": 5}]}}}}

    async def go():
        async with maker() as s:
            await import_snapshot(s, bad, mode="replace")

    before = setting(db, "time_windows.dnd.rules")
    with pytest.raises(ValueError):
        run(go())
    assert setting(db, "time_windows.dnd.rules") == before


def test_a_seed_import_and_settings_saves_running_together_do_not_deadlock(sessions):
    """Both take the generation row lock FIRST. With the other order (import: settings rows first, generation row
    last) PostgreSQL aborts one of them with a deadlock (and two concurrent imports collide on the primary key)."""
    db, maker = sessions
    from app.services.seed_snapshot import export_snapshot, import_snapshot
    from app.services.settings_admin import patch_settings_namespace
    async def save(i):
        async with maker() as s:
            await patch_settings_namespace(
                s,
                "time_windows",
                {"maintenance": {"enabled": True, "rules": [{"type": "time_window", "schedule": f"0{i}:00-0{i}:30"}]}},
            )
    async def imp(snap):
        async with maker() as s:
            await import_snapshot(s, snap, mode="replace")
    async def go():
        async with maker() as s:
            snap = await export_snapshot(s)
        return await asyncio.gather(
            *[imp(snap) if i % 2 == 0 else save(i) for i in range(1, 9)], return_exceptions=True
        )
    results = run(go())
    failures = [r for r in results if isinstance(r, Exception)]
    assert failures == [], failures
