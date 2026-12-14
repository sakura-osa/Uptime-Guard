from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .entity import Entity

from sqlalchemy import (
    BigInteger,
    Boolean,
    LargeBinary,
    PrimaryKeyConstraint,
    Text,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base


# ---------------------------------------------------------------------------
# === GROUP (only changes below) ===
# ---------------------------------------------------------------------------
class Group(Base):
    __tablename__ = "group"
    __table_args__ = (
        PrimaryKeyConstraint("id", name="group_pkey"),
        {"comment": "Entity group", "schema": "uptime_monitor"},
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    is_enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        server_default=text("true"),
        comment="Active on dashboard; false = archived",
    )
    check_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("true"), comment="Group check gate"
    )
    notify_enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        server_default=text("true"),
        comment="Group notify gate",
    )
    dnd_exempt: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        server_default=text("false"),
        comment="Group-level DND exemption (entities inherit unless entity overrides false-only? entity OR group)",
    )
    description: Mapped[str | None] = mapped_column(Text)
    icon_url: Mapped[str | None] = mapped_column(Text)
    icon: Mapped[bytes | None] = mapped_column(LargeBinary)
    tags: Mapped[str | None] = mapped_column(Text)

    entities: Mapped[list[Entity]] = relationship(
        "Entity", back_populates="group", passive_deletes="all", lazy="selectin"
    )
