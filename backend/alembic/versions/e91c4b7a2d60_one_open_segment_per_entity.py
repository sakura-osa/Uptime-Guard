"""enforce one open status segment per entity

Existing duplicate open rows are retained as closed historical rows. The
most recent row (start_time, then id) remains open for each entity.

Revision ID: e91c4b7a2d60
Revises: c4e9a27b51d8
Create Date: 2026-11-16
"""

import sqlalchemy as sa

from alembic import op

revision = "e91c4b7a2d60"
down_revision = "c4e9a27b51d8"
branch_labels = None
depends_on = None

SCHEMA = "uptime_monitor"
INDEX = "uq_segment_one_open_per_entity"


def upgrade() -> None:
    # Repair legacy duplicates before creating the unique partial index.
    # Keep the newest segment open; do not invent coverage by changing times.
    op.execute(
        f"""
        WITH ranked AS (
            SELECT
                id,
                row_number() OVER (
                    PARTITION BY entity_id
                    ORDER BY start_time DESC, id DESC
                ) AS position
            FROM {SCHEMA}.entity_status_segment
            WHERE is_open = TRUE
        )
        UPDATE {SCHEMA}.entity_status_segment AS segment
           SET is_open = FALSE
          FROM ranked
         WHERE segment.id = ranked.id
           AND ranked.position > 1
        """
    )

    op.create_index(
        INDEX,
        "entity_status_segment",
        ["entity_id"],
        unique=True,
        schema=SCHEMA,
        postgresql_where=sa.text("is_open = TRUE"),
    )


def downgrade() -> None:
    op.drop_index(INDEX, table_name="entity_status_segment", schema=SCHEMA)
