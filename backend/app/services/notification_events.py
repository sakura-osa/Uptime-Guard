"""Notification event recorder: coalesced suppressions + delivery rows.

Best-effort: failures never raise into the watcher or dispatcher.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import update

from app.checks.alert_state import AlertDecision, RecoveryDecision
from app.core.logger import get_logger
from app.core.models.check_result import CheckResult
from app.db.database import AsyncSessionLocal
from app.db.models.notification_event import NotificationEvent
from app.services.notification_redact import redact_text

log = get_logger(__name__)

# Healthy probes call on_success -> decide_recovery every cycle. When there was
# never a failure in the current incident, reason is "no_failures". Recording
# those would flood the event log (one row per entity per interval).
_SKIP_RECOVERY_REASONS = frozenset({"no_failures"})

# Coalesced suppression rows whose id is remembered so later occurrence counts can
# update them. Bounded: oldest keys are forgotten first (their updates are skipped).
_ROW_ID_CACHE_MAX = 5000


def _suppression_key(row: dict) -> tuple:
    """Same shape as WriteOp.key: (entity_id, incident_id, event_type, reason)."""
    return (
        row.get("entity_id"),
        row.get("incident_id"),
        row.get("event_type"),
        row.get("suppress_reason"),
    )


@dataclass
class _Run:
    first: float
    last: float
    count: int = 0
    flushed_at: float = 0.0
    row_id: int | None = None


@dataclass(frozen=True)
class WriteOp:
    op: str  # "insert" | "update"
    key: tuple  # (entity_id, incident_id, event_type, reason)
    occurrences: int
    first_seen: float
    last_seen: float


class SuppressionCoalescer:
    """One row per (entity, incident, event_type, reason) instead of one per probe."""

    def __init__(self, flush_interval: float = 3600.0):
        self.flush_interval = flush_interval
        self._runs: dict[tuple, _Run] = {}
        self._current: dict[tuple, tuple] = {}

    def observe(self, entity_id, incident_id, event_type, reason, now: float) -> list[WriteOp]:
        ops: list[WriteOp] = []
        slot = (entity_id, incident_id, event_type)
        key = slot + (reason,)
        prev_key = self._current.get(slot)
        if prev_key is not None and prev_key != key:
            ops += self._flush(prev_key, now, force=True)
        run = self._runs.get(key)
        if run is None:
            run = self._runs[key] = _Run(first=now, last=now, count=0, flushed_at=now)
            ops.append(WriteOp("insert", key, 1, now, now))
            run.count = 1
        else:
            run.count += 1
            run.last = now
            if now - run.flushed_at >= self.flush_interval:
                ops += self._flush(key, now, force=True)
        self._current[slot] = key
        return ops

    def close_incident(self, entity_id, incident_id, now: float) -> list[WriteOp]:
        ops: list[WriteOp] = []
        for key in [k for k in self._runs if k[0] == entity_id and k[1] == incident_id]:
            ops += self._flush(key, now, force=True)
            self._runs.pop(key, None)
        for slot in [s for s in self._current if s[0] == entity_id and s[1] == incident_id]:
            self._current.pop(slot, None)
        return ops

    def _flush(self, key, now, force=False) -> list[WriteOp]:
        run = self._runs.get(key)
        if run is None or run.count <= 1:
            return []
        run.flushed_at = now
        return [WriteOp("update", key, run.count, run.first, run.last)]


class NotificationEventRecorder:
    """Single process recorder used by the watcher."""

    def __init__(self):
        self.coalescer = SuppressionCoalescer()
        self._queue: asyncio.Queue = asyncio.Queue(maxsize=2000)
        self._writer_task: asyncio.Task | None = None
        self._dropped = 0
        self._last_drop_log = 0.0
        self._row_ids: OrderedDict[tuple, int] = OrderedDict()

    def start(self) -> None:
        if self._writer_task is None or self._writer_task.done():
            self._writer_task = asyncio.create_task(
                self._writer_loop(), name="notification_event_writer"
            )

    async def stop(self) -> None:
        if self._writer_task and not self._writer_task.done():
            self._writer_task.cancel()
            try:
                await self._writer_task
            except asyncio.CancelledError:
                pass

    def observe(
        self,
        item: dict,
        result: CheckResult | None,
        *,
        decision: AlertDecision | None = None,
        recovery: RecoveryDecision | None = None,
        incident_id: str | None = None,
        check_type: str | None = None,
    ) -> None:
        """Called from the watcher after the probe slot is released. Never raises."""
        try:
            now = time.time()
            entity_id = item.get("entity_id") or item.get("id")
            iid = incident_id or None

            if recovery is not None:
                event_type = "recovery"
                # Skip pure-healthy probes: decide_recovery returns no_failures
                # whenever fail_count was already 0 (every successful check).
                if (
                    not recovery.announce
                    and recovery.reason in _SKIP_RECOVERY_REASONS
                ):
                    return
                if recovery.announce:
                    # actual send is handled by dispatcher after DeliveryResult
                    pass
                else:
                    ops = self.coalescer.observe(
                        entity_id, iid, event_type, recovery.reason, now
                    )
                    for op in ops:
                        self._enqueue_suppression(
                            op, item, event_type, recovery.reason, check_type
                        )
                # close coalesced runs for this incident (only when there was one)
                if recovery.failures > 0 or recovery.announce:
                    for op in self.coalescer.close_incident(entity_id, iid, now):
                        self._enqueue_suppression(
                            op, item, "failure", op.key[-1], check_type
                        )
                return

            if decision is not None and not decision.send:
                event_type = "failure"
                ops = self.coalescer.observe(
                    entity_id, iid, event_type, decision.reason, now
                )
                for op in ops:
                    self._enqueue_suppression(
                        op, item, event_type, decision.reason, check_type
                    )
        except Exception:
            log.exception("notification_event observe failed")

    def record_delivery(
        self,
        *,
        item: dict,
        event_type: str,
        status: str,
        incident_id: str | None,
        check_type: str | None,
        notification_name: str | None,
        resolved_name: str | None,
        used_common: bool,
        channel_count: int | None,
        title: str | None,
        body: str | None,
        error: str | None = None,
        suppress_reason: str | None = None,
    ) -> None:
        try:
            self._enqueue(
                {
                    "kind": "delivery",
                    "entity_id": item.get("entity_id") or item.get("id"),
                    "group_id": item.get("group_id"),
                    "entity_name": item.get("name") or item.get("url"),
                    "group_name": item.get("group_name"),
                    "incident_id": incident_id,
                    "event_type": event_type,
                    "check_type": check_type,
                    "notification_name": notification_name,
                    "resolved_notification_name": resolved_name,
                    "used_common_fallback": used_common,
                    "channel_count": channel_count,
                    "status": status,
                    "suppress_reason": suppress_reason,
                    "title": redact_text(title or "") or None,
                    "body": redact_text(body or "") or None,
                    "error": redact_text(error or "", limit=2000) if error else None,
                    "attempt_count": 1,
                    "sent_at": datetime.now(timezone.utc) if status == "sent" else None,
                }
            )
        except Exception:
            log.exception("notification_event record_delivery failed")

    def _enqueue_suppression(
        self, op: WriteOp, item: dict, event_type: str, reason: str, check_type
    ):
        entity_id, incident_id, etype, rsn = op.key
        self._enqueue(
            {
                "kind": "suppression",
                "op": op.op,
                "entity_id": entity_id,
                "incident_id": incident_id,
                "event_type": etype,
                "suppress_reason": rsn,
                "occurrences": op.occurrences,
                "first_seen": op.first_seen,
                "last_seen": op.last_seen,
                "group_id": item.get("group_id"),
                "entity_name": item.get("name") or item.get("url"),
                "group_name": item.get("group_name"),
                "check_type": check_type,
                "status": "suppressed",
            }
        )

    def _enqueue(self, row: dict) -> None:
        try:
            self._queue.put_nowait(row)
        except asyncio.QueueFull:
            self._dropped += 1
            now = time.time()
            if now - self._last_drop_log > 60:
                log.warning(
                    "notification_event queue full; dropped=%s", self._dropped
                )
                self._last_drop_log = now

    async def _writer_loop(self) -> None:
        batch: list[dict] = []
        while True:
            try:
                item = await asyncio.wait_for(self._queue.get(), timeout=1.0)
                batch.append(item)
                while len(batch) < 50:
                    try:
                        batch.append(self._queue.get_nowait())
                    except asyncio.QueueEmpty:
                        break
                await self._flush_batch(batch)
                batch = []
            except asyncio.TimeoutError:
                if batch:
                    await self._flush_batch(batch)
                    batch = []
            except asyncio.CancelledError:
                if batch:
                    await self._flush_batch(batch)
                raise
            except Exception:
                log.exception("notification_event writer error")
                batch = []
                await asyncio.sleep(1)

    async def _apply_suppression(
        self, session, row: dict, pending: dict[tuple, NotificationEvent]
    ) -> None:
        """Insert a coalesced suppression row, or bump its occurrence count."""
        key = _suppression_key(row)
        last_seen = (
            datetime.fromtimestamp(row["last_seen"], tz=timezone.utc)
            if row.get("last_seen")
            else None
        )
        if row.get("op") == "insert":
            ev = NotificationEvent(
                entity_id=row.get("entity_id"),
                group_id=row.get("group_id"),
                entity_name=row.get("entity_name"),
                group_name=row.get("group_name"),
                incident_id=uuid.UUID(row["incident_id"]) if row.get("incident_id") else None,
                event_type=row["event_type"],
                check_type=row.get("check_type"),
                status="suppressed",
                suppress_reason=row.get("suppress_reason"),
                occurrences=row.get("occurrences") or 1,
                last_seen_at=last_seen,
            )
            session.add(ev)
            pending[key] = ev
            return

        if row.get("op") != "update":
            return
        occurrences = row.get("occurrences") or 1
        ev = pending.get(key)
        if ev is not None:  # inserted earlier in this same batch
            ev.occurrences = occurrences
            if last_seen is not None:
                ev.last_seen_at = last_seen
            return
        row_id = self._row_ids.get(key)
        if row_id is None:
            # Insert was never persisted (or its id was evicted): nothing to update.
            log.debug("notification_event update skipped, unknown row key=%s", key)
            return
        values: dict[str, Any] = {"occurrences": occurrences}
        if last_seen is not None:
            values["last_seen_at"] = last_seen
        await session.execute(
            update(NotificationEvent).where(NotificationEvent.id == row_id).values(**values)
        )

    def _remember_row_ids(self, pending: dict[tuple, NotificationEvent]) -> None:
        """Remember ids of committed suppression rows so later updates can find them."""
        for key, ev in pending.items():
            if ev.id is None:
                continue
            self._row_ids[key] = ev.id
            self._row_ids.move_to_end(key)
        while len(self._row_ids) > _ROW_ID_CACHE_MAX:
            self._row_ids.popitem(last=False)

    async def _flush_batch(self, batch: list[dict]) -> None:
        if not batch:
            return
        # Suppression rows inserted by this batch, by coalescer key.
        pending: dict[tuple, NotificationEvent] = {}
        try:
            async with AsyncSessionLocal() as session:
                for row in batch:
                    if row.get("kind") == "delivery":
                        ev = NotificationEvent(
                            entity_id=row.get("entity_id"),
                            group_id=row.get("group_id"),
                            entity_name=row.get("entity_name"),
                            group_name=row.get("group_name"),
                            incident_id=uuid.UUID(row["incident_id"])
                            if row.get("incident_id")
                            else None,
                            event_type=row["event_type"],
                            check_type=row.get("check_type"),
                            notification_name=row.get("notification_name"),
                            resolved_notification_name=row.get(
                                "resolved_notification_name"
                            ),
                            used_common_fallback=row.get("used_common_fallback"),
                            channel_count=row.get("channel_count"),
                            status=row["status"],
                            suppress_reason=row.get("suppress_reason"),
                            title=row.get("title"),
                            body=row.get("body"),
                            error=row.get("error"),
                            attempt_count=row.get("attempt_count") or 1,
                            sent_at=row.get("sent_at"),
                            occurrences=1,
                        )
                        session.add(ev)
                    else:
                        await self._apply_suppression(session, row, pending)
                await session.commit()
            self._remember_row_ids(pending)
        except Exception:
            log.exception("notification_event flush failed (%s rows)", len(batch))


# Process-wide singleton
_recorder: NotificationEventRecorder | None = None


def get_event_recorder() -> NotificationEventRecorder:
    global _recorder
    if _recorder is None:
        _recorder = NotificationEventRecorder()
    return _recorder
