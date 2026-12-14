"""
Additions to the existing models module (same file as Entity/Group/History,
same Base, same 'uptime_monitor' schema). Nothing about Entity/Group/History
is modified -- these three new tables are purely additive so the existing
write/read paths keep working unchanged while the new aggregation layer is
rolled out (see ROLLOUT.md).

Column style mirrors the existing conventions in this file: BigInteger
PK/FK, Text over String, Double for floating-point measurements, DateTime(True)
for tz-aware timestamps, PrimaryKeyConstraint/Index in __table_args__.
"""

import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Double,
    ForeignKeyConstraint,
    Index,
    Integer,
    PrimaryKeyConstraint,
    SmallInteger,
    Text,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base

# `Base` is the same DeclarativeBase already defined alongside Entity/Group/History.
# Import it from wherever this file lives, e.g.:
#   from app.models.base import Base
# (kept as a bare reference here since this snippet is meant to be appended
# to the same module Entity/Group/History are already defined in).


# ---------------------------------------------------------------------------
# === ENTITY_STATUS_SEGMENT ===
# ---------------------------------------------------------------------------
class EntityStatusSegment(Base):
    """
    Precise status interval, one row per continuous same-status span for an
    entity. Interval-agnostic: never assumes a fixed check interval to be
    queried correctly (Entity.interval is nullable/float and can change
    freely without breaking this table's meaning -- see DESIGN.md section 4.1).

    This is additive to `history`: `history` keeps recording every raw
    check exactly as it does today (unchanged); this table is maintained
    alongside it by ingest_service.on_check_completed, called right after
    the existing history insert with the same status/message/response_time_ms.
    """

    __tablename__ = "entity_status_segment"
    __table_args__ = (
        ForeignKeyConstraint(
            ["entity_id"],
            ["uptime_monitor.entity.id"],
            ondelete="CASCADE",
            name="fk_segment_entity",
        ),
        PrimaryKeyConstraint("id", name="entity_status_segment_pkey"),
        Index("idx_segment_entity_id", "entity_id"),
        Index(
            "idx_segment_entity_open",
            "entity_id",
            postgresql_where=text("is_open"),
        ),
        # Database-level invariant: at most one open status segment per entity.
        Index(
            "uq_segment_one_open_per_entity",
            "entity_id",
            unique=True,
            postgresql_where=text("is_open = TRUE"),
        ),
        # Supports the retention cleanup task's
        #   SELECT ctid FROM entity_status_segment
        #   WHERE end_time < :cutoff AND is_open = FALSE
        #   ORDER BY end_time LIMIT :batch_size
        # Partial index: only closed segments are ever targeted by cleanup,
        # so indexing is_open=TRUE rows here would just be dead weight.
        # Without this, that query has no index to satisfy "ORDER BY
        # end_time" and degrades to a full table scan + sort as the table
        # grows -- turning an intentionally lightweight batched cleanup
        # back into the kind of expensive, lock-holding operation this
        # design was meant to avoid (see the earlier `history` DELETE
        # incident).
        Index(
            "idx_segment_end_time_closed",
            "end_time",
            postgresql_where=text("is_open = FALSE"),
        ),
        {
            "comment": "Precise status interval per entity (event-driven, interval-agnostic)",
            "schema": "uptime_monitor",
        },
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    entity_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    start_time: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    end_time: Mapped[datetime.datetime] = mapped_column(DateTime(True), nullable=False)
    event_time: Mapped[datetime.datetime | None] = mapped_column(DateTime(True))
    message: Mapped[str | None] = mapped_column(Text, comment="Error message, carried from history")

    latency_avg_ms: Mapped[float | None] = mapped_column(Double)
    latency_max_ms: Mapped[float | None] = mapped_column(Double)
    latency_min_ms: Mapped[float | None] = mapped_column(Double)
    latency_last_ms: Mapped[float | None] = mapped_column(Double)

    # Real check events folded into this segment; kept accurate for
    # merge_group's weighted latency average to stay correct when this
    # segment is later rolled up into a stat bucket. See aggregation.py.
    sample_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    is_open: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))

    entity: Mapped["Entity"] = relationship("Entity")


# ---------------------------------------------------------------------------
# === STAT_MINUTELY / STAT_HOURLY / STAT_DAILY ===
# ---------------------------------------------------------------------------
class _StatBucketColumns:
    """
    Shared columns for the three granularities. Field names mirror the dict
    shape returned by aggregation.merge_group() so writing a merged block to
    any of these tables is a near-direct field mapping. See ingest_service.py.
    """

    entity_id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    bucket_start: Mapped[datetime.datetime] = mapped_column(DateTime(True), primary_key=True)
    status: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    event_time: Mapped[datetime.datetime | None] = mapped_column(DateTime(True))
    message: Mapped[str | None] = mapped_column(Text)

    count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    abnormal_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    cd_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    normal_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    maintenance_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    paused_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))

    latency_avg_ms: Mapped[float | None] = mapped_column(Double)
    latency_max_ms: Mapped[float | None] = mapped_column(Double)
    latency_min_ms: Mapped[float | None] = mapped_column(Double)
    latency_last_ms: Mapped[float | None] = mapped_column(Double)


class StatMinutely(_StatBucketColumns, Base):
    __tablename__ = "stat_minutely"
    __table_args__ = (
        ForeignKeyConstraint(["entity_id"], ["uptime_monitor.entity.id"], ondelete="CASCADE"),
        PrimaryKeyConstraint("entity_id", "bucket_start", name="stat_minutely_pkey"),
        # The composite PK has entity_id as its leading column, so it
        # can't efficiently serve a pure "ORDER BY bucket_start LIMIT"
        # scan across all entities -- exactly what the retention cleanup
        # task's batched delete does. This standalone index on
        # bucket_start alone supports that access pattern.
        Index("idx_stat_minutely_bucket_start", "bucket_start"),
        {
            "comment": "Minute-granularity rollup, recommended retention 24h-7d",
            "schema": "uptime_monitor",
        },
    )


class StatHourly(_StatBucketColumns, Base):
    __tablename__ = "stat_hourly"
    __table_args__ = (
        ForeignKeyConstraint(["entity_id"], ["uptime_monitor.entity.id"], ondelete="CASCADE"),
        PrimaryKeyConstraint("entity_id", "bucket_start", name="stat_hourly_pkey"),
        Index("idx_stat_hourly_bucket_start", "bucket_start"),
        {
            "comment": "Hour-granularity rollup, recommended retention 30-90d",
            "schema": "uptime_monitor",
        },
    )


class StatDaily(_StatBucketColumns, Base):
    __tablename__ = "stat_daily"
    __table_args__ = (
        ForeignKeyConstraint(["entity_id"], ["uptime_monitor.entity.id"], ondelete="CASCADE"),
        PrimaryKeyConstraint("entity_id", "bucket_start", name="stat_daily_pkey"),
        Index("idx_stat_daily_bucket_start", "bucket_start"),
        {
            "comment": "Day-granularity rollup, recommended retention 1y+",
            "schema": "uptime_monitor",
        },
    )
