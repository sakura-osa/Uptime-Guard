"""add durable Change Detection events

Revision ID: 8c4e7a1d2f90
Revises: 7b5d8c1e2f41
Create Date: 2026-09-11

"""
from typing import Sequence, Union

import sqlalchemy as sa

from alembic import op

revision: str = "8c4e7a1d2f90"
down_revision: Union[str, Sequence[str], None] = "7b5d8c1e2f41"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "stat_change_event",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("entity_id", sa.BigInteger(), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("previous_key", sa.Text(), nullable=False),
        sa.Column("current_key", sa.Text(), nullable=False),
        sa.Column("change_method", sa.Text(), nullable=True),
        sa.Column("message", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(
            ["entity_id"],
            ["uptime_monitor.entity.id"],
            name="fk_stat_change_event_entity",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="stat_change_event_pkey"),
        comment="Durable Change Detection events",
        schema="uptime_monitor",
    )

    op.create_index(
        "idx_stat_change_event_entity_time",
        "stat_change_event",
        ["entity_id", "occurred_at"],
        schema="uptime_monitor",
    )
    op.create_index(
        "idx_stat_change_event_occurred_at",
        "stat_change_event",
        ["occurred_at"],
        schema="uptime_monitor",
    )

    # One-time migration of retained raw Change Detection history. Only actual
    # key transitions are copied; the first observed key establishes a baseline
    # and is not treated as a change event. This does not alter history or any
    # existing stat table.
    op.execute(
        sa.text(
            """
            WITH ordered AS (
                SELECT
                    h.entity_id,
                    h.check_time,
                    h.change_method,
                    h.message,
                    btrim(h.change_key) AS current_key,
                    lag(btrim(h.change_key)) OVER (
                        PARTITION BY h.entity_id
                        ORDER BY h.check_time, h.id
                    ) AS previous_key
                FROM uptime_monitor.history h
                JOIN uptime_monitor.entity e
                  ON e.id = h.entity_id
                WHERE upper(btrim(e.check_type)) = 'CHANGE_DETECTION'
                  AND h.change_key IS NOT NULL
                  AND btrim(h.change_key) <> ''
                  AND lower(btrim(h.change_method)) IN (
                      'changedetection',
                      'change_detection',
                      'change-detection'
                  )
            )
            INSERT INTO uptime_monitor.stat_change_event (
                entity_id,
                occurred_at,
                previous_key,
                current_key,
                change_method,
                message
            )
            SELECT
                o.entity_id,
                o.check_time,
                o.previous_key,
                o.current_key,
                o.change_method,
                o.message
            FROM ordered o
            WHERE o.previous_key IS NOT NULL
              AND o.previous_key <> ''
              AND o.previous_key <> o.current_key
            """
        )
    )


def downgrade() -> None:
    op.drop_index(
        "idx_stat_change_event_occurred_at",
        table_name="stat_change_event",
        schema="uptime_monitor",
    )
    op.drop_index(
        "idx_stat_change_event_entity_time",
        table_name="stat_change_event",
        schema="uptime_monitor",
    )
    op.drop_table("stat_change_event", schema="uptime_monitor")
