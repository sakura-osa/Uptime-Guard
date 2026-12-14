"""
truncate_latency_tables.py

For starting over clean instead of trying to statistically repair
already-written data (see fix_latency_anomalies.py in this same
directory for that other approach). TRUNCATEs exactly the tables the
response_time_ms bug touched — nothing else.

Scope
=====
Truncated (all have a `response_time_ms` or `latency_*` column that the
bug could have written a bad value into):
    - history                  (raw per-check rows)
    - stat_minutely             (derived aggregates)
    - stat_hourly                "
    - stat_daily                 "
    - entity_status_segment    (derived; also carries the maintenance/
                                 paused/outage episode history the
                                 Reports page's Episodes list reads)

Also truncated, at explicit request, even though it has no
response_time_ms/latency_* column and was never touched by this bug:
    - stat_change_event        (durable Change Detection key-transition
                                 events — message/method/key/time only).
                                 Included for a clean-slate reset across
                                 all recorded data, not because it needed
                                 repair. Use --skip-stat-change-event to
                                 leave it alone and keep change history.

Deliberately NOT touched, even though they live in the same schema and
reference the same entities:
    - entity, group                 — configuration, not recorded data
    - notification*                 — configuration, not recorded data

Nothing references INTO these 6 tables (they're leaves in the FK graph —
each has entity_id -> entity.id, nothing points the other way), so this
needs no CASCADE and cannot touch entity/group data.

RESTART IDENTITY resets history.id, entity_status_segment.id, and
stat_change_event.id back to 1 (their auto-increment PKs) — matches
"start recording from scratch"; the three stat_* tables have no sequence
to reset (their PK is the (entity_id, bucket_start) pair, not a serial
column).

Usage
=====
    # Show row counts per table and exit. Nothing is touched.
    python -m app.scripts.truncate_latency_tables

    # Same preview, then actually truncate.
    python -m app.scripts.truncate_latency_tables --yes

    # Leave entity_status_segment alone (keep outage/maintenance/paused
    # episode history) and only clear the latency-only tables.
    python -m app.scripts.truncate_latency_tables --yes \
        --skip-entity-status-segment

    # Keep change-detection history too.
    python -m app.scripts.truncate_latency_tables --yes \
        --skip-stat-change-event
"""

from __future__ import annotations

import argparse
import asyncio

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.db.database import AsyncSessionLocal

log = get_logger(__name__)

SCHEMA = "uptime_monitor"

# (table name, one-line description shown in the preview)
_ALL_TABLES: list[tuple[str, str]] = [
    ("history", "raw per-check rows"),
    ("stat_minutely", "derived minutely aggregates"),
    ("stat_hourly", "derived hourly aggregates"),
    ("stat_daily", "derived daily aggregates"),
    ("entity_status_segment", "derived status spans + outage/maintenance/paused episodes"),
    (
        "stat_change_event",
        "durable change-detection key-transition events (unrelated to the bug; included for a full reset)",
    ),
]


async def _row_counts(session: AsyncSession, tables: list[str]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for table in tables:
        result = await session.execute(text(f"SELECT COUNT(*) FROM {SCHEMA}.{table}"))
        counts[table] = result.scalar_one()
    return counts


async def truncate_tables(session: AsyncSession, tables: list[str]) -> None:
    """
    One TRUNCATE statement covering every table at once — atomic (all
    tables clear together or none do), and since none of these tables
    are referenced by anything else, no CASCADE is needed or used: a
    CASCADE here would silently follow FKs into tables this tool has no
    business touching if the schema ever grows one pointing at these.
    Its absence is intentional, not an oversight.
    """
    qualified = ", ".join(f"{SCHEMA}.{t}" for t in tables)
    await session.execute(text(f"TRUNCATE TABLE {qualified} RESTART IDENTITY"))
    await session.commit()


def _parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description=(
            "TRUNCATE the history/stat_*/entity_status_segment tables affected by "
            "the response_time_ms bug, for starting data collection over clean. "
            "See this module's docstring for exactly which tables and why."
        ),
    )
    p.add_argument(
        "--yes",
        action="store_true",
        help="Actually truncate. Without this, only a row-count preview is shown.",
    )
    p.add_argument(
        "--skip-entity-status-segment",
        action="store_true",
        help="Leave entity_status_segment alone — keeps outage/maintenance/paused "
        "episode history (used by the Reports page's Episodes list) even though "
        "its latency_* columns were also affected by the bug.",
    )
    p.add_argument(
        "--skip-stat-change-event",
        action="store_true",
        help="Leave stat_change_event alone — keeps Change Detection history. It "
        "was never affected by the bug; it's only truncated by default for a "
        "full clean-slate reset.",
    )
    return p.parse_args()


async def run(args: argparse.Namespace) -> None:
    skip = {
        "entity_status_segment": args.skip_entity_status_segment,
        "stat_change_event": args.skip_stat_change_event,
    }
    tables = [name for name, _desc in _ALL_TABLES if not skip.get(name, False)]

    async with AsyncSessionLocal() as session:
        counts = await _row_counts(session, tables)

        print("Tables and current row counts:")
        skip_flag_names = {
            "entity_status_segment": "--skip-entity-status-segment",
            "stat_change_event": "--skip-stat-change-event",
        }
        for name, desc in _ALL_TABLES:
            if name not in counts:
                print(f"  - {name:24s} SKIPPED ({skip_flag_names[name]})")
                continue
            print(f"  - {name:24s} {counts[name]:>12,} rows  ({desc})")

        if not args.yes:
            print(
                "\nDry run only — nothing was touched. Re-run with --yes to actually "
                "TRUNCATE the tables listed above."
            )
            return

        total = sum(counts.values())
        if total == 0:
            print("\nAll listed tables are already empty — nothing to do.")
            return

        log.warning(
            f"TRUNCATE requested for {len(tables)} table(s), {total:,} rows total: {tables}"
        )
        await truncate_tables(session, tables)
        log.info(f"Truncated: {', '.join(tables)}")
        print(f"\nDone. Truncated {len(tables)} table(s), {total:,} rows removed.")


def main() -> None:
    args = _parse_args()
    asyncio.run(run(args))


if __name__ == "__main__":
    main()
