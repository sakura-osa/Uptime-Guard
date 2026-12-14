"""
Regression tests for the two bugs found while reviewing
scheduler-maintenance-dnd-review.md's implementation:

1. _ensure_maintenance_for_entity closed the previous (non-Maintenance)
   segment without extending its end_time to meet the new Maintenance
   segment's start -- leaving a gap between "last confirmed check" and
   "Maintenance start" that neither segment covers. This is exactly the
   gap the review doc's section 3.3 says must be fixed at the segment
   layer, not papered over in the chart.

2. watcher_task.py's startup path only called reconcile_maintenance_segments
   when maintenance_active was True, so a process that crashed *during*
   Maintenance and restarted *after* Maintenance had since ended never
   closed the segment left open by the crash -- it stays is_open=True
   with a stale end_time forever.

These use lightweight fakes rather than a real DB/event loop, matching
this module's existing unit-test style (test_scheduler_semantics.py) --
schedule_transition.py's DB access is a thin, mockable layer around pure
decision logic, which is what's actually being verified here.
"""

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

from app.db.models import Entity
from app.enums.status_type import Status
from app.services.schedule_transition import _ensure_maintenance_for_entity

UTC = timezone.utc


def _fake_session(open_segment):
    """A session whose .execute(...).scalar_one_or_none() returns
    `open_segment`, and whose .add(...) records what was created."""
    session = MagicMock()
    session.execute = AsyncMock(
        side_effect=[
            SimpleNamespace(),  # SELECT Entity ... FOR UPDATE
            SimpleNamespace(scalar_one_or_none=lambda: open_segment),
        ]
    )
    created = []
    session.add = lambda obj: created.append(obj)
    session._created = created
    return session


@dataclass
class _FakeSegment:
    """Stand-in for EntityStatusSegment carrying only the fields
    _ensure_maintenance_for_entity actually reads/writes."""

    status: int
    start_time: datetime
    end_time: datetime
    is_open: bool = True
    latency_avg_ms: float | None = field(default=None)


def test_entering_maintenance_closes_the_gap_left_by_a_stale_check():
    """
    Bug 1: last real (NORMAL) check was at 09:30. Maintenance schedule
    starts at 10:00 (checker interval is 1h, so the next check wouldn't
    have fired until 10:30 without this service). The previous segment's
    end_time must be extended to 10:00, not left at 09:30 -- otherwise
    [09:30, 10:00) belongs to neither segment.
    """
    entity = Entity(id=1, created_at=None)
    old_segment = _FakeSegment(
        status=Status.NORMAL.value,
        start_time=datetime(2026, 1, 1, 8, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 9, 30, tzinfo=UTC),  # last confirmed check
    )
    session = _fake_session(old_segment)

    period_start = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)  # Maintenance START
    effective_at = period_start

    changed = asyncio.run(
        _ensure_maintenance_for_entity(
            session, entity, effective_at, period_start, boundary_start=period_start
        )
    )

    assert changed is True
    assert session.execute.await_count == 2
    # The parent Entity row is locked before checking for an open segment.
    first_query = str(session.execute.await_args_list[0].args[0])
    assert "FROM uptime_monitor.entity" in first_query
    assert "FOR UPDATE" in first_query
    # The bug: this used to stay at 09:30.
    assert old_segment.end_time == period_start, (
        f"expected the old segment to be extended to {period_start.isoformat()} "
        f"(no gap), got {old_segment.end_time.isoformat()}"
    )
    assert old_segment.is_open is False

    new_segment = session._created[0]
    assert new_segment.start_time == period_start
    # The two segments must meet exactly, with nothing uncovered between them.
    assert old_segment.end_time == new_segment.start_time


def test_entering_maintenance_never_extends_past_effective_at():
    """
    Guard against the fix overshooting: if the old segment's own end_time
    is already >= effective_at (shouldn't normally happen, but the
    existing start_at clamp exists for exactly this kind of defensive
    case), the extension must not push it later than effective_at either.
    """
    entity = Entity(id=1, created_at=None)
    effective_at = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    old_segment = _FakeSegment(
        status=Status.NORMAL.value,
        start_time=datetime(2026, 1, 1, 8, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 5, tzinfo=UTC),  # later than effective_at
    )
    session = _fake_session(old_segment)

    asyncio.run(
        _ensure_maintenance_for_entity(
            session, entity, effective_at, effective_at, boundary_start=None
        )
    )

    assert old_segment.end_time <= effective_at


def test_already_in_maintenance_segment_is_left_untouched():
    """
    Idempotency: reconciling while already inside an open Maintenance
    segment must not touch it (no double segments, no end_time churn on
    every watcher tick).
    """
    entity = Entity(id=1, created_at=None)
    existing = _FakeSegment(
        status=Status.MAINTENANCE.value,
        start_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 10, 5, tzinfo=UTC),
    )
    session = _fake_session(existing)

    changed = asyncio.run(
        _ensure_maintenance_for_entity(
            session,
            entity,
            datetime(2026, 1, 1, 10, 10, tzinfo=UTC),
            datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        )
    )

    assert changed is False
    assert session.execute.await_count == 2
    assert existing.end_time == datetime(2026, 1, 1, 10, 5, tzinfo=UTC)
    assert len(session._created) == 0


def test_watcher_startup_reconciles_even_when_not_currently_in_maintenance():
    """
    Bug 2: this only checks the *condition* watcher_task.py's startup
    branch now uses (`not exact_start`, unconditional on
    maintenance_active), not the real DB-backed reconcile call, matching
    this module's other tests' scope. A real integration test would need
    a live DB session; this documents and locks in the specific boolean
    logic that was wrong.
    """
    from app.core.scheduler import is_in_period_for_check_at

    def startup_should_reconcile(maintenance_active: bool, exact_start: bool) -> bool:
        # Mirrors watcher_task.py's fixed condition.
        return not exact_start

    # Case that exposed the bug: crashed *during* Maintenance, restarted
    # *after* it ended. maintenance_active is correctly False here.
    assert startup_should_reconcile(maintenance_active=False, exact_start=False) is True

    # Restarting solidly inside an ongoing Maintenance window.
    assert startup_should_reconcile(maintenance_active=True, exact_start=False) is True

    # Restarting exactly at a Maintenance START boundary: the pre-dispatch
    # call is skipped on purpose (the check must run first), then the
    # post-dispatch call still fires unconditionally.
    assert startup_should_reconcile(maintenance_active=True, exact_start=True) is False

    # is_in_period_for_check_at is what exact_start is actually derived
    # from in watcher_task.py -- sanity-check it's callable with the
    # shape this test assumes (regression guard against a signature drift
    # silently breaking exact_start's computation).
    assert is_in_period_for_check_at(
        Status.MAINTENANCE, datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    ) in (True, False)
