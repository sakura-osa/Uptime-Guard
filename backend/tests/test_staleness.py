import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from sqlalchemy.dialects import postgresql

from app.services.staleness import sweep_stale_entities


def test_staleness_sweep_locks_entity_before_open_segment_lookup():
    entity = SimpleNamespace(id=39, interval=60.0)
    session = MagicMock()
    session.execute = AsyncMock(
        side_effect=[
            SimpleNamespace(),  # SELECT Entity ... FOR UPDATE
            SimpleNamespace(scalar_one_or_none=lambda: None),
        ]
    )
    session.commit = AsyncMock()

    asyncio.run(sweep_stale_entities(session, [entity]))

    assert session.execute.await_count == 2
    lock_stmt = session.execute.await_args_list[0].args[0]
    compiled = str(lock_stmt.compile(dialect=postgresql.dialect()))
    assert "uptime_monitor.entity" in compiled
    assert "FOR UPDATE" in compiled
    assert session.commit.await_count == 1


def test_staleness_sweep_locks_entities_in_stable_order():
    entities = [
        SimpleNamespace(id=39, interval=60.0),
        SimpleNamespace(id=16, interval=60.0),
    ]
    session = MagicMock()
    session.execute = AsyncMock(
        side_effect=[
            SimpleNamespace(),
            SimpleNamespace(scalar_one_or_none=lambda: None),
            SimpleNamespace(),
            SimpleNamespace(scalar_one_or_none=lambda: None),
        ]
    )
    session.commit = AsyncMock()

    asyncio.run(sweep_stale_entities(session, entities))

    first_lock = session.execute.await_args_list[0].args[0]
    second_lock = session.execute.await_args_list[2].args[0]
    first_sql = str(first_lock.compile(dialect=postgresql.dialect()))
    second_sql = str(second_lock.compile(dialect=postgresql.dialect()))
    assert "FOR UPDATE" in first_sql
    assert "FOR UPDATE" in second_sql
    # The bound values are 16 then 39, regardless of input order.
    first_params = first_lock.compile(dialect=postgresql.dialect()).params
    second_params = second_lock.compile(dialect=postgresql.dialect()).params
    assert 16 in first_params.values()
    assert 39 in second_params.values()
