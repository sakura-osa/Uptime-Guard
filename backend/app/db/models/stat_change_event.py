from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .entity import Entity
    
import datetime

from sqlalchemy import (
    BigInteger,
    DateTime,
    ForeignKeyConstraint,
    Index,
    PrimaryKeyConstraint,
    Text,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base


class StatChangeEvent(Base):
    """
    Durable Change Detection event.

    This table is intentionally separate from history and the existing
    stat_* tables. history remains short-lived raw data, while this table
    keeps only the normalized key-transition events needed for long-range
    Change Detection reporting.
    """

    __tablename__ = "stat_change_event"
    __table_args__ = (
        ForeignKeyConstraint(
            ["entity_id"],
            ["uptime_monitor.entity.id"],
            ondelete="CASCADE",
            name="fk_stat_change_event_entity",
        ),
        PrimaryKeyConstraint("id", name="stat_change_event_pkey"),
        Index("idx_stat_change_event_entity_time", "entity_id", "occurred_at"),
        Index("idx_stat_change_event_occurred_at", "occurred_at"),
        {
            "comment": "Durable Change Detection events",
            "schema": "uptime_monitor",
        },
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    entity_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    occurred_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(True), nullable=False
    )
    previous_key: Mapped[str] = mapped_column(Text, nullable=False)
    current_key: Mapped[str] = mapped_column(Text, nullable=False)
    change_method: Mapped[str | None] = mapped_column(Text)
    message: Mapped[str | None] = mapped_column(Text)

    # entity: Mapped["Entity"] = relationship("Entity")
    entity: Mapped[Entity] = relationship("Entity")
    
