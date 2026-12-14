"""Single source of truth for the PostgreSQL connection URL.

Used by the application engine (app/db/database.py), the startup migration step
(app/db/migrate.py) and Alembic (alembic/env.py), so they can never point at
different databases.

DB_MODE selects where the database lives:

  external   a PostgreSQL you operate: PG_HOST / PG_PORT are required.
  container  the bundled `db` service: the host and port are fixed and
             PG_HOST / PG_PORT are IGNORED (they may stay in .env).

PG_DB / PG_USER / PG_PASS are always required (in container mode they are also the
credentials the bundled database is created with).

There are deliberately NO fallback values: a missing variable is a deployment
error and must stop the process, not silently connect somewhere else.

In container mode the bundled database is also published on the host so tools such as
pgAdmin can connect (compose passes DB_BIND_ADDRESS / DB_PUBLISH_PORT); the application
never uses that port itself, `database_access_notice` only reports it at startup.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import NamedTuple

from sqlalchemy.engine import URL

from app.core.env_provider import EnvProvider, get_env_provider

BUNDLED_DB_HOST = "db"  # compose service name; keep in sync with compose files
BUNDLED_DB_PORT = 5432
DB_MODES = ("external", "container")
LOOPBACK_ADDRESSES = ("127.0.0.1", "localhost", "::1", "[::1]")
WEAK_PASSWORDS = frozenset(
    {"admin", "password", "postgres", "change-me", "changeme", "root", "secret", "123456"}
)


class DatabaseTarget(NamedTuple):
    mode: str
    host: str
    port: int
    database: str
    user: str
    password: str


def resolve_database_target(env: EnvProvider | None = None) -> DatabaseTarget:
    env = env or get_env_provider()

    def value(name: str) -> str:
        return str(env.get(name) or "").strip()

    mode = (value("DB_MODE") or "external").lower()
    if mode not in DB_MODES:
        raise RuntimeError(f"DB_MODE must be one of {', '.join(DB_MODES)}, got {mode!r}")

    required = ["PG_DB", "PG_USER", "PG_PASS"]
    if mode == "external":
        required = ["PG_HOST", "PG_PORT", *required]
    missing = [name for name in required if not value(name)]
    if missing:
        raise RuntimeError(
            "Required environment variable(s) missing: "
            + ", ".join(missing)
            + f" (DB_MODE={mode}). See .env.example."
        )

    if mode == "container":
        host, port = BUNDLED_DB_HOST, BUNDLED_DB_PORT
    else:
        host = value("PG_HOST")
        raw_port = value("PG_PORT")
        try:
            port = int(raw_port)
        except ValueError:
            raise RuntimeError(f"PG_PORT must be an integer, got {raw_port!r}") from None

    return DatabaseTarget(
        mode=mode,
        host=host,
        port=port,
        database=value("PG_DB"),
        user=value("PG_USER"),
        password=env.require("PG_PASS"),
    )


def build_database_url() -> str:
    t = resolve_database_target()
    return URL.create(
        drivername="postgresql+asyncpg",
        username=t.user,
        password=t.password,
        host=t.host,
        port=t.port,
        database=t.database,
    ).render_as_string(hide_password=False)


def database_access_notice(
    target: DatabaseTarget, env: EnvProvider | Mapping[str, str] | None = None
) -> list[tuple[int, str]]:
    """Startup messages (log level, text) about reaching the bundled database from outside.

    Empty unless DB_MODE=container. Never contains the password.
    """
    if target.mode != "container":
        return []
    get = (env or get_env_provider()).get
    bind = str(get("DB_BIND_ADDRESS") or "").strip()
    port = str(get("DB_PUBLISH_PORT") or "").strip()

    msgs: list[tuple[int, str]] = [
        (
            logging.INFO,
            f"Bundled database {target.host}:{target.port} is used by the application "
            "over the Docker network (PG_HOST / PG_PORT are ignored in this mode).",
        )
    ]
    if not port:
        msgs.append(
            (
                logging.INFO,
                "Bundled database is not published on a host port; use `dbctl.sh psql` for ad-hoc access.",
            )
        )
        return msgs

    bind = bind or "127.0.0.1"
    msgs.append(
        (
            logging.INFO,
            f"Bundled database is published on host {bind}:{port} for external tools "
            f"(pgAdmin, psql): host=<this server>, port={port}, database={target.database}, "
            f"user={target.user}, password=PG_PASS.",
        )
    )
    if bind in LOOPBACK_ADDRESSES:
        msgs.append(
            (
                logging.INFO,
                "The published port accepts local connections only; from another machine use an SSH "
                f"tunnel (ssh -L {port}:127.0.0.1:{port} <server>) or set DB_BIND_ADDRESS=0.0.0.0 in .env.",
            )
        )
    else:
        msgs.append(
            (
                logging.WARNING,
                f"The bundled database accepts connections from the network on {bind}:{port}. "
                "Use a strong PG_PASS and restrict access (firewall); set DB_BIND_ADDRESS=127.0.0.1 "
                "to allow local connections only.",
            )
        )
        if len(target.password) < 8 or target.password.lower() in WEAK_PASSWORDS:
            msgs.append(
                (
                    logging.WARNING,
                    "PG_PASS is short or a well-known default while the database is reachable from "
                    "the network: change PG_PASS (and re-create the bundled database) before exposing it.",
                )
            )
    return msgs
