# from typing import Optional
import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Table,
    Text,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base

"""
Drop-in replacement for the Notification / NotificationTemplate /
NotificationChannel section of app/db/models.py.

Changes vs the previous single-FK design:
  - New association tables `notification_template_link` and
    `notification_channel_link` (both in the `uptime_monitor` schema).
  - `Notification.template_id` / `Notification.channel_id` are removed.
  - `Notification.templates` / `Notification.channels` are now
    list-valued many-to-many relationships, ordered by a `position`
    column on the link table (so YAML `urls:`/`templates:` order is
    preserved on export).
  - `notification_template_link.notification_id` uses plain `Integer` to
    match `Notification.id`, which (unlike Template/Channel) was declared
    as `Mapped[int]` without an explicit BigInteger type - kept as-is to
    avoid a type mismatch, but worth normalizing to BigInteger everywhere
    in a follow-up if you want full consistency.
  - `ondelete="CASCADE"` on the `notification_id` side of both link
    tables: deleting a Notification cleans up its link rows for free.
  - `ondelete="RESTRICT"` on the `template_id` / `channel_id` side:
    same protection as before, you can't delete a Template/Channel that's
    still linked to some Notification.

Paste this over the existing Notification / NotificationTemplate /
NotificationChannel classes in app/db/models.py (keep AppConfig and any
other models untouched).
"""

notification_template_link = Table(
    "notification_template_link",
    Base.metadata,
    Column(
        "notification_id",
        BigInteger,
        ForeignKey("uptime_monitor.notification.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "template_id",
        BigInteger,
        ForeignKey("uptime_monitor.notification_template.id", ondelete="RESTRICT"),
        primary_key=True,
    ),
    Column("position", Integer, nullable=False, server_default="0"),
    schema="uptime_monitor",
)

notification_channel_link = Table(
    "notification_channel_link",
    Base.metadata,
    Column(
        "notification_id",
        BigInteger,
        ForeignKey("uptime_monitor.notification.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "channel_id",
        BigInteger,
        ForeignKey("uptime_monitor.notification_channel.id", ondelete="RESTRICT"),
        primary_key=True,
    ),
    Column("position", Integer, nullable=False, server_default="0"),
    schema="uptime_monitor",
)


class NotificationTemplate(Base):
    __tablename__ = "notification_template"
    __table_args__ = {"schema": "uptime_monitor"}

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("true")
    )
    content: Mapped[dict[str, Any]] = mapped_column(
        JSONB,
        nullable=False,
        default=dict,
        server_default=text("'{}'::jsonb"),
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    notifications: Mapped[list["Notification"]] = relationship(
        secondary=notification_template_link, back_populates="templates"
    )


class NotificationChannel(Base):
    __tablename__ = "notification_channel"
    __table_args__ = {"schema": "uptime_monitor"}

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    type: Mapped[str] = mapped_column(String(64), nullable=False)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default=text("true"),
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
    )
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
    )

    notifications: Mapped[list["Notification"]] = relationship(
        secondary=notification_channel_link,
        back_populates="channels",
    )


class Notification(Base):
    __tablename__ = "notification"
    __table_args__ = {"schema": "uptime_monitor"}

    id: Mapped[int] = mapped_column(
        BigInteger,
        primary_key=True,
        autoincrement=True,
    )
    name: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        server_default=text("true"),
    )
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    templates: Mapped[list["NotificationTemplate"]] = relationship(
        secondary=notification_template_link,
        order_by=notification_template_link.c.position,
        back_populates="notifications",
    )
    channels: Mapped[list["NotificationChannel"]] = relationship(
        secondary=notification_channel_link,
        order_by=notification_channel_link.c.position,
        back_populates="notifications",
    )
