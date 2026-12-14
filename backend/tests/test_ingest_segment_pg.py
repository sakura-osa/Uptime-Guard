"""Segment ingest against a real PostgreSQL with the production constraints.

The exclusion constraint ix_segment_no_overlap and the one-open-segment index are what failed in production, so the
SQL-level behaviour is tested where they exist. Needs TEST_PG_HOST / TEST_PG_USER; skipped otherwise.

Without the btree_gist extension (not in every test server) the exclusion constraint is created on the time range
alone, which is equivalent here because every test uses a single entity.
"""

from __future__ import annotations

import asyncio
import os
import random
import uuid
from datetime import UTC, datetime, timedelta, timezone
from itertools import pairwise
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from sqlalchemy import ForeignKeyConstraint, MetaData, select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

import app.services.ingest_service as svc
from app.db.models.entity import Entity
from app.db.models.stats import EntityStatusSegment, StatDaily, StatHourly, StatMinutely
from app.enums.status_type import Status
from app.services import staleness
from app.services.aggregation import bucket_floor, merge_group

HOST = os.environ.get("TEST_PG_HOST", "")
PORT = os.environ.get("TEST_PG_PORT", "5432")
USER = os.environ.get("TEST_PG_USER", "")
PASSWORD = os.environ.get("TEST_PG_PASS", "")
needs_pg = pytest.mark.skipif(not (HOST and USER), reason="needs TEST_PG_HOST/TEST_PG_USER")

CST = timezone(timedelta(hours=8))
ENTITY_ID = 39
STAT_MODELS = (StatMinutely, StatHourly, StatDaily)


def _t(h, m, s=0, us=0):
    return datetime(2026, 11, 27, h, m, s, us, tzinfo=CST)


def _url(db: str) -> str:
    return f"postgresql+asyncpg://{USER}:{PASSWORD}@{HOST}:{PORT}/{db}"


def _filler(col):
    t = col.type
    if isinstance(t, sa.Enum):
        return t.enums[0]
    if isinstance(t, sa.Integer | sa.SmallInteger | sa.BigInteger):
        return 1
    if isinstance(t, sa.Float | sa.Numeric):
        return 1.0
    if isinstance(t, sa.Boolean):
        return True
    if isinstance(t, sa.DateTime):
        return datetime.now(UTC)
    if isinstance(t, sa.JSON):
        return {}
    if isinstance(t, sa.String | sa.Text):
        return "x"
    return None


async def _with_db(fn):
    """Run fn(engine) against a throwaway database holding the segment and stat tables."""
    name = f"seg_{uuid.uuid4().hex[:10]}"
    admin = create_async_engine(_url("postgres"), isolation_level="AUTOCOMMIT")
    async with admin.connect() as c:
        await c.execute(text(f"CREATE DATABASE {name}"))
    engine = create_async_engine(_url(name))
    try:
        meta = MetaData()
        tables = {}
        for model in (Entity, EntityStatusSegment, *STAT_MODELS):
            table = model.__table__.to_metadata(meta)
            for fkc in [c for c in table.constraints if isinstance(c, ForeignKeyConstraint)]:
                table.constraints.discard(fkc)
                for fk in fkc.elements:
                    fk.parent.foreign_keys.discard(fk)
                    table.foreign_keys.discard(fk)
            tables[model] = table
        async with engine.begin() as conn:
            await conn.execute(text("CREATE SCHEMA IF NOT EXISTS uptime_monitor"))
            await conn.run_sync(meta.create_all)
            await conn.execute(text(
                "ALTER TABLE uptime_monitor.entity_status_segment ADD CONSTRAINT ix_segment_no_overlap "
                "EXCLUDE USING gist (tstzrange(start_time, end_time) WITH &&)"
            ))
            await conn.execute(text(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_segment_one_open_per_entity ON uptime_monitor.entity_status_segment "
                "(entity_id) WHERE is_open = TRUE"
            ))
            entity = tables[Entity]
            row = {
                c.name: _filler(c)
                for c in entity.columns
                if not c.nullable and c.server_default is None and c.autoincrement is not True
            }
            row.update(id=ENTITY_ID, interval=120.0)
            await conn.execute(entity.insert(), [{k: v for k, v in row.items() if v is not None}])
        return await fn(engine)
    finally:
        await engine.dispose()
        async with admin.connect() as c:
            await c.execute(text(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)"))
        await admin.dispose()


async def _ingest(engine, status, t, message="m", response_ms=100, interval=120.0):
    async with AsyncSession(engine) as session:
        await svc.on_check_completed(session, ENTITY_ID, interval, status, t, message, response_ms)


async def _segments(engine):
    async with engine.connect() as c:
        rows = await c.execute(text(
            "SELECT status, start_time, end_time, sample_count, is_open "
            "FROM uptime_monitor.entity_status_segment ORDER BY start_time, id"
        ))
        return [tuple(r) for r in rows]


async def _buckets(engine):
    out = {}
    cols = "bucket_start,status,event_time,message,count,abnormal_count,cd_count,normal_count,maintenance_count,paused_count,latency_avg_ms,latency_max_ms,latency_min_ms,latency_last_ms"
    async with engine.connect() as c:
        for tbl in ("stat_minutely", "stat_hourly", "stat_daily"):
            rows = await c.execute(text(f"SELECT {cols} FROM uptime_monitor.{tbl} ORDER BY bucket_start"))
            out[tbl] = [tuple(r) for r in rows]
    return out


# ---- the incident ----------------------------------------------------------------------------------------------


@needs_pg
def test_incident_sequence_is_accepted_and_the_stale_sample_still_counts_in_the_buckets():
    """Entity 39: two abnormal checks, then a NORMAL stamped before the second abnormal arrives, then a later NORMAL."""

    async def run(engine):
        await _ingest(engine, Status.ABNORMAL.value, _t(13, 48, 37, 671908))
        await _ingest(engine, Status.ABNORMAL.value, _t(13, 50, 50, 461215))
        await _ingest(engine, Status.NORMAL.value, _t(13, 50, 38, 246530))  # older than the open segment's end
        await _ingest(engine, Status.NORMAL.value, _t(21, 41, 37, 21740))
        return await _segments(engine), await _buckets(engine)

    segments, buckets = asyncio.run(_with_db(run))

    assert [(s[0], s[4]) for s in segments] == [(Status.ABNORMAL.value, False), (Status.NORMAL.value, True)]
    assert segments[0][1] == _t(13, 48, 37, 671908)
    assert segments[0][2] == segments[1][1], "the timeline is contiguous: the new segment starts where the old one ends"
    assert segments[0][3] == 2, "the late NORMAL sample did not enter the abnormal segment"
    # ... but it is not lost: the stat buckets saw all four checks
    assert sum(b[4] for b in buckets["stat_hourly"]) == 4


@needs_pg
@pytest.mark.parametrize("seed", range(8))
def test_random_out_of_order_arrivals_never_violate_the_constraints(seed):
    rng = random.Random(seed)
    base = datetime(2026, 11, 27, 10, 0, tzinfo=UTC)
    t, status, checks = 0.0, Status.NORMAL.value, []
    for _ in range(30):
        t += rng.uniform(100, 140)
        if rng.random() < 0.25:
            status = rng.choice([0, 1, 4])
        checks.append((status, base + timedelta(seconds=t)))
    for i in range(len(checks) - 1):  # concurrent probes finish out of order
        if rng.random() < 0.25:
            checks[i], checks[i + 1] = checks[i + 1], checks[i]

    async def run(engine):
        for status, when in checks:
            await _ingest(engine, status, when)  # any ExclusionViolationError fails the test here
        return await _segments(engine)

    segments = asyncio.run(_with_db(run))

    assert sum(1 for s in segments if s[4]) <= 1
    assert all(s[1] <= s[2] for s in segments)
    assert all(a[2] <= b[1] for a, b in pairwise(segments)), "no segment starts before the previous ends"


# ---- the staleness placeholder -----------------------------------------------------------------------------------


@needs_pg
def test_a_real_sample_stamped_before_a_staleness_sweep_replaces_the_placeholder():
    async def run(engine):
        now = datetime.now(UTC)
        await _ingest(engine, Status.NORMAL.value, now - timedelta(hours=1))
        async with AsyncSession(engine) as session:
            await staleness.sweep_stale_entities(session, [SimpleNamespace(id=ENTITY_ID, interval=120.0)])
        swept = await _segments(engine)
        await _ingest(engine, Status.NORMAL.value, now - timedelta(seconds=20))  # finished after the sweep, stamped before it
        return swept, await _segments(engine), now

    swept, after, now = asyncio.run(_with_db(run))

    assert [s[0] for s in swept] == [Status.NORMAL.value, Status.UNKNOWN.value] and swept[1][4] is True
    assert [(s[0], s[4]) for s in after] == [
        (Status.NORMAL.value, False),
        (Status.UNKNOWN.value, False),
        (Status.NORMAL.value, True),
    ]
    assert after[1][2] == after[2][1], "the placeholder was cut back exactly to the real sample"
    assert abs((after[2][1] - (now - timedelta(seconds=20))).total_seconds()) < 0.01


# ---- the bucket optimisation must write what the per-granularity implementation wrote ---------------------------


def _reference_bucket_to_block(row):
    return {
        "status": row.status, "time": row.bucket_start, "event_time": row.event_time, "message": row.message,
        "latency_avg_ms": row.latency_avg_ms, "latency_max_ms": row.latency_max_ms,
        "latency_min_ms": row.latency_min_ms, "latency_last_ms": row.latency_last_ms, "count": row.count,
        "abnormal_count": row.abnormal_count, "cd_count": row.cd_count, "normal_count": row.normal_count,
        "maintenance_count": row.maintenance_count, "paused_count": row.paused_count,
    }


async def _reference_upsert_buckets(session, entity_id, granularities, point):
    """The implementation before the optimisation: one SELECT and one upsert per granularity, through the ORM."""
    for granularity in granularities:
        table = svc._STAT_TABLES[granularity]
        start = datetime.fromtimestamp(bucket_floor(point["time"].timestamp(), granularity), tz=UTC)
        existing = (
            await session.execute(select(table).where(table.entity_id == entity_id, table.bucket_start == start))
        ).scalar_one_or_none()
        merged = merge_group([_reference_bucket_to_block(existing), point] if existing else [point])
        values = {
            "entity_id": entity_id, "bucket_start": start, "status": merged["status"],
            "event_time": merged.get("event_time"), "message": merged.get("message"), "count": merged["count"],
            "abnormal_count": merged["abnormal_count"], "cd_count": merged["cd_count"],
            "normal_count": merged["normal_count"], "maintenance_count": merged["maintenance_count"],
            "paused_count": merged["paused_count"], "latency_avg_ms": merged.get("latency_avg_ms"),
            "latency_max_ms": merged.get("latency_max_ms"), "latency_min_ms": merged.get("latency_min_ms"),
            "latency_last_ms": merged.get("latency_last_ms"),
        }
        upsert = pg_insert(table).values(**values).on_conflict_do_update(
            index_elements=[table.entity_id, table.bucket_start],
            set_={k: v for k, v in values.items() if k not in ("entity_id", "bucket_start")},
        )
        await session.execute(upsert)


@needs_pg
@pytest.mark.parametrize("seed", range(6))
def test_bucket_rows_match_the_per_granularity_implementation(seed, monkeypatch):
    rng = random.Random(100 + seed)
    # Pin the live minutely threshold (a setting) so the result does not depend on it: short intervals write
    # minute buckets, long ones do not, and both paths are compared.
    if hasattr(svc, "_minutely_interval_threshold_seconds"):
        monkeypatch.setattr(svc, "_minutely_interval_threshold_seconds", lambda: 300.0)
    interval = rng.choice([30.0, 120.0, 900.0, 7200.0])
    base = datetime(2026, 11, 27, 10, 0, tzinfo=UTC)
    t, status, checks = 0.0, Status.NORMAL.value, []
    for _ in range(40):
        t += rng.uniform(1, rng.choice([20, 150, 600]))
        if rng.random() < 0.3:
            status = rng.choice([0, 1, 2, 4, 5])
        checks.append((status, base + timedelta(seconds=t), rng.choice([None, "boom", "timeout"]), rng.choice([None, 12, 450])))
    for i in range(len(checks) - 1):
        if rng.random() < 0.25:
            checks[i], checks[i + 1] = checks[i + 1], checks[i]

    async def play(engine):
        for status, when, message, ms in checks:
            await _ingest(engine, status, when, message, ms, interval)
        return await _segments(engine), await _buckets(engine)

    optimised = asyncio.run(_with_db(play))
    monkeypatch.setattr(svc, "_upsert_buckets", _reference_upsert_buckets)
    reference = asyncio.run(_with_db(play))

    assert optimised[0] == reference[0], "segments"
    assert optimised[1] == reference[1], "stat buckets"
    assert optimised[1]["stat_hourly"], "something was compared"
    assert bool(optimised[1]["stat_minutely"]) == (interval < 300.0), "minute buckets only below the threshold"
