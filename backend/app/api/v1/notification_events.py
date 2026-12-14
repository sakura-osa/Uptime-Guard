"""Notification event history API (send / suppress / fail log)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.database import get_db, get_read_db
from app.db.models.notification_event import NotificationEvent
from app.services.notification_event_query import build_filters, summarize_window

router = APIRouter()

# Columns allowed for ?sort=… (deny unknown names).
_SORT_COLUMNS: dict[str, Any] = {
    "id": NotificationEvent.id,
    "created_at": NotificationEvent.created_at,
    "status": NotificationEvent.status,
    "event_type": NotificationEvent.event_type,
    "entity_id": NotificationEvent.entity_id,
    "entity_name": NotificationEvent.entity_name,
    "check_type": NotificationEvent.check_type,
    "suppress_reason": NotificationEvent.suppress_reason,
    "sent_at": NotificationEvent.sent_at,
}


def _row_to_dict(row: NotificationEvent, *, include_payload: bool = False) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": row.id,
        "entity_id": row.entity_id,
        "group_id": row.group_id,
        "entity_name": row.entity_name,
        "group_name": row.group_name,
        "incident_id": str(row.incident_id) if row.incident_id else None,
        "event_type": row.event_type,
        "check_type": row.check_type,
        "notification_name": row.notification_name,
        "resolved_notification_name": row.resolved_notification_name,
        "used_common_fallback": row.used_common_fallback,
        "channel_count": row.channel_count,
        "status": row.status,
        "suppress_reason": row.suppress_reason,
        "occurrences": row.occurrences,
        "title": row.title,
        "body": row.body,
        "level": row.level,
        "error": row.error,
        "attempt_count": row.attempt_count,
        "sent_at": row.sent_at.isoformat() if row.sent_at else None,
        "last_seen_at": row.last_seen_at.isoformat() if row.last_seen_at else None,
        "created_at": row.created_at.isoformat() if row.created_at else None,
    }
    if include_payload:
        out["payload"] = row.payload
    return out


@router.get("")
async def list_events(
    entity_id: int | None = Query(None),
    target: str | None = Query(None, max_length=200),
    incident_id: UUID | None = Query(None),
    status_filter: str | None = Query(None, alias="status"),
    event_type: str | None = Query(None),
    reason_class: Literal["blocked", "throttled"] | None = Query(
        None, description="Suppressed rows only: blocked (policy) or throttled (alert ladder)"
    ),
    hours: int | None = Query(None, ge=1, le=24 * 366, description="Only rows created in the last N hours"),
    sort: str = Query("created_at"),
    order: str = Query("desc"),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    db: AsyncSession = Depends(get_db),
):
    sort_key = (sort or "created_at").strip().lower()
    col = _SORT_COLUMNS.get(sort_key, NotificationEvent.created_at)
    descending = (order or "desc").strip().lower() != "asc"
    order_clause = col.desc() if descending else col.asc()
    # Stable secondary key so ties do not reshuffle across pages.
    secondary = NotificationEvent.id.desc() if descending else NotificationEvent.id.asc()

    conditions = build_filters(
        entity_id=entity_id,
        target=target,
        incident_id=incident_id,
        status=status_filter,
        event_type=event_type,
        reason_class=reason_class,
        hours=hours,
    )
    q = select(NotificationEvent).where(*conditions).order_by(order_clause, secondary)
    count_q = select(func.count()).select_from(NotificationEvent).where(*conditions)

    total = (await db.execute(count_q)).scalar() or 0
    rows = (await db.execute(q.offset(offset).limit(limit))).scalars().all()
    return {
        "total": total,
        "limit": limit,
        "offset": offset,
        "sort": sort_key if sort_key in _SORT_COLUMNS else "created_at",
        "order": "desc" if descending else "asc",
        "items": [_row_to_dict(r) for r in rows],
    }


# Declared before "/{event_id}" so "summary" is not parsed as an event id.
@router.get("/summary")
async def events_summary(
    hours: int = Query(6, ge=1, le=24 * 366),
    db: AsyncSession = Depends(get_read_db),
):
    """Sent / failed / blocked / throttled counts for the dashboard Alerts card."""
    return await summarize_window(db, hours)


@router.get("/{event_id}")
async def get_event(event_id: int, db: AsyncSession = Depends(get_db)):
    row = await db.get(NotificationEvent, event_id)
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="not found")
    return _row_to_dict(row, include_payload=True)


@router.delete("")
async def delete_events(
    ids: list[int] | None = Query(None),
    older_than_days: int | None = Query(None, ge=0),
    db: AsyncSession = Depends(get_db),
):
    """Delete by explicit ids and/or rows older than N days; 0 means all rows."""
    if not ids and older_than_days is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="provide ids and/or older_than_days",
        )
    stmt = delete(NotificationEvent)
    if ids:
        stmt = stmt.where(NotificationEvent.id.in_(ids))
    if older_than_days is not None and older_than_days > 0:
        cutoff = datetime.now(timezone.utc) - timedelta(days=older_than_days)
        stmt = stmt.where(NotificationEvent.created_at < cutoff)
    result = await db.execute(stmt)
    await db.commit()
    return {"deleted": result.rowcount or 0}
