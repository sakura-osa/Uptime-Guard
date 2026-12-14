"""Per-entity checker interval scheduling.

This queue owns checker timing only. Maintenance/DND are separate wall-clock
schedules handled by the watcher loop.
"""

from __future__ import annotations

import heapq
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any


@dataclass
class _Entry:
    target_id: int
    interval: float
    next_run_at: float
    next_run_wall: datetime
    item: dict = field(default_factory=dict)
    enabled: bool = True
    dispatched_run_wall: datetime | None = None


class ScheduleQueue:
    def __init__(self, default_interval: float = 120.0) -> None:
        self._default_interval = float(default_interval)
        self._entries: dict[int, _Entry] = {}
        self._heap: list[tuple[float, int]] = []

    def sync(
        self,
        targets: list[dict],
        *,
        now: float | None = None,
        wall_now: datetime | None = None,
    ) -> set[int]:
        """Reconcile target checker schedules.

        `wall_now` is carried alongside monotonic time so a due checker keeps
        its original scheduled timestamp even if the event loop dispatches it
        late. This timestamp is later used to resolve Maintenance/DND state.
        """
        now = now if now is not None else time.monotonic()
        wall_now = wall_now or datetime.now().astimezone()
        seen: set[int] = set()
        added_or_reactivated: set[int] = set()

        for item in targets:
            target_id = item.get("id")
            if target_id is None:
                continue
            seen.add(target_id)

            interval = float(item.get("interval") or self._default_interval)
            existing = self._entries.get(target_id)

            if existing is None:
                added_or_reactivated.add(target_id)
                entry = _Entry(
                    target_id=target_id,
                    interval=interval,
                    next_run_at=now,
                    next_run_wall=wall_now,
                    item=item,
                )
                self._entries[target_id] = entry
                heapq.heappush(self._heap, (entry.next_run_at, target_id))
            else:
                # Always refresh the cached item snapshot -- this is what
                # lets pop_due_items() hand out data straight from memory
                # instead of re-querying the DB on every dispatch. Interval
                # changes additionally reset next_run_at to *now* so an
                # edit takes effect on the very next tick.
                existing.item = item
                if existing.interval != interval:
                    existing.interval = interval
                    existing.next_run_at = now
                    existing.next_run_wall = wall_now
                    heapq.heappush(self._heap, (existing.next_run_at, target_id))

        removed = set(self._entries) - seen
        for target_id in removed:
            del self._entries[target_id]

        return added_or_reactivated

    def pop_due(self, *, now: float | None = None, wall_now: datetime | None = None) -> list[int]:
        return [
            entry.target_id
            for entry in self._pop_due_entries(now=now, wall_now=wall_now)
        ]

    def pop_due_items(
        self,
        *,
        now: float | None = None,
        wall_now: datetime | None = None,
    ) -> list[dict]:
        """Return due target snapshots with reserved `_scheduled_at` metadata."""
        entries = self._pop_due_entries(now=now, wall_now=wall_now)
        items = []
        for entry in entries:
            # `_pop_due_entries()` advances `next_run_wall` immediately, so
            # the scheduled timestamp for this dispatch must come from the
            # snapshot captured in `dispatched_run_wall`. Consume that
            # snapshot here; keeping it on the entry would incorrectly reuse
            # the first dispatch timestamp for every later check.
            scheduled_at = entry.dispatched_run_wall or entry.next_run_wall
            items.append(
                {
                    **entry.item,
                    "_scheduled_at": scheduled_at,
                }
            )
            entry.dispatched_run_wall = None
        return items

    def _pop_due_entries(
        self,
        *,
        now: float | None = None,
        wall_now: datetime | None = None,
    ) -> list[_Entry]:
        now = now if now is not None else time.monotonic()
        wall_now = wall_now or datetime.now().astimezone()
        due: list[_Entry] = []

        while self._heap and self._heap[0][0] <= now:
            run_at, target_id = heapq.heappop(self._heap)
            entry = self._entries.get(target_id)

            if entry is None or entry.next_run_at != run_at:
                # Stale tuple: target was removed, or superseded by a
                # newer schedule pushed during sync(). Skip silently.
                continue

            entry.dispatched_run_wall = entry.next_run_wall
            due.append(entry)

            # Preserve the existing fixed-delay behavior: the next interval
            # starts from actual dispatch time, not from the overdue schedule.
            entry.next_run_at = now + entry.interval
            entry.next_run_wall = wall_now + timedelta(seconds=entry.interval)
            heapq.heappush(self._heap, (entry.next_run_at, target_id))

        return due

    def force_all_at(
        self,
        *,
        scheduled_at: datetime,
        now: float | None = None,
        wall_now: datetime | None = None,
        exclude_ids: set[int] | None = None,
    ) -> list[dict]:
        """Force one check for every tracked target at a schedule boundary.

        Used right before Maintenance/DND START and right after END so every
        target gets a sample at the wall-clock boundary regardless of its own
        checker interval. Targets already present in `exclude_ids` (e.g. due
        in this same dispatch tick) are skipped to avoid a double probe and a
        double next-run advance. Next-run times advance from `now` like a
        normal pop.
        """
        now = now if now is not None else time.monotonic()
        wall_now = wall_now or datetime.now().astimezone()
        exclude = exclude_ids or set()
        items: list[dict] = []

        for entry in self._entries.values():
            if not entry.enabled:
                continue
            if entry.target_id in exclude:
                continue
            items.append({**entry.item, "_scheduled_at": scheduled_at})
            next_run_at = now + entry.interval
            entry.next_run_wall = wall_now + timedelta(seconds=entry.interval)
            if entry.next_run_at != next_run_at:
                entry.next_run_at = next_run_at
                heapq.heappush(self._heap, (entry.next_run_at, entry.target_id))

        return items

    def seconds_until_next(self, *, now: float | None = None, cap: float = 30.0) -> float:
        """How long the loop can safely sleep before something is due.

        `cap` bounds the sleep even when the heap is empty or its top is
        far away, so the loop still wakes up periodically to run sync()
        and pick up newly added targets -- otherwise a queue with nothing
        due for an hour would also not notice a new target added five
        minutes in.
        """
        now = now if now is not None else time.monotonic()
        if not self._heap:
            return cap
        return max(0.0, min(self._heap[0][0] - now, cap))
