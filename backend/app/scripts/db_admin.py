"""Database init / verify / seed snapshot CLI.

Prepares a database (an existing empty one on a standalone PostgreSQL, or the bundled
container) so the application can run, and checks that it is ready. Normally invoked
through deploy/db_ctl.sh; see docs/DB_MODES.md.

  python -m app.scripts.db_admin init [--seed FILE] [--seed-mode merge|replace|empty]
  python -m app.scripts.db_admin verify
  python -m app.scripts.db_admin seed-export FILE
  python -m app.scripts.db_admin seed-import FILE [--mode merge|replace|empty]

init    preflight (connectivity, privileges, extension) -> `alembic upgrade head`
        (baseline schema + required rows) -> default settings if none -> optional seed
        snapshot -> verify. Safe to re-run.
verify  read-only readiness check; exit code 1 if anything is missing.
seed-*  settings + time_windows snapshot (the same format as /api/v1/config/seed/*).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import text

from app.db import migrate
from app.db.database import AsyncSessionLocal, engine

SCHEMA = migrate.SCHEMA
BUILTIN_GROUP_ID = 1000
SEED_MODES = ("merge", "replace", "empty")


def _out(status: str, msg: str) -> None:
    print(f"[{status:>4}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# preflight
# ---------------------------------------------------------------------------
async def _preflight() -> bool:
    """Everything `alembic upgrade head` needs, checked before touching the database."""
    ok = True
    try:
        async with engine.connect() as conn:
            version = await conn.scalar(text("SHOW server_version"))
            _out("OK", f"connected, PostgreSQL {version}")

            schema_exists = bool(
                await conn.scalar(
                    text("SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = :s)"),
                    {"s": SCHEMA},
                )
            )
            can_create = bool(
                await conn.scalar(
                    text(
                        "SELECT has_database_privilege(current_user, current_database(), 'CREATE')"
                    )
                )
            )
            ext_installed = bool(
                await conn.scalar(
                    text("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist')")
                )
            )
            ext_available = bool(
                await conn.scalar(
                    text(
                        "SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'btree_gist')"
                    )
                )
            )

            if not schema_exists and not can_create:
                _out(
                    "FAIL", f"user lacks CREATE on this database (needed to create schema {SCHEMA})"
                )
                ok = False
            if not ext_installed:
                if not ext_available:
                    _out(
                        "FAIL", "extension btree_gist is not available (install postgresql-contrib)"
                    )
                    ok = False
                elif not can_create:
                    _out("FAIL", "btree_gist is not installed and the user cannot CREATE it")
                    ok = False
    except Exception as exc:
        _out("FAIL", f"cannot connect to the database: {exc}")
        ok = False
    finally:
        await engine.dispose()
    return ok


# ---------------------------------------------------------------------------
# verify
# ---------------------------------------------------------------------------
def _code_head() -> str:
    return ScriptDirectory.from_config(Config("alembic.ini")).get_current_head() or ""


async def _verify() -> bool:
    checks: list[tuple[bool, str]] = []

    async def scalar(conn, sql: str, **params):
        return await conn.scalar(text(sql), params)

    try:
        async with engine.connect() as conn:
            head = _code_head()
            try:
                current = await scalar(conn, f"SELECT version_num FROM {SCHEMA}.alembic_version")
            except Exception:
                current = None
                await conn.rollback()
            checks.append(
                (current == head, f"schema revision {current or 'MISSING'} (code head {head})")
            )

            if current is not None:
                checks.append(
                    (
                        bool(
                            await scalar(
                                conn,
                                "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname='btree_gist')",
                            )
                        ),
                        "extension btree_gist installed",
                    )
                )
                checks.append(
                    (
                        bool(
                            await scalar(
                                conn,
                                "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ix_segment_no_overlap')",
                            )
                        ),
                        "status-segment overlap constraint present",
                    )
                )
                for label, sql in (
                    (
                        f"built-in group id={BUILTIN_GROUP_ID}",
                        f'SELECT count(*) FROM {SCHEMA}."group" WHERE id = {BUILTIN_GROUP_ID}',
                    ),
                    (
                        "app_config singleton (id=1)",
                        f"SELECT count(*) FROM {SCHEMA}.app_config WHERE id = 1",
                    ),
                    (
                        "config_meta singleton (id=1)",
                        f"SELECT count(*) FROM {SCHEMA}.config_meta WHERE id = 1",
                    ),
                    ("system_settings populated", f"SELECT count(*) FROM {SCHEMA}.system_settings"),
                ):
                    n = int(await scalar(conn, sql) or 0)
                    checks.append((n > 0, f"{label} ({n})"))
    except Exception as exc:
        checks.append((False, f"database not reachable: {exc}"))
    finally:
        await engine.dispose()

    for passed, msg in checks:
        _out("OK" if passed else "FAIL", msg)
    ready = all(p for p, _ in checks)
    print("READY: database can run the application" if ready else "NOT READY", flush=True)
    return ready


# ---------------------------------------------------------------------------
# seed snapshot
# ---------------------------------------------------------------------------
async def _materialize_defaults() -> bool:
    from app.core.settings_provider import get_settings_provider

    try:
        async with AsyncSessionLocal() as session:
            created = await get_settings_provider().materialize_defaults_if_empty(session)
            await session.commit()
            _out("OK", "default settings inserted" if created else "settings already present")
            return True
    finally:
        await engine.dispose()


async def _seed_import(path: Path, mode: str) -> bool:
    from app.services.seed_snapshot import import_snapshot

    try:
        body = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(body, dict):
            raise TypeError("seed file must contain a JSON object")
        async with AsyncSessionLocal() as session:
            result = await import_snapshot(session, body, mode=mode)  # type: ignore[arg-type]
        _out(
            "OK",
            f"seed imported ({mode}): {result.get('keys')} settings keys, generation {result.get('generation')}",
        )
        return True
    except (ValueError, TypeError, OSError) as exc:
        _out("FAIL", f"seed import failed: {exc}")
        return False
    finally:
        await engine.dispose()


async def _seed_export(path: Path) -> bool:
    from app.services.seed_snapshot import export_snapshot

    try:
        async with AsyncSessionLocal() as session:
            snap = await export_snapshot(session)
        path.write_text(json.dumps(snap, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        _out("OK", f"seed snapshot written to {path}")
        return True
    except Exception as exc:
        _out("FAIL", f"seed export failed: {exc}")
        return False
    finally:
        await engine.dispose()


# ---------------------------------------------------------------------------
# commands
# ---------------------------------------------------------------------------
def cmd_init(args: argparse.Namespace) -> int:
    seed = Path(args.seed) if args.seed else None
    if seed is not None and not seed.is_file():
        _out("FAIL", f"seed file not found: {seed}")
        return 1

    if not asyncio.run(_preflight()):
        return 1

    # Alembic's async env.py owns its own event loop: it must run outside any loop.
    _out("....", "applying schema (alembic upgrade head)")
    if migrate.main() != 0:
        return 1
    _out("OK", "schema at head")

    if not asyncio.run(_materialize_defaults()):
        return 1
    if seed is not None and not asyncio.run(_seed_import(seed, args.seed_mode)):
        return 1
    return 0 if asyncio.run(_verify()) else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="db_admin", description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="create schema + required data, then verify")
    p_init.add_argument("--seed", help="seed snapshot JSON to import after the schema is ready")
    p_init.add_argument("--seed-mode", choices=SEED_MODES, default="merge")
    p_init.set_defaults(func=cmd_init)

    p_verify = sub.add_parser("verify", help="read-only readiness check")
    p_verify.set_defaults(func=lambda a: 0 if asyncio.run(_verify()) else 1)

    p_exp = sub.add_parser("seed-export", help="write settings + time_windows snapshot")
    p_exp.add_argument("file")
    p_exp.set_defaults(func=lambda a: 0 if asyncio.run(_seed_export(Path(a.file))) else 1)

    p_imp = sub.add_parser("seed-import", help="import a settings + time_windows snapshot")
    p_imp.add_argument("file")
    p_imp.add_argument("--mode", choices=SEED_MODES, default="merge")
    p_imp.set_defaults(func=lambda a: 0 if asyncio.run(_seed_import(Path(a.file), a.mode)) else 1)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
