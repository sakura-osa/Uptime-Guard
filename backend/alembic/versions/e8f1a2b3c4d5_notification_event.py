"""notification_event: append-only log of send / suppress / fail decisions

Revision ID: e8f1a2b3c4d5
Revises: e91c4b7a2d60
Create Date: 2026-11-16
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "e8f1a2b3c4d5"
down_revision: str | Sequence[str] | None = "e91c4b7a2d60"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "uptime_monitor"


def upgrade() -> None:
    op.create_table(
        "notification_event",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("entity_id", sa.BigInteger(), nullable=True),
        sa.Column("group_id", sa.BigInteger(), nullable=True),
        sa.Column("entity_name", sa.Text(), nullable=True),
        sa.Column("group_name", sa.Text(), nullable=True),
        sa.Column("incident_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("event_type", sa.Text(), nullable=False),
        sa.Column("check_type", sa.Text(), nullable=True),
        sa.Column("notification_name", sa.Text(), nullable=True),
        sa.Column("resolved_notification_name", sa.Text(), nullable=True),
        sa.Column("used_common_fallback", sa.Boolean(), nullable=True),
        sa.Column("channel_count", sa.Integer(), nullable=True),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("suppress_reason", sa.Text(), nullable=True),
        sa.Column("occurrences", sa.Integer(), server_default=sa.text("1"), nullable=False),
        sa.Column("title", sa.Text(), nullable=True),
        sa.Column("body", sa.Text(), nullable=True),
        sa.Column("level", sa.Text(), nullable=True),
        sa.Column("payload", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("attempt_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["entity_id"],
            [f"{SCHEMA}.entity.id"],
            name="fk_notification_event_entity",
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["group_id"],
            [f"{SCHEMA}.group.id"],
            name="fk_notification_event_group",
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name="notification_event_pkey"),
        schema=SCHEMA,
        comment="Notification send / suppress / fail log",
    )
    op.create_index(
        "idx_ne_entity_created",
        "notification_event",
        ["entity_id", sa.text("created_at DESC")],
        schema=SCHEMA,
    )
    op.create_index("idx_ne_incident", "notification_event", ["incident_id"], schema=SCHEMA)
    op.create_index(
        "idx_ne_status_created", "notification_event", ["status", "created_at"], schema=SCHEMA
    )
    op.create_index("idx_ne_created", "notification_event", ["created_at"], schema=SCHEMA)


def downgrade() -> None:
    op.drop_index("idx_ne_created", table_name="notification_event", schema=SCHEMA)
    op.drop_index("idx_ne_status_created", table_name="notification_event", schema=SCHEMA)
    op.drop_index("idx_ne_incident", table_name="notification_event", schema=SCHEMA)
    op.drop_index("idx_ne_entity_created", table_name="notification_event", schema=SCHEMA)
    op.drop_table("notification_event", schema=SCHEMA)
