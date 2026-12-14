"""add maintenance and paused counters to stat buckets

Revision ID: 7b5d8c1e2f41
Revises: 139f9d1d4808
Create Date: 2026-09-11

"""
from typing import Sequence, Union

import sqlalchemy as sa

from alembic import op

revision: str = "7b5d8c1e2f41"
down_revision: Union[str, Sequence[str], None] = "139f9d1d4808"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    for table_name in ("stat_minutely", "stat_hourly", "stat_daily"):
        op.add_column(
            table_name,
            sa.Column("maintenance_count", sa.Integer(), nullable=False, server_default="0"),
            schema="uptime_monitor",
        )
        op.add_column(
            table_name,
            sa.Column("paused_count", sa.Integer(), nullable=False, server_default="0"),
            schema="uptime_monitor",
        )

    # Backfill retained historical rows from raw history. Older rows that are
    # already beyond history retention remain zero and will naturally be
    # populated by new ingest data going forward.
    for table_name, bucket in (("stat_minutely", "minute"), ("stat_hourly", "hour"), ("stat_daily", "day")):
        op.execute(
            sa.text(
                f"""
                UPDATE uptime_monitor.{table_name} s
                SET maintenance_count = x.maintenance_count,
                    paused_count = x.paused_count
                FROM (
                    SELECT entity_id, date_trunc('{bucket}', check_time) AS bucket_start,
                           COUNT(*) FILTER (WHERE status = 2) AS maintenance_count,
                           COUNT(*) FILTER (WHERE status = 5) AS paused_count
                    FROM uptime_monitor.history
                    GROUP BY entity_id, date_trunc('{bucket}', check_time)
                ) x
                WHERE s.entity_id = x.entity_id
                  AND s.bucket_start = x.bucket_start
                """
            )
        )


def downgrade() -> None:
    for table_name in ("stat_daily", "stat_hourly", "stat_minutely"):
        op.drop_column(table_name, "paused_count", schema="uptime_monitor")
        op.drop_column(table_name, "maintenance_count", schema="uptime_monitor")
