from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .group import Group
    from .history import History

import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Double,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    PrimaryKeyConstraint,
    Text,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base

UNGROUPED_GROUP_ID = 1000


# ---------------------------------------------------------------------------
# === ENTITY (only changes below) ===
# ---------------------------------------------------------------------------
class Entity(Base):
    __tablename__ = "entity"
    __table_args__ = (
        PrimaryKeyConstraint("id", name="entity_pkey"),
        Index("idx_entity_url", "url"),
        Index("idx_entity_check_type", "check_type"),
        Index("idx_entity_enabled", "enabled"),
        Index("idx_entity_check_enabled", "check_enabled"),
        {"comment": "Monitor configuration", "schema": "uptime_monitor"},
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    url: Mapped[str] = mapped_column(Text, nullable=False, comment="Monitor target URL")
    interval: Mapped[float | None] = mapped_column(
        Double,
        nullable=True,
    )
    enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default=text("true"),
        comment="Active on dashboard; false = archived (soft hide)",
    )

    check_enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default=text("true"),
        comment="Alias of paused. Still include in watcher probes as disabled=paused",
    )

    notify_enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        server_default=text("true"),
        comment="Allow notifications when global/group/entity gates pass",
    )

    dnd_exempt: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=text("false"),
        comment="Exempt from global DND silence; may still notify when in_dnd",
    )

    max_age_minutes: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        server_default=text("0"),
        comment="Max data age minutes; 0=disabled (HTTP_TIMESTAMP / last_change_time expiry)",
    )
    check_type: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        server_default=text("'HTTP'::text"),
        comment="HTTP / HTTP_TIMESTAMP",
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(True), nullable=False, server_default=text("now()")
    )
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(True), nullable=False, server_default=text("now()")
    )
    name: Mapped[str | None] = mapped_column(Text, comment="Display name")
    description: Mapped[str | None] = mapped_column(Text, comment="Description")
    last_change_time: Mapped[datetime.datetime | None] = mapped_column(DateTime(True))
    last_change_method: Mapped[str | None] = mapped_column(Text)
    last_change_key: Mapped[str | None] = mapped_column(Text)
    icon_url: Mapped[str | None] = mapped_column(Text, comment="icon url")
    icon: Mapped[bytes | None] = mapped_column(LargeBinary)
    group_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("uptime_monitor.group.id", ondelete="RESTRICT"),
        nullable=False,
        server_default=str(UNGROUPED_GROUP_ID),
    )
    tags: Mapped[str | None] = mapped_column(Text)
    criteria: Mapped[str | None] = mapped_column(Text)
    criteria_type: Mapped[str | None] = mapped_column(Text)

    proxy_mode: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        server_default=text("'off'"),
        comment=(
            "off / default / custom — whether and how this target's checks go "
            "through a proxy. 'default' uses the configured proxy marked "
            "is_default in checkers.proxies; 'custom' uses proxy_id."
        ),
    )
    proxy_id: Mapped[str | None] = mapped_column(
        Text,
        comment=(
            "id of the configured proxy (checkers.proxies[].id in settings) to "
            "use when proxy_mode='custom'. Not a foreign key: proxies are "
            "settings-managed, not a DB table."
        ),
    )

    history: Mapped[list[History]] = relationship(
        "History",
        back_populates="entity",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    group: Mapped[Group | None] = relationship("Group", back_populates="entities", lazy="joined")
