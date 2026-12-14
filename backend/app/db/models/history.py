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
    Integer,
    PrimaryKeyConstraint,
    SmallInteger,
    Text,
    desc,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base


class History(Base):
    __tablename__ = "history"
    __table_args__ = (
        ForeignKeyConstraint(
            ["entity_id"],
            ["uptime_monitor.entity.id"],
            ondelete="CASCADE",
            name="fk_history_entity",
        ),
        PrimaryKeyConstraint("id", name="history_pkey"),
        Index("idx_history_check_time", desc("check_time")),
        Index("idx_history_entity_time", "entity_id", desc("check_time")),
        Index("idx_history_status", "status"),
        {"comment": "Monitor history", "schema": "uptime_monitor"},
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    entity_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    check_time: Mapped[datetime.datetime] = mapped_column(
        DateTime(True), nullable=False, server_default=text("now()")
    )
    status: Mapped[int] = mapped_column(
        SmallInteger,
        nullable=False,
        comment="    NORMAL = 1\n    ABNORMAL = 0\n    MAINTENANCE = 2  # maintenance",
    )
    response_time_ms: Mapped[int | None] = mapped_column(
        Integer,
        nullable=True,
        server_default=text("0"),
        comment=(
            "Response time in milliseconds. NULL means no response was ever "
            "received for this check (every retry failed to connect) -- "
            "distinct from 0, which would claim an instant response. The "
            "server_default of 0 exists only for any insert path that "
            "omits this column outright; the checkers themselves always "
            "pass it explicitly, NULL included."
        ),
    )
    message: Mapped[str | None] = mapped_column(Text, comment="Error message")
    change_method: Mapped[str | None] = mapped_column(Text)
    change_key: Mapped[str | None] = mapped_column(Text)

    entity: Mapped[Entity] = relationship("Entity", back_populates="history")
