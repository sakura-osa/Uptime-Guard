"""add entity_status_segment and stat_* tables (uptime_monitor schema)

Purely additive: does not touch entity / group / history in any way, so the
existing write/read paths keep working unchanged during rollout.

Revision ID: f8d9024be3ad
Revises: 36ffff93fbdd
Create Date: 2026-08-23
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "f8d9024be3ad"
down_revision = "36ffff93fbdd"
branch_labels = None
depends_on = None

SCHEMA = "uptime_monitor"


def upgrade() -> None:
    # Required for the GiST exclusion constraint on (entity_id, tstzrange).
    op.execute("CREATE EXTENSION IF NOT EXISTS btree_gist")

    op.create_table(
        "entity_status_segment",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column(
            "entity_id",
            sa.BigInteger(),
            sa.ForeignKey(f"{SCHEMA}.entity.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("status", sa.SmallInteger(), nullable=False),
        sa.Column("start_time", sa.DateTime(timezone=True), nullable=False),
        sa.Column("end_time", sa.DateTime(timezone=True), nullable=False),
        sa.Column("event_time", sa.DateTime(timezone=True)),
        sa.Column("message", sa.Text()),
        sa.Column("latency_avg_ms", sa.Double()),
        sa.Column("latency_max_ms", sa.Double()),
        sa.Column("latency_last_ms", sa.Double()),
        sa.Column("sample_count", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("is_open", sa.Boolean(), nullable=False, server_default=sa.true()),
        schema=SCHEMA,
        comment="Precise status interval per entity (event-driven, interval-agnostic)",
    )
    op.create_index(
        "idx_segment_entity_id",
        "entity_status_segment",
        ["entity_id"],
        schema=SCHEMA,
    )
    # GiST exclusion constraint: prevent overlapping segments for the same
    # entity under concurrent writes.
    op.execute(
        f"""
        ALTER TABLE {SCHEMA}.entity_status_segment
        ADD CONSTRAINT ix_segment_no_overlap
        EXCLUDE USING gist (
            entity_id WITH =,
            tstzrange(start_time, end_time) WITH &&
        )
        """
    )
    op.execute(
        f"""
        CREATE INDEX idx_segment_entity_open
        ON {SCHEMA}.entity_status_segment (entity_id)
        WHERE is_open
        """
    )
    # Comment present in production (and in the ORM model); added here so a fresh
    # database matches. Already-migrated databases never re-run this revision.
    op.execute(
        f"COMMENT ON COLUMN {SCHEMA}.entity_status_segment.message "
        "IS 'Error message, carried from history'"
    )

    for table_name in ("stat_minutely", "stat_hourly", "stat_daily"):
        op.create_table(
            table_name,
            sa.Column(
                "entity_id",
                sa.BigInteger(),
                sa.ForeignKey(f"{SCHEMA}.entity.id", ondelete="CASCADE"),
                primary_key=True,
            ),
            sa.Column("bucket_start", sa.DateTime(timezone=True), primary_key=True),
            sa.Column("status", sa.SmallInteger(), nullable=False),
            sa.Column("event_time", sa.DateTime(timezone=True)),
            sa.Column("message", sa.Text()),
            sa.Column("count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("abnormal_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("cd_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("normal_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("latency_avg_ms", sa.Double()),
            sa.Column("latency_max_ms", sa.Double()),
            sa.Column("latency_last_ms", sa.Double()),
            schema=SCHEMA,
        )


def downgrade() -> None:
    for table_name in ("stat_daily", "stat_hourly", "stat_minutely"):
        op.drop_table(table_name, schema=SCHEMA)
    op.drop_table("entity_status_segment", schema=SCHEMA)
