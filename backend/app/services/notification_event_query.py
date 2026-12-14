"""Read-side helpers for notification_event: shared filters and the window summary."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

from sqlalchemy import String, case, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.notification_event import NotificationEvent
from app.tasks.notification_event_cleanup import _retention_days as get_retention_days

STATUS_SENT = "sent"
STATUS_FAILED = "failed"
STATUS_SUPPRESSED = "suppressed"

REASON_CLASS_BLOCKED = "blocked"
REASON_CLASS_THROTTLED = "throttled"
REASON_CLASSES = (REASON_CLASS_BLOCKED, REASON_CLASS_THROTTLED)

# Suppress reasons produced by the alert ladder itself (the alert state machine working
# as designed). Every other suppressed row (gate:*, rate_limited, entity_paused,
# no_intervals, ...) counts as "blocked": something stopped an alert the user may expect.
THROTTLED_REASONS = frozenset(
    {
        "below_threshold",
        "reopen_hold",
        "interval_wait",
        "max_alert",
        "recovery_disabled",
        "not_announced",
    }
)

EVENT_TYPES = ("failure", "recovery", "change")


def window_start(hours: int, now: datetime | None = None) -> datetime:
    return (now or datetime.now(UTC)) - timedelta(hours=hours)


def reason_class_clause(reason_class: str) -> Any:
    """SQL condition: suppressed rows of the given class (NULL reason counts as blocked)."""
    throttled = NotificationEvent.suppress_reason.in_(sorted(THROTTLED_REASONS))
    if reason_class == REASON_CLASS_THROTTLED:
        return (NotificationEvent.status == STATUS_SUPPRESSED) & throttled
    return (NotificationEvent.status == STATUS_SUPPRESSED) & or_(
        NotificationEvent.suppress_reason.is_(None), ~throttled
    )


def build_filters(
    *,
    entity_id: int | None = None,
    target: str | None = None,
    incident_id: UUID | None = None,
    status: str | None = None,
    event_type: str | None = None,
    reason_class: str | None = None,
    hours: int | None = None,
    now: datetime | None = None,
) -> list[Any]:
    """WHERE conditions shared by the list query and its count query."""
    out: list[Any] = []
    if entity_id is not None:
        out.append(NotificationEvent.entity_id == entity_id)
    if target and target.strip():
        pattern = f"%{target.strip()}%"
        out.append(
            or_(
                NotificationEvent.entity_name.ilike(pattern),
                cast(NotificationEvent.entity_id, String).ilike(pattern),
                func.concat("#", cast(NotificationEvent.entity_id, String)).ilike(pattern),
            )
        )
    if incident_id is not None:
        out.append(NotificationEvent.incident_id == incident_id)
    if status:
        out.append(NotificationEvent.status == status)
    if event_type:
        out.append(NotificationEvent.event_type == event_type)
    if reason_class in REASON_CLASSES:
        out.append(reason_class_clause(reason_class))
    if hours is not None:
        out.append(NotificationEvent.created_at >= window_start(hours, now))
    return out


def _empty_summary() -> dict[str, Any]:
    return {
        "sent": 0,
        "failed": 0,
        "suppressed": 0,
        "blocked": 0,
        "throttled": 0,
        "sent_by_event_type": {t: 0 for t in EVENT_TYPES},
    }


async def summarize_window(
    db: AsyncSession, hours: int, now: datetime | None = None
) -> dict[str, Any]:
    """Counts of rows created in the last `hours`, from one grouped query.

    Each row is one event: a delivery, or one coalesced run of identical suppressions.
    Counts match the history list for the same filters (status / reason_class / hours).
    """
    start = window_start(hours, now)
    throttled = NotificationEvent.suppress_reason.in_(sorted(THROTTLED_REASONS))
    reason_class = case(
        (NotificationEvent.status != STATUS_SUPPRESSED, None),
        (throttled, REASON_CLASS_THROTTLED),
        else_=REASON_CLASS_BLOCKED,
    )
    stmt = (
        select(
            NotificationEvent.status,
            NotificationEvent.event_type,
            reason_class.label("reason_class"),
            func.count().label("n"),
        )
        .where(NotificationEvent.created_at >= start)
        .group_by(NotificationEvent.status, NotificationEvent.event_type, reason_class)
    )
    out = _empty_summary()
    for status, event_type, klass, n in (await db.execute(stmt)).all():
        if status in (STATUS_SENT, STATUS_FAILED, STATUS_SUPPRESSED):
            out[status] += n
        if status == STATUS_SENT and event_type in out["sent_by_event_type"]:
            out["sent_by_event_type"][event_type] += n
        if klass in REASON_CLASSES:
            out[klass] += n

    retention_days = get_retention_days()
    out.update(
        hours=hours,
        window_start=start.isoformat(),
        retention_days=retention_days,
        # Rows older than the retention are purged, so a longer window undercounts.
        truncated=hours > retention_days * 24,
    )
    return out
