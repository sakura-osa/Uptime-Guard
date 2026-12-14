"""Ingest must reject stale probe results after a pause while retaining PAUSED history."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from sqlalchemy.dialects import postgresql

import app.services.ingest as ingest_module
from app.db.models import History
from app.enums.status_type import Status


def _db_for(entity):
    db = MagicMock()
    db.execute = AsyncMock(
        return_value=SimpleNamespace(scalar_one_or_none=lambda: entity)
    )
    db.rollback = AsyncMock()
    db.commit = AsyncMock()
    return db


def test_ingest_discards_stale_non_paused_result_after_pause():
    async def scenario():
        entity = SimpleNamespace(id=9, check_enabled=False)
        db = _db_for(entity)

        result = await ingest_module.ingest_service(
            db,
            {"entity_id": 9, "status": Status.ABNORMAL.value, "message": "stale failure"},
        )

        assert result == {"success": True, "skipped": "entity_paused"}
        assert db.rollback.await_count == 1
        db.add.assert_not_called()
        db.commit.assert_not_awaited()

        stmt = db.execute.await_args.args[0]
        sql = str(stmt.compile(dialect=postgresql.dialect()))
        assert "FOR UPDATE OF entity" in sql

    asyncio.run(scenario())


def test_ingest_still_writes_paused_history_for_paused_entity(monkeypatch):
    async def scenario():
        entity = SimpleNamespace(
            id=9,
            check_enabled=False,
            last_change_key=None,
            last_change_time=None,
            last_change_method=None,
            max_age_minutes=None,
            url="https://example.invalid",
            interval=60,
        )
        db = _db_for(entity)
        completed = AsyncMock()
        monkeypatch.setattr(ingest_module, "on_check_completed", completed)

        result = await ingest_module.ingest_service(
            db,
            {
                "entity_id": 9,
                "status": Status.PAUSED.value,
                "message": "Check paused",
                "response_time_ms": None,
            },
        )

        assert result == {"success": True}
        assert db.rollback.await_count == 0
        db.commit.assert_awaited_once()
        history = db.add.call_args.args[0]
        assert isinstance(history, History)
        assert history.status == Status.PAUSED.value
        completed.assert_awaited_once()

    asyncio.run(scenario())
