"""add table comments to stat_minutely/hourly/daily

Purely cosmetic (COMMENT ON TABLE), no schema/data change. Fixes an
inconsistency where entity_status_segment got a table comment via
op.create_table(comment=...) but the three stat_* tables did not, even
though models.py declares one for each in __table_args__.

Revision ID: fb9d0138807b
Revises: f8d9024be3ad
Create Date: 2026-08-23
"""

from alembic import op

# revision identifiers, used by Alembic.
revision = "fb9d0138807b"
down_revision = "f8d9024be3ad"
branch_labels = None
depends_on = None

SCHEMA = "uptime_monitor"

_COMMENTS = {
    "stat_minutely": "Minute-granularity rollup, recommended retention 24h-7d",
    "stat_hourly": "Hour-granularity rollup, recommended retention 30-90d",
    "stat_daily": "Day-granularity rollup, recommended retention 1y+",
}


def upgrade() -> None:
    for table_name, comment in _COMMENTS.items():
        op.execute(f"COMMENT ON TABLE {SCHEMA}.{table_name} IS '{comment}'")


def downgrade() -> None:
    for table_name in _COMMENTS:
        op.execute(f"COMMENT ON TABLE {SCHEMA}.{table_name} IS NULL")
