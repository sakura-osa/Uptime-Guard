import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from sqlalchemy.dialects import postgresql

from app.services.ingest_service import _extend_or_rotate_segment


def test_first_segment_creation_locks_entity_before_open_segment_lookup():
    session = MagicMock()
    session.execute = AsyncMock(
        side_effect=[
            SimpleNamespace(),  # SELECT Entity ... FOR UPDATE
            SimpleNamespace(scalar_one_or_none=lambda: None),  # open segment
            SimpleNamespace(scalar_one_or_none=lambda: None),  # latest closed end
        ]
    )
    created = []
    session.add = created.append

    asyncio.run(
        _extend_or_rotate_segment(
            session,
            entity_id=39,
            point={
                "status": 1,
                "time": datetime(2026, 11, 16, 1, 0, tzinfo=timezone.utc),
                "message": "Normal",
                "latency_avg_ms": 100.0,
                "latency_max_ms": 100.0,
                "latency_min_ms": 100.0,
                "latency_last_ms": 100.0,
            },
        )
    )

    # Parent lock, open-segment lookup, then latest-closed timeline boundary.
    assert session.execute.await_count == 3
    lock_stmt = session.execute.await_args_list[0].args[0]
    compiled = str(lock_stmt.compile(dialect=postgresql.dialect()))
    assert "uptime_monitor.entity" in compiled
    assert "FOR UPDATE" in compiled

    lookup_stmt = session.execute.await_args_list[1].args[0]
    lookup_sql = str(lookup_stmt.compile(dialect=postgresql.dialect()))
    assert "entity_status_segment" in lookup_sql
    assert "is_open" in lookup_sql

    closed_stmt = session.execute.await_args_list[2].args[0]
    closed_sql = str(closed_stmt.compile(dialect=postgresql.dialect()))
    assert "entity_status_segment" in closed_sql
    assert "end_time" in closed_sql

    assert len(created) == 1
    assert created[0].entity_id == 39
    assert created[0].is_open is True


# ---- bucket writes: one read and one write round trip, however many granularities ---------------------------------


def _bucket_session():
    from unittest.mock import AsyncMock, MagicMock

    result = MagicMock()
    result.mappings.return_value.all.return_value = []
    session = MagicMock()
    session.execute = AsyncMock(return_value=result)
    return session


async def _write_buckets(granularities):
    from app.services import ingest_service as svc

    session = _bucket_session()
    point = {
        "status": 1,
        "time": datetime(2026, 11, 27, 13, 50, 38, tzinfo=timezone.utc),
        "event_time": None,
        "message": None,
        "latency_avg_ms": 10.0,
        "latency_max_ms": 10.0,
        "latency_min_ms": 10.0,
        "latency_last_ms": 10.0,
        "count": 1,
        "abnormal_count": 0,
        "cd_count": 0,
        "normal_count": 1,
        "maintenance_count": 0,
        "paused_count": 0,
    }
    await svc._upsert_buckets(session, 39, granularities, point)
    return session.execute.await_args_list


def test_bucket_write_is_two_statements_for_three_granularities():
    from app.services.aggregation import Granularity

    calls = asyncio.run(_write_buckets([Granularity.MINUTE, Granularity.HOUR, Granularity.DAY]))

    assert len(calls) == 2
    read_sql = str(calls[0].args[0].compile(dialect=postgresql.dialect()))
    assert read_sql.count("UNION ALL") == 2, "one SELECT per granularity, joined in a single query"
    write_sql = str(calls[1].args[0].compile(dialect=postgresql.dialect()))
    assert write_sql.count("INSERT INTO") == 3 and write_sql.count("ON CONFLICT") == 3


def test_bucket_write_with_one_granularity_has_no_union():
    from app.services.aggregation import Granularity

    calls = asyncio.run(_write_buckets([Granularity.DAY]))

    assert len(calls) == 2
    assert "UNION" not in str(calls[0].args[0].compile(dialect=postgresql.dialect()))
