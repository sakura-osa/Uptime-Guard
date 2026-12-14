"""notification_event read side: shared filters, reason classes and the window summary.

The SQL-shape and routing checks need no database. The summary/list consistency tests run
against a real PostgreSQL (TEST_PG_HOST / TEST_PG_USER, psql not required) and are skipped otherwise.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import ForeignKeyConstraint, MetaData, func, select, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.api.v1 import notification_events as api
from app.db.models.notification_event import NotificationEvent
from app.services import notification_event_query as q

HOST = os.environ.get("TEST_PG_HOST", "")
PORT = os.environ.get("TEST_PG_PORT", "5432")
USER = os.environ.get("TEST_PG_USER", "")
PASSWORD = os.environ.get("TEST_PG_PASS", "")
needs_pg = pytest.mark.skipif(not (HOST and USER), reason="needs TEST_PG_HOST/TEST_PG_USER")

NOW = datetime(2026, 11, 24, 12, 0, tzinfo=UTC)


def _sql(conditions) -> str:
    stmt = select(NotificationEvent.id).where(*conditions)
    return str(stmt.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))


# ---- no database ------------------------------------------------------------


def test_summary_route_is_declared_before_the_event_id_route():
    paths = [r.path for r in api.router.routes]
    assert paths.index("/summary") < paths.index("/{event_id}")


def test_no_filters_means_no_conditions():
    assert q.build_filters() == []


def test_hours_filters_on_created_at_from_the_window_start():
    sql = _sql(q.build_filters(hours=6, now=NOW))
    assert "created_at >= '2026-11-24 06:00:00+00:00'" in sql


def test_blocked_class_includes_null_reasons_and_excludes_ladder_reasons():
    sql = _sql(q.build_filters(reason_class="blocked"))
    assert "status = 'suppressed'" in sql
    assert "suppress_reason IS NULL" in sql
    assert "suppress_reason NOT IN" in sql
    assert "'interval_wait'" in sql


def test_throttled_class_only_matches_ladder_reasons():
    sql = _sql(q.build_filters(reason_class="throttled"))
    assert "suppress_reason IN" in sql and "NOT IN" not in sql
    assert "IS NULL" not in sql


def test_unknown_reason_class_is_ignored():
    assert q.build_filters(reason_class="bogus") == []


def test_ladder_reasons_match_the_alert_state_machine():
    from app.checks import alert_state as a

    for reason in (a.BELOW_THRESHOLD, a.REOPEN_HOLD, a.INTERVAL_WAIT, a.MAX_ALERT):
        assert reason in q.THROTTLED_REASONS
    # Policy / config reasons must stay visible as blocked.
    for reason in (a.RATE_LIMITED, a.NO_INTERVALS, "gate:global_dnd", "entity_paused"):
        assert reason not in q.THROTTLED_REASONS


# ---- real PostgreSQL --------------------------------------------------------


def _url(db: str) -> str:
    return f"postgresql+asyncpg://{USER}:{PASSWORD}@{HOST}:{PORT}/{db}"


async def _with_db(fn):
    """Run fn(session) against a throwaway database holding only notification_event."""
    name = f"ne_q_{uuid.uuid4().hex[:10]}"
    admin = create_async_engine(_url("postgres"), isolation_level="AUTOCOMMIT")
    async with admin.connect() as c:
        await c.execute(text(f"CREATE DATABASE {name}"))
    engine = create_async_engine(_url(name))
    try:
        # Copy the table without its FKs: entity/group are irrelevant here.
        meta = MetaData()
        table = NotificationEvent.__table__.to_metadata(meta)
        for fkc in [c for c in table.constraints if isinstance(c, ForeignKeyConstraint)]:
            table.constraints.discard(fkc)
            for fk in fkc.elements:
                fk.parent.foreign_keys.discard(fk)
                table.foreign_keys.discard(fk)
        async with engine.begin() as conn:
            await conn.execute(text("CREATE SCHEMA IF NOT EXISTS uptime_monitor"))
            await conn.run_sync(meta.create_all)
        async with AsyncSession(engine) as session:
            return await fn(session)
    finally:
        await engine.dispose()
        async with admin.connect() as c:
            await c.execute(text(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
        await admin.dispose()


def _ev(status, *, event_type="failure", reason=None, age_h=1.0, **kw):
    created = NOW - timedelta(hours=age_h)
    return NotificationEvent(
        entity_id=None, event_type=event_type, status=status, suppress_reason=reason,
        created_at=created, **kw,
    )


ROWS = [
    _ev("sent", event_type="failure", age_h=1),
    _ev("sent", event_type="failure", age_h=2),
    _ev("sent", event_type="recovery", age_h=3),
    _ev("sent", event_type="change", age_h=5.9),
    _ev("sent", event_type="failure", age_h=7),  # outside a 6h window
    _ev("failed", age_h=2, error="channel error"),
    _ev("suppressed", reason="gate:global_dnd", age_h=1),
    _ev("suppressed", reason="rate_limited", age_h=2),
    _ev("suppressed", reason="entity_paused", age_h=2),
    _ev("suppressed", reason=None, age_h=3),  # legacy row: counts as blocked
    _ev("suppressed", reason="interval_wait", age_h=1),
    _ev("suppressed", reason="max_alert", age_h=4),
    _ev("suppressed", reason="gate:global_dnd", age_h=20),  # outside the window
]


@needs_pg
def test_summary_counts_by_status_class_and_event_type():
    async def run(session):
        session.add_all(ROWS)
        await session.commit()
        return await q.summarize_window(session, 6, now=NOW)

    out = asyncio.run(_with_db(run))

    assert (out["sent"], out["failed"], out["suppressed"]) == (4, 1, 6)
    assert (out["blocked"], out["throttled"]) == (4, 2)
    assert out["sent_by_event_type"] == {"failure": 2, "recovery": 1, "change": 1}
    assert out["hours"] == 6 and out["truncated"] is False
    assert out["window_start"].startswith("2026-11-24T06:00:00")


@needs_pg
def test_summary_equals_list_total_for_the_same_filters():
    async def run(session):
        session.add_all(ROWS)
        await session.commit()
        summary = await q.summarize_window(session, 6, now=NOW)
        totals = {}
        for key, kw in {
            "sent": {"status": "sent"},
            "failed": {"status": "failed"},
            "blocked": {"status": "suppressed", "reason_class": "blocked"},
            "throttled": {"status": "suppressed", "reason_class": "throttled"},
            "suppressed": {"status": "suppressed"},
        }.items():
            conditions = q.build_filters(hours=6, now=NOW, **kw)
            stmt = select(func.count()).select_from(NotificationEvent).where(*conditions)
            totals[key] = (await session.execute(stmt)).scalar()
        return summary, totals

    summary, totals = asyncio.run(_with_db(run))

    for key, total in totals.items():
        assert summary[key] == total, key


@needs_pg
def test_empty_table_gives_zero_counts():
    async def run(session):
        return await q.summarize_window(session, 24, now=NOW)

    out = asyncio.run(_with_db(run))

    assert (out["sent"], out["failed"], out["blocked"], out["throttled"]) == (0, 0, 0, 0)
    assert out["sent_by_event_type"] == {"failure": 0, "recovery": 0, "change": 0}


@needs_pg
def test_window_longer_than_retention_is_flagged_truncated():
    async def run(session):
        return await q.summarize_window(session, 24 * 40, now=NOW)

    assert asyncio.run(_with_db(run))["truncated"] is True
