"""allow null history.response_time_ms

A check that exhausted every retry without ever getting a response has no
response time to record -- 0ms would claim "instantly reachable", the
opposite of what happened. This drops the NOT NULL constraint so the
checkers can post_status(..., response_time_ms=None) and have that land
as a real SQL NULL, the same way a maintenance/paused bucket's
latency_avg_ms already has no value rather than a fake 0.

No backfill: every EXISTING row already has a real number in this column
(the column was NOT NULL until now, so there is nothing to distinguish --
an old 0 might genuinely have been an instant response, or might be an
artifact of the pre-fix code path that always wrote a number even on
total failure). Only new rows written by the updated checkers can
meaningfully be NULL.

Revision ID: d3f8a1c92e57
Revises: b7e3f1a9c246
Create Date: 2026-09-18

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "d3f8a1c92e57"
down_revision: str | Sequence[str] | None = "b7e3f1a9c246"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "uptime_monitor"

_OLD_COMMENT = "Response time in milliseconds"
_NEW_COMMENT = (
    "Response time in milliseconds. NULL means no response was ever "
    "received for this check (every retry failed to connect) -- "
    "distinct from 0, which would claim an instant response. The "
    "server_default of 0 exists only for any insert path that omits "
    "this column outright; the checkers themselves always pass it "
    "explicitly, NULL included."
)


def upgrade() -> None:
    op.alter_column(
        "history",
        "response_time_ms",
        existing_type=sa.Integer(),
        nullable=True,
        schema=SCHEMA,
    )
    # Match app/db/models/history.py's updated comment= on this column —
    # done as a separate raw COMMENT ON COLUMN, matching the precedent
    # migration (fb9d0138807b, which exists specifically because a model
    # comment= had drifted from the DB) rather than op.alter_column's
    # comment= kwarg. Skipping this step is exactly how that drift
    # happened the first time: a model comment change with no matching
    # migration statement.
    op.execute(f"COMMENT ON COLUMN {SCHEMA}.history.response_time_ms IS '{_NEW_COMMENT}'")


def downgrade() -> None:
    # Any NULL written since upgrade() must become a real number before the
    # NOT NULL constraint can be restored, or this would fail outright on a
    # database that actually has such rows -- coerce them to 0 first. This
    # is the SAME lossy conflation the upgrade was written to get away from
    # (0 reads as "instant response," not "no response"), which is exactly
    # why downgrading loses information: there is no non-lossy way back to
    # a NOT NULL column once real NULLs exist in it.
    op.execute(
        sa.text(f"UPDATE {SCHEMA}.history SET response_time_ms = 0 WHERE response_time_ms IS NULL")
    )
    op.alter_column(
        "history",
        "response_time_ms",
        existing_type=sa.Integer(),
        nullable=False,
        schema=SCHEMA,
    )
    op.execute(f"COMMENT ON COLUMN {SCHEMA}.history.response_time_ms IS '{_OLD_COMMENT}'")
