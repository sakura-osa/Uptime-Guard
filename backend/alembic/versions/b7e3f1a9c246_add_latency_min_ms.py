"""add latency_min_ms to entity_status_segment and stat_* buckets

The Reports latency chart currently shows avg/last/max only, because that's
all these tables have ever stored -- min was never computed anywhere in the
pipeline, not omitted from an existing computation. This adds it end to end:
column here, merge_group()'s min-candidate tracking (aggregation.py, already
shipped alongside this migration), and ingest_service.py writing it on every
check (already shipped). This migration only adds the column and backfills
what history still has on hand for already-written rows.

Revision ID: b7e3f1a9c246
Revises: 8c4e7a1d2f90
Create Date: 2026-09-15

"""
from typing import Sequence, Union

import sqlalchemy as sa

from alembic import op

revision: str = "b7e3f1a9c246"
down_revision: Union[str, Sequence[str], None] = "8c4e7a1d2f90"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

SCHEMA = "uptime_monitor"

# Mirrors aggregation.py's _LATENCY_SKIP_STATUSES (Status.MAINTENANCE=2,
# Status.PAUSED=5, Status.UNKNOWN=7): no real probe happens during these,
# so they never contributed a latency sample and must be excluded from the
# backfill the same way merge_group() excludes them going forward.
_LATENCY_SKIP_STATUSES_SQL = "(2, 5, 7)"


def upgrade() -> None:
    for table_name in ("stat_minutely", "stat_hourly", "stat_daily"):
        op.add_column(
            table_name,
            sa.Column("latency_min_ms", sa.Double()),
            schema=SCHEMA,
        )
    op.add_column(
        "entity_status_segment",
        sa.Column("latency_min_ms", sa.Double()),
        schema=SCHEMA,
    )

    # Backfill stat_* buckets from raw history, same shape as
    # 7b5d8c1e2f41's maintenance/paused backfill: group history rows into
    # the same time-aligned buckets the stat tables already use, and
    # aggregate. Rows already beyond history's own retention stay NULL --
    # merge_group() already treats a NULL latency_min_ms on an old row as
    # "fall back to latency_avg_ms" (see aggregation.py), so this is a
    # silent, correct degradation, not a gap that needs separate handling.
    for table_name, bucket in (
        ("stat_minutely", "minute"),
        ("stat_hourly", "hour"),
        ("stat_daily", "day"),
    ):
        op.execute(
            sa.text(
                f"""
                UPDATE {SCHEMA}.{table_name} s
                SET latency_min_ms = x.latency_min_ms
                FROM (
                    SELECT entity_id, date_trunc('{bucket}', check_time) AS bucket_start,
                           MIN(response_time_ms) FILTER (
                               WHERE status NOT IN {_LATENCY_SKIP_STATUSES_SQL}
                           ) AS latency_min_ms
                    FROM {SCHEMA}.history
                    GROUP BY entity_id, date_trunc('{bucket}', check_time)
                ) x
                WHERE s.entity_id = x.entity_id
                  AND s.bucket_start = x.bucket_start
                  AND x.latency_min_ms IS NOT NULL
                """
            )
        )

    # entity_status_segment backfill: unlike the bucket tables above, a
    # segment is a variable-length continuous same-status span, not a
    # fixed-width bucket -- so this is a range join (segment start/end)
    # rather than a date_trunc GROUP BY. ingest_service.py only ever
    # extends a segment with a history row of the SAME status, so the
    # `h.status = seg.status` join condition is exactly what "this row
    # belongs to this segment" means; it also makes the explicit
    # status-exclusion redundant for maintenance/paused segments (their own
    # status is already 2 or 5, so no history row would match `h.status
    # NOT IN (2,5,7)` for them) -- kept anyway for symmetry with the
    # bucket backfill above and as a defensive filter against a status=7
    # (UNKNOWN, gap-placeholder) row ever landing in `history`.
    #
    # NOTE: on a large `history` table this join can be slow -- it scans
    # every history row for every entity that has segments in range,
    # though idx_history_entity_time (entity_id, check_time desc) keeps
    # each entity's scan bounded to its own rows. entity_status_segment's
    # default retention is much shorter (90 days) than stat_daily's (3
    # years), so in practice this only ever touches a recent slice of
    # `history`, not the full table.
    op.execute(
        sa.text(
            f"""
            UPDATE {SCHEMA}.entity_status_segment seg
            SET latency_min_ms = x.latency_min_ms
            FROM (
                SELECT seg2.id AS segment_id,
                       MIN(h.response_time_ms) AS latency_min_ms
                FROM {SCHEMA}.entity_status_segment seg2
                JOIN {SCHEMA}.history h
                  ON h.entity_id = seg2.entity_id
                 AND h.status = seg2.status
                 AND h.check_time >= seg2.start_time
                 AND h.check_time <= seg2.end_time
                WHERE seg2.status NOT IN {_LATENCY_SKIP_STATUSES_SQL}
                GROUP BY seg2.id
            ) x
            WHERE seg.id = x.segment_id
              AND x.latency_min_ms IS NOT NULL
            """
        )
    )


def downgrade() -> None:
    op.drop_column("entity_status_segment", "latency_min_ms", schema=SCHEMA)
    for table_name in ("stat_daily", "stat_hourly", "stat_minutely"):
        op.drop_column(table_name, "latency_min_ms", schema=SCHEMA)
