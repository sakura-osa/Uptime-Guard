"""get_latency_series_batch fetches plain column tuples instead of ORM entities.

The output must be exactly what the old ORM implementation returned. The equivalence tests run on a real
PostgreSQL (TEST_PG_HOST / TEST_PG_USER) and are skipped otherwise; the guard tests need no database.
"""

from __future__ import annotations

import asyncio
import inspect
import os
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import ForeignKeyConstraint, MetaData, select, text
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

import app.services.latency_query_service as lqs
from app.db.models.stats import StatHourly, StatMinutely

HOST = os.environ.get("TEST_PG_HOST", "")
PORT = os.environ.get("TEST_PG_PORT", "5432")
USER = os.environ.get("TEST_PG_USER", "")
PASSWORD = os.environ.get("TEST_PG_PASS", "")
needs_pg = pytest.mark.skipif(not (HOST and USER), reason="needs TEST_PG_HOST/TEST_PG_USER")

END = datetime(2026, 11, 24, 12, 0, tzinfo=UTC)
START = END - timedelta(hours=6)


# ---- the reference: the implementation before this change ------------------------------------------------


async def legacy_get_latency_series_batch(session, entity_ids, start_time, end_time):
    table = StatMinutely
    stmt = (
        select(table)
        .where(
            table.entity_id.in_(entity_ids),
            table.bucket_start >= start_time,
            table.bucket_start <= end_time,
        )
        .order_by(table.entity_id.asc(), table.bucket_start.asc())
    )
    result = {eid: [] for eid in entity_ids}

    def add(row):
        result[row.entity_id].append(
            {
                "bucket_start": row.bucket_start,
                "status": row.status,
                "latency_avg_ms": row.latency_avg_ms,
                "latency_max_ms": row.latency_max_ms,
                "latency_min_ms": row.latency_min_ms,
                "latency_last_ms": row.latency_last_ms,
                "count": row.count,
            }
        )

    for row in (await session.execute(stmt)).scalars().all():
        add(row)
    empty = [eid for eid, rows in result.items() if not rows]
    if empty:  # low-frequency entities: hourly fallback
        h = (
            select(StatHourly)
            .where(StatHourly.entity_id.in_(empty), StatHourly.bucket_start >= start_time, StatHourly.bucket_start <= end_time)
            .order_by(StatHourly.entity_id.asc(), StatHourly.bucket_start.asc())
        )
        for row in (await session.execute(h)).scalars().all():
            add(row)
    return result


# ---- no database -------------------------------------------------------------------------------------------


def test_the_batch_query_selects_columns_not_whole_entities():
    src = inspect.getsource(lqs.get_latency_series_batch)
    assert "select(table)" not in src and "select(StatHourly)" not in src
    assert ".scalars()" not in src, "no ORM entities, including in the hourly fallback"
    assert src.count("_latency_columns(") == 2 and src.count("_collect_latency_rows(") == 2


def test_count_is_read_by_position_not_as_a_row_attribute():
    # Row.count is tuple.count(), a bound method; reading it as an attribute would return a function.
    assert "row.count" not in inspect.getsource(lqs._collect_latency_rows).replace("`row.count`", "")
    assert "entity_id, bucket_start, status, avg_ms, max_ms, min_ms, last_ms, count in rows" in inspect.getsource(
        lqs._collect_latency_rows
    )


# ---- real PostgreSQL ---------------------------------------------------------------------------------------


def _url(db: str) -> str:
    return f"postgresql+asyncpg://{USER}:{PASSWORD}@{HOST}:{PORT}/{db}"


async def _with_db(fn):
    name = f"lat_{uuid.uuid4().hex[:10]}"
    admin = create_async_engine(_url("postgres"), isolation_level="AUTOCOMMIT")
    async with admin.connect() as c:
        await c.execute(text(f"CREATE DATABASE {name}"))
    engine = create_async_engine(_url(name))
    try:
        meta = MetaData()
        for model in (StatMinutely, StatHourly):
            table = model.__table__.to_metadata(meta)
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


def _row(entity_id, minutes_ago, **kw):
    base = {
        "entity_id": entity_id,
        "bucket_start": END - timedelta(minutes=minutes_ago),
        "status": 1,
        "latency_avg_ms": 120.5,
        "latency_max_ms": 200.0,
        "latency_min_ms": 80.0,
        "latency_last_ms": 121.0,
        "count": 3,
        "message": None,
    }
    base.update(kw)
    return StatMinutely(**base)


def _seed():
    rows = []
    for e in (1, 2, 3):
        for m in range(0, 360, 2):
            rows.append(_row(e, m, latency_avg_ms=100.0 + (m % 7), count=1 + m % 4, status=0 if m % 90 == 0 else 1))
    # NULL latencies (failed checks), a long error message the series never returns, and boundary rows
    rows.append(_row(1, 1, status=0, latency_avg_ms=None, latency_max_ms=None, latency_min_ms=None,
                     latency_last_ms=None, count=7, message="x" * 5000))
    rows.append(_row(2, 360, status=2))  # exactly at the window start: included
    rows.append(_row(2, 361, status=2))  # just before it: excluded
    rows.append(_row(3, -1, status=1))  # after the window end: excluded
    return rows


@needs_pg
def test_output_is_identical_to_the_orm_implementation():
    async def run(session):
        session.add_all(_seed())
        await session.commit()
        session.add(StatHourly(entity_id=4, bucket_start=END - timedelta(hours=2), status=1, latency_avg_ms=250.0,
                               latency_max_ms=300.0, latency_min_ms=200.0, latency_last_ms=260.0, count=5))
        await session.commit()
        ids = [1, 2, 3, 4, 5]  # 4 only has hourly data (low frequency), 5 has nothing at all
        new = await lqs.get_latency_series_batch(session, ids, START, END)
        old = await legacy_get_latency_series_batch(session, ids, START, END)
        return new, old

    new, old = asyncio.run(_with_db(run))

    assert new == old
    assert [r["latency_avg_ms"] for r in new[4]] == [250.0], "hourly fallback for low-frequency entities"
    assert new[5] == []
    assert list(new) == [1, 2, 3, 4, 5], "every requested entity has a key, in request order"
    assert all(isinstance(r["count"], int) for rows in new.values() for r in rows)


@needs_pg
def test_window_edges_and_nulls_survive():
    async def run(session):
        session.add_all(_seed())
        await session.commit()
        return await lqs.get_latency_series_batch(session, [1, 2, 3], START, END)

    out = asyncio.run(_with_db(run))

    assert [r["status"] for r in out[2] if r["bucket_start"] == START] == [2]
    assert all(r["bucket_start"] >= START for r in out[2]), "the row before the window is excluded"
    assert all(r["bucket_start"] <= END for r in out[3]), "the row after the window is excluded"
    nulls = [r for r in out[1] if r["latency_avg_ms"] is None]
    assert len(nulls) == 1 and nulls[0]["count"] == 7 and nulls[0]["latency_max_ms"] is None
    assert [r["bucket_start"] for r in out[1]] == sorted(r["bucket_start"] for r in out[1]), "ordered by time"


@needs_pg
def test_the_dashboard_entry_point_returns_the_same_blocks(monkeypatch):
    monkeypatch.setattr(lqs, "get_runtime_settings", dict)  # default block count
    # The entry point windows on the current time; pin it to the seeded data.
    monkeypatch.setattr(lqs, "_resolve_dashboard_window", lambda *_a, **_k: (START, END, 72))

    async def run(session):
        session.add_all(_seed())
        await session.commit()
        return await lqs.get_latency_series_batch_by_timespan(session, [1, 2, 3])

    out = asyncio.run(_with_db(run))
    assert set(out) == {1, 2, 3}
    assert all(0 < len(rows) <= 72 for rows in out.values())
