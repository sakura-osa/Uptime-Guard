"""Append-only log of notification decisions (sent / failed / suppressed)."""

from __future__ import annotations

import datetime
import uuid
from typing import Any

from sqlalchemy import (
    BigInteger,
    DateTime,
    ForeignKeyConstraint,
    Index,
    Integer,
    PrimaryKeyConstraint,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from .base import Base


class NotificationEvent(Base):
    """
    event_type: failure | recovery | change | manual | …
    status: sent | failed | suppressed
    occurrences: coalesced count for suppressions; always 1 for deliveries
    last_seen_at: for coalesced suppressions, most recent occurrence
    """

    __tablename__ = "notification_event"
    __table_args__ = (
        ForeignKeyConstraint(
            ["entity_id"],
            ["uptime_monitor.entity.id"],
            ondelete="SET NULL",
            name="fk_notification_event_entity",
        ),
        ForeignKeyConstraint(
            ["group_id"],
            ["uptime_monitor.group.id"],
            ondelete="SET NULL",
            name="fk_notification_event_group",
        ),
        PrimaryKeyConstraint("id", name="notification_event_pkey"),
        Index("idx_ne_entity_created", "entity_id", text("created_at DESC")),
        Index("idx_ne_incident", "incident_id"),
        Index("idx_ne_status_created", "status", "created_at"),
        Index("idx_ne_created", "created_at"),
        {"comment": "Notification send / suppress / fail log", "schema": "uptime_monitor"},
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    entity_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    group_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    entity_name: Mapped[str | None] = mapped_column(Text)
    group_name: Mapped[str | None] = mapped_column(Text)
    incident_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    event_type: Mapped[str] = mapped_column(Text, nullable=False)
    check_type: Mapped[str | None] = mapped_column(Text)
    notification_name: Mapped[str | None] = mapped_column(Text)
    resolved_notification_name: Mapped[str | None] = mapped_column(Text)
    used_common_fallback: Mapped[bool | None] = mapped_column()
    channel_count: Mapped[int | None] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(Text, nullable=False)
    suppress_reason: Mapped[str | None] = mapped_column(Text)
    occurrences: Mapped[int] = mapped_column(
        Integer, nullable=False, server_default=text("1")
    )
    title: Mapped[str | None] = mapped_column(Text)
    body: Mapped[str | None] = mapped_column(Text)
    level: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    error: Mapped[str | None] = mapped_column(Text)
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    sent_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(True))
    last_seen_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(True))
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(True), nullable=False, server_default=text("now()")
    )
