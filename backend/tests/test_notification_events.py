"""NotificationEventRecorder: suppress_reason persistence and coalesced occurrence updates."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from sqlalchemy.dialects import postgresql

import app.services.notification_events as ne
from app.checks.alert_state import AlertDecision
from app.db.models.notification_event import NotificationEvent


class _FakeSession:
    """Records add/execute/commit; assigns ids on commit like a real flush would."""

    def __init__(self, store):
        self.store = store

    def add(self, ev):
        self.store.added.append(ev)

    async def execute(self, stmt):
        self.store.statements.append(stmt)

    async def commit(self):
        for ev in self.store.added:
            if ev.id is None:
                self.store.next_id += 1
                ev.id = self.store.next_id
        self.store.commits += 1

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


@pytest.fixture
def db(monkeypatch):
    store = SimpleNamespace(added=[], statements=[], commits=0, next_id=100)
    monkeypatch.setattr(ne, "AsyncSessionLocal", lambda: _FakeSession(store))
    return store


def _drain(recorder) -> list[dict]:
    rows = []
    while not recorder._queue.empty():
        rows.append(recorder._queue.get_nowait())
    return rows


def _flush(recorder, rows):
    asyncio.run(recorder._flush_batch(rows))


def _observe_suppressed(recorder, n, *, entity_id=7, incident="11111111-1111-1111-1111-111111111111"):
    item = {"entity_id": entity_id, "name": "t", "group_id": None}
    decision = AlertDecision(False, "interval_wait", 1, 1, None, 5)
    for _ in range(n):
        recorder.observe(item, None, decision=decision, incident_id=incident, check_type="HTTP")


def _recorder_with_fast_flush():
    recorder = ne.NotificationEventRecorder()
    recorder.coalescer.flush_interval = 0.0  # every repeat produces an update op
    return recorder


def _delivery_kwargs(**over):
    base = {
        "item": {"entity_id": 7, "name": "t"},
        "event_type": "failure",
        "status": "suppressed",
        "incident_id": None,
        "check_type": "HTTP",
        "notification_name": "COMMON",
        "resolved_name": None,
        "used_common": False,
        "channel_count": None,
        "title": "Down",
        "body": "b",
    }
    base.update(over)
    return base


# ---- fix 2: suppress_reason ------------------------------------------------


def test_delivery_row_persists_suppress_reason_and_no_error(db):
    recorder = ne.NotificationEventRecorder()
    recorder.record_delivery(**_delivery_kwargs(suppress_reason="rate_limited"))

    _flush(recorder, _drain(recorder))

    (ev,) = db.added
    assert ev.status == "suppressed"
    assert ev.suppress_reason == "rate_limited"
    assert ev.error is None


def test_delivery_row_without_suppress_reason_stays_null(db):
    recorder = ne.NotificationEventRecorder()
    recorder.record_delivery(
        **_delivery_kwargs(status="failed", error="notifier returned False")
    )

    _flush(recorder, _drain(recorder))

    (ev,) = db.added
    assert ev.suppress_reason is None
    assert ev.error == "notifier returned False"


# ---- fix 3: coalesced occurrence updates -----------------------------------


def test_update_in_same_batch_folds_into_the_pending_insert(db):
    recorder = _recorder_with_fast_flush()
    _observe_suppressed(recorder, 3)

    _flush(recorder, _drain(recorder))

    (ev,) = db.added
    assert ev.occurrences == 3
    assert ev.last_seen_at is not None
    assert db.statements == [], "no SQL UPDATE needed inside one batch"


def test_update_in_later_batch_issues_sql_update_for_the_remembered_row(db):
    recorder = _recorder_with_fast_flush()
    _observe_suppressed(recorder, 1)
    _flush(recorder, _drain(recorder))  # batch 1: the insert
    (ev,) = db.added
    assert ev.occurrences == 1

    _observe_suppressed(recorder, 2)  # two more probes -> updates only
    _flush(recorder, _drain(recorder))  # batch 2

    assert len(db.statements) >= 1
    last = db.statements[-1]
    compiled = last.compile(dialect=postgresql.dialect())
    assert compiled.params["occurrences"] == 3
    assert compiled.params["id_1"] == ev.id
    assert "last_seen_at" in compiled.params
    assert len(db.added) == 1, "updates must not insert duplicates"


def test_update_for_unknown_row_is_skipped_without_error(db):
    recorder = ne.NotificationEventRecorder()
    row = {
        "kind": "suppression", "op": "update", "entity_id": 9, "incident_id": None,
        "event_type": "failure", "suppress_reason": "interval_wait",
        "occurrences": 5, "first_seen": 1.0, "last_seen": 2.0, "status": "suppressed",
    }

    _flush(recorder, [row])

    assert db.added == [] and db.statements == []


def test_row_id_cache_is_bounded(db, monkeypatch):
    monkeypatch.setattr(ne, "_ROW_ID_CACHE_MAX", 3)
    recorder = ne.NotificationEventRecorder()
    pending = {}
    for i in range(6):
        ev = NotificationEvent(entity_id=i, event_type="failure", status="suppressed")
        ev.id = i + 1
        pending[(i, None, "failure", "interval_wait")] = ev

    recorder._remember_row_ids(pending)

    assert len(recorder._row_ids) == 3
    assert (5, None, "failure", "interval_wait") in recorder._row_ids
    assert (0, None, "failure", "interval_wait") not in recorder._row_ids
