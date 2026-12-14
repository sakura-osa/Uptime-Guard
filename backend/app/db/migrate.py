"""Database migration bootstrap for the application container.

- empty database (no application tables): `alembic upgrade head` builds the schema
  from the baseline revision and applies every later revision.
- database that already has alembic_version: `alembic upgrade head`.
- application tables but no alembic_version: refuse. Silently stamping an unknown
  schema can hide drift; identify the schema state first, then stamp by hand
  (`alembic stamp <revision>`).

See docs/DB_MODES.md for the standalone/bundled DB modes and the init tooling.
"""

from __future__ import annotations

import asyncio
import sys

from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from app.core import ops_state
from app.db.url import build_database_url


SCHEMA = "uptime_monitor"


def _alembic_config() -> Config:
    config = Config("alembic.ini")
    # env.py remains the single source of truth for PG_* connection settings.
    return config


async def _schema_state() -> tuple[bool, int]:
    engine = create_async_engine(build_database_url(), pool_pre_ping=True)
    try:
        async with engine.connect() as conn:
            version_exists = bool(
                await conn.scalar(
                    text(
                        """
                        SELECT EXISTS (
                            SELECT 1
                            FROM information_schema.tables
                            WHERE table_schema = :schema
                              AND table_name = 'alembic_version'
                        )
                        """
                    ),
                    {"schema": SCHEMA},
                )
            )
            table_count = int(
                await conn.scalar(
                    text(
                        """
                        SELECT count(*)
                        FROM information_schema.tables
                        WHERE table_schema = :schema
                          AND table_type = 'BASE TABLE'
                          AND table_name <> 'alembic_version'
                        """
                    ),
                    {"schema": SCHEMA},
                )
                or 0
            )
            return version_exists, table_count
    finally:
        await engine.dispose()


def _run_upgrade() -> None:
    command.upgrade(_alembic_config(), "head")


def _run() -> None:
    """Run the bootstrap synchronously.

    Important: Alembic's async env.py owns its own asyncio.run().
    Therefore command.upgrade()/stamp() must never be called while an
    asyncio event loop is already running.
    """
    # Only this inspection is async. The event loop is fully closed before
    # any Alembic command is invoked.
    version_exists, table_count = asyncio.run(_schema_state())

    if version_exists:
        _run_upgrade()
        return

    if table_count == 0:
        _run_upgrade()
        return

    raise RuntimeError(
        "Database contains application tables but no alembic_version. "
        "Refusing to guess the schema state. Verify the schema matches a known "
        "revision, then run `alembic stamp <revision>` once."
    )


def main() -> int:
    # The container entrypoint runs this before every start. While a restore owns the database (or a write
    # lock is set) a migration would collide with it: skip, the app then starts in its read-only shell.
    if ops_state.boot_blocked():
        print(
            "Database migration skipped: a restore or write lock is in effect (see <backups>/.dm/state.json).",
            file=sys.stderr,
            flush=True,
        )
        return 0
    try:
        _run()
    except Exception as exc:
        print(f"Database migration failed: {exc}", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
