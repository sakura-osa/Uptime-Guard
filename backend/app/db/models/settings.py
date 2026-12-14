import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Index,
    Integer,
    String,
    Text,
    Time,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from .base import Base

# ---------------------------------------------------------------------------
# Config upgrade (P0): system_settings / time_windows / config_meta
# Coexist with AppConfig; P1+ will migrate readers to SettingsProvider.
# ---------------------------------------------------------------------------


class SystemSetting(Base):
    """Key-value L1/L2 settings. value is raw JSON (scalar or object)."""

    __tablename__ = "system_settings"
    __table_args__ = {"schema": "uptime_monitor", "comment": "L1/L2 settings KV"}

    key: Mapped[str] = mapped_column(String(256), primary_key=True)
    value: Mapped[Any] = mapped_column(JSONB, nullable=False)
    category: Mapped[str] = mapped_column(
        String(64),
        nullable=False,
        server_default=text("'system'"),
    )
    description: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )
    updated_by: Mapped[str | None] = mapped_column(String(128))


class ConfigMeta(Base):
    """Single-row generation counter for SettingsProvider hot reload."""

    __tablename__ = "config_meta"
    __table_args__ = {
        "schema": "uptime_monitor",
        "comment": "Settings generation for hot reload",
    }

    id: Mapped[int] = mapped_column(Integer, primary_key=True)  # always 1
    generation: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )


# @deprecated
class AppConfig(Base):
    __tablename__ = "app_config"
    __table_args__ = (
        CheckConstraint("id = 1", name="app_config_id_check"),
        {"schema": "uptime_monitor"},
    )

    id: Mapped[int] = mapped_column(
        Integer,
        primary_key=True,
        autoincrement=True,
    )
    config: Mapped[dict[str, Any]] = mapped_column(
        JSONB,
        nullable=False,
        default=dict,
        server_default=text("'{}'::jsonb"),
    )
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )
