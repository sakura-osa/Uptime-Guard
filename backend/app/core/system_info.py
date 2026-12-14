"""Read-only diagnostics behind GET /api/v1/system (the System Information page).

The report has two audiences and is split accordingly:

``overview``   what an operator / end user needs: is it healthy, what version, how long has it been
               running, is the database reachable and migrated, are checks actually running, where do
               data, backups and logs live, which ports are published.
``developer``  what a developer or a support engineer needs: build provenance (git), runtime and
               library versions, container facts, connection-pool state, proxy environment.

Rules this module keeps:

* Never return secrets: no passwords, no connection URL, no raw environment. Proxy URLs are returned
  with credentials stripped.
* Every probe is independent. A failing optional query (for example ``data_directory`` needs
  superuser rights) must not turn a working database into "disconnected"; each runs in a SAVEPOINT.
* The whole database probe is bounded by a timeout, so an unreachable database cannot hang the page
  for the length of the connection pool timeout.
* ``issues`` are machine-readable (code + params). The UI owns the wording, so they are translated.
"""

from __future__ import annotations

import asyncio
import os
import platform
import socket
import sys
import time
from datetime import UTC, datetime
from functools import lru_cache
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as package_version
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from sqlalchemy import text

from app.core.build_info import clean, resolve_build_info
from app.core.env_provider import EnvProvider, get_env_provider

SCHEMA_VERSION = 2
APP_SCHEMA = "uptime_monitor"  # also the Alembic version-table schema (alembic/env.py)
DB_PROBE_TIMEOUT_SECONDS = 5.0
LOOPBACK = {"127.0.0.1", "localhost", "::1", "[::1]"}

_STARTED_AT = time.time()
_STARTED_MONOTONIC = time.monotonic()

PACKAGES = (
    "fastapi",
    "starlette",
    "uvicorn",
    "pydantic",
    "sqlalchemy",
    "asyncpg",
    "alembic",
    "aiohttp",
    "requests",
    "apprise",
)


# ---------------------------------------------------------------------------
# small helpers (pure, unit-tested)
# ---------------------------------------------------------------------------
def iso_utc(ts: float | datetime | None) -> str | None:
    if ts is None:
        return None
    dt = ts if isinstance(ts, datetime) else datetime.fromtimestamp(ts, UTC)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def redact_url(value: str | None) -> str | None:
    """Return a proxy URL without credentials (user:pass@host -> ***@host)."""
    raw = clean(value)
    if not raw:
        return None
    try:
        parts = urlsplit(raw if "://" in raw else f"//{raw}")
    except ValueError:
        return "(unparseable)"
    if "@" in parts.netloc:
        parts = parts._replace(netloc="***@" + parts.netloc.rsplit("@", 1)[1])
    return urlunsplit(parts).lstrip("/") if "://" not in raw else urlunsplit(parts)


def package_versions() -> dict[str, str | None]:
    out: dict[str, str | None] = {}
    for name in PACKAGES:
        try:
            out[name] = package_version(name)
        except PackageNotFoundError:
            out[name] = None
    return out


@lru_cache(maxsize=1)
def in_container() -> bool:
    if Path("/.dockerenv").exists():
        return True
    try:
        marker = Path("/proc/1/cgroup").read_text(errors="ignore")
    except OSError:
        return False
    return any(word in marker for word in ("docker", "kubepods", "containerd", "libpod"))


@lru_cache(maxsize=1)
def alembic_heads() -> tuple[str, ...]:
    """Head revision(s) shipped with this build; () when the migration scripts are unavailable."""
    try:
        from alembic.config import Config
        from alembic.script import ScriptDirectory

        root = Path(__file__).resolve().parents[2]
        cfg = Config(str(root / "alembic.ini"))
        cfg.set_main_option("script_location", str(root / "alembic"))
        return tuple(ScriptDirectory.from_config(cfg).get_heads())
    except Exception:
        return ()


def migration_state(
    current: str | None, table_present: bool, heads: tuple[str, ...], known: bool
) -> str:
    """up_to_date | behind | ahead | not_initialised | unknown

    ``known`` says whether ``current`` is a revision this build ships; an unknown revision means the
    database was migrated by a newer version of the application.
    """
    if not table_present:
        return "not_initialised"
    if not heads or not current:
        return "unknown"
    if current in heads:
        return "up_to_date"
    return "behind" if known else "ahead"


def _revision_known(revision: str | None) -> bool:
    if not revision:
        return False
    try:
        from alembic.config import Config
        from alembic.script import ScriptDirectory

        root = Path(__file__).resolve().parents[2]
        cfg = Config(str(root / "alembic.ini"))
        cfg.set_main_option("script_location", str(root / "alembic"))
        return ScriptDirectory.from_config(cfg).get_revision(revision) is not None
    except Exception:
        return False


# ---------------------------------------------------------------------------
# database probe
# ---------------------------------------------------------------------------
_OPTIONAL_QUERIES: dict[str, str] = {
    "migration_revision": f"SELECT version_num FROM {APP_SCHEMA}.alembic_version LIMIT 1",
    "size_bytes": "SELECT pg_database_size(current_database())",
    "data_directory": "SELECT current_setting('data_directory', true)",
    "last_check_at": f"SELECT max(check_time) FROM {APP_SCHEMA}.history",
}

_INVENTORY_SQL = (
    "SELECT count(*) AS total, "
    "count(*) FILTER (WHERE enabled) AS active, "
    "count(*) FILTER (WHERE enabled AND check_enabled) AS checking, "
    "count(*) FILTER (WHERE enabled AND notify_enabled) AS notifying "
    f"FROM {APP_SCHEMA}.entity"
)
_GROUPS_SQL = f'SELECT count(*) AS total, count(*) FILTER (WHERE is_enabled) AS active FROM {APP_SCHEMA}."group"'


async def _optional(session: Any, sql: str) -> Any:
    """Run one best-effort query in a SAVEPOINT so a failure cannot poison the transaction."""
    try:
        async with session.begin_nested():
            return (await session.execute(text(sql))).scalar()
    except Exception:
        return None


async def _optional_row(session: Any, sql: str) -> dict[str, Any] | None:
    try:
        async with session.begin_nested():
            row = (await session.execute(text(sql))).mappings().first()
            return dict(row) if row else None
    except Exception:
        return None


async def probe_database(
    session_factory: Any, *, timeout: float = DB_PROBE_TIMEOUT_SECONDS
) -> dict[str, Any]:
    result: dict[str, Any] = {"connected": False}

    async def run() -> None:
        async with session_factory() as session:
            started = time.perf_counter()
            row = (
                (
                    await session.execute(
                        text(
                            "SELECT current_database() AS database, current_user AS db_user, "
                            "current_setting('server_version') AS server_version, "
                            "current_setting('TimeZone') AS timezone"
                        )
                    )
                )
                .mappings()
                .one()
            )
            result.update(
                connected=True,
                latency_ms=round((time.perf_counter() - started) * 1000, 1),
                database=row["database"],
                db_user=row["db_user"],
                server_version=row["server_version"],
                server_timezone=row["timezone"],
            )
            for key, sql in _OPTIONAL_QUERIES.items():
                result[key] = await _optional(session, sql)
            result["inventory"] = await _optional_row(session, _INVENTORY_SQL)
            result["groups"] = await _optional_row(session, _GROUPS_SQL)

    try:
        await asyncio.wait_for(run(), timeout=timeout)
    except TimeoutError:
        result["connected"] = result.get("connected", False)
        result["error"] = "TimeoutError"
    except Exception as exc:  # diagnostics must render even when the database is down
        result["error"] = type(exc).__name__
    return result


# ---------------------------------------------------------------------------
# issues (machine readable; the UI translates them)
# ---------------------------------------------------------------------------
def evaluate_issues(overview: dict[str, Any], build: dict[str, Any]) -> list[dict[str, Any]]:
    """``build`` is the developer.build block (needs image_info_status, version_source, overrides)."""
    issues: list[dict[str, Any]] = []

    def add(code: str, level: str, **params: Any) -> None:
        issues.append({"code": code, "level": level, "params": params})

    db = overview["database"]
    mon = overview["monitoring"]

    if not db["connected"]:
        add("db_unreachable", "error", error=db.get("error"))
    else:
        state = db["migration"]["state"]
        if state == "behind":
            add(
                "migration_behind",
                "error",
                current=db["migration"]["current"],
                head=db["migration"]["head"],
            )
        elif state == "ahead":
            add(
                "migration_ahead",
                "warning",
                current=db["migration"]["current"],
                head=db["migration"]["head"],
            )
        elif state == "not_initialised":
            add("migration_not_initialised", "warning")

    for item in build.get("overrides", []):
        add(
            "version_override",
            "warning",
            field=item["field"],
            environment=item["environment"],
            image=item["image"],
        )

    age, interval = mon.get("last_check_age_seconds"), mon.get("check_interval_seconds") or 120
    checking = mon.get("targets_checking") or 0
    if db["connected"] and checking and age is not None and age > max(3 * float(interval), 600):
        add("no_recent_checks", "warning", age_seconds=int(age), interval_seconds=interval)
    if db["connected"] and checking and age is None:
        add("no_checks_recorded", "info")
    if db["connected"] and mon.get("targets_total") == 0:
        add("no_targets", "info")

    if mon.get("maintenance_active"):
        add("maintenance_active", "info")
    if mon.get("dnd_active"):
        add("dnd_active", "info")

    if build.get("image_info_status") != "ok" and build.get("version_source") == "default":
        add("build_info_missing", "info")
    return issues


def overall_level(issues: list[dict[str, Any]]) -> str:
    levels = {i["level"] for i in issues}
    return "error" if "error" in levels else "warning" if "warning" in levels else "ok"


# ---------------------------------------------------------------------------
# collection
# ---------------------------------------------------------------------------
def _schedule_state() -> tuple[bool | None, bool | None, Any]:
    try:
        from app.core.runtime_settings import get_runtime_settings
        from app.core.scheduler import is_in_period
        from app.enums.status_type import Status

        return (
            is_in_period(Status.MAINTENANCE),
            is_in_period(Status.DND),
            get_runtime_settings().get("interval", 120),
        )
    except Exception:
        return None, None, None


def _retention() -> dict[str, int | None]:
    try:
        from app.tasks.stat_cleanup import CLEANUP_CONFIG

        out = {name: cfg["max_age_days"] for name, cfg in CLEANUP_CONFIG.items()}
    except Exception:
        out = {}
    try:
        from app.tasks.history_cleanup import TARGET_HISTORY_RETAIN_HOURS as history_hours
    except Exception:
        history_hours = None
    return {"history_hours": history_hours, **{f"{k}_days": v for k, v in out.items()}}


def _config_generation() -> int | None:
    try:
        from app.core.settings_provider import get_settings_provider

        return get_settings_provider().generation
    except Exception:
        return None


def _pool_state(engine: Any) -> dict[str, Any]:
    pool = getattr(engine, "pool", None)
    state: dict[str, Any] = {}
    for key in ("size", "checkedout", "overflow"):
        fn = getattr(pool, key, None)
        try:
            state[key] = fn() if callable(fn) else None
        except Exception:
            state[key] = None
    # SQLAlchemy reports overflow as -pool_size when idle; "connections beyond the pool" is never negative
    if isinstance(state.get("overflow"), int):
        state["overflow"] = max(0, state["overflow"])
    return state


def _to_timestamp(value: Any) -> float | None:
    if not isinstance(value, datetime):
        return None
    return (value if value.tzinfo else value.replace(tzinfo=UTC)).timestamp()


def _int_or_none(value: Any) -> int | None:
    try:
        return None if value is None else int(value)
    except (TypeError, ValueError):
        return None


async def collect_system_info(
    *,
    session_factory: Any,
    engine: Any,
    target: Any,
    env: EnvProvider | None = None,
    detail: str | None = None,
) -> dict[str, Any]:
    """Assemble the report. ``detail`` = standard | minimal (minimal omits the developer section)."""
    e = env or get_env_provider()
    detail = (detail or clean(e.get("SYSTEM_INFO_DETAIL")) or "standard").lower()
    build = resolve_build_info(e)
    now = time.time()

    db = await probe_database(session_factory)
    heads = alembic_heads()
    current = clean(db.get("migration_revision"))
    migration = {
        "current": current or None,
        "head": ", ".join(heads) or None,
        "state": migration_state(
            current or None,
            table_present=bool(current),
            heads=heads,
            known=_revision_known(current) if current else False,
        )
        if db.get("connected")
        else "unknown",
    }

    inventory = db.get("inventory") or {}
    groups = db.get("groups") or {}
    last_check_ts = _to_timestamp(db.get("last_check_at"))
    maintenance, dnd, interval = _schedule_state()
    mode = target.mode
    published_bind = clean(e.get("DB_BIND_ADDRESS")) if mode == "container" else None

    try:
        utc_offset = datetime.now().astimezone().strftime("%z")
    except Exception:
        utc_offset = None

    overview = {
        "application": {
            "name": "Uptime Guard",
            "version": build["version"],
            "version_source": build["version_source"],
            "build_time": build["build_time"] or None,
            "production_mode": clean(e.get("PRODUCTION_MODE")) or "production",
            "started_at": iso_utc(_STARTED_AT),
            "uptime_seconds": max(0, int(time.monotonic() - _STARTED_MONOTONIC)),
            "server_time": iso_utc(now),
            "timezone": clean(e.get("TZ")) or time.tzname[0],
            "utc_offset": utc_offset,
            "config_generation": _config_generation(),
        },
        "monitoring": {
            "targets_total": _int_or_none(inventory.get("total")),
            "targets_active": _int_or_none(inventory.get("active")),
            "targets_checking": _int_or_none(inventory.get("checking")),
            "targets_notifying": _int_or_none(inventory.get("notifying")),
            "groups_total": _int_or_none(groups.get("total")),
            "groups_active": _int_or_none(groups.get("active")),
            "last_check_at": iso_utc(last_check_ts),
            "last_check_age_seconds": None
            if last_check_ts is None
            else max(0, int(now - last_check_ts)),
            "check_interval_seconds": interval,
            "maintenance_active": maintenance,
            "dnd_active": dnd,
            "retention": _retention(),
        },
        "database": {
            "mode": mode,
            "host": target.host,
            "port": target.port,
            "name": target.database,
            "connected": bool(db.get("connected")),
            "latency_ms": db.get("latency_ms"),
            "server_version": db.get("server_version"),
            "size_bytes": _int_or_none(db.get("size_bytes")),
            "schema": APP_SCHEMA,
            "migration": migration,
            "error": db.get("error"),
        },
        "storage": {
            # host-side locations (what the operator edits in .env); container paths are developer info
            "database_data_dir_host": (clean(e.get("DB_DATA_DIR")) or None)
            if mode == "container"
            else None,
            "backup_dir_host": clean(e.get("DB_BACKUP_DIR")) or None,
            "log_dir_container": _log_setting("LOG_DIR"),
            "log_file": _log_setting("LOG_FILE"),
            "log_to_file": _log_setting("LOG_ENABLE_FILE"),
        },
        "network": {
            "api_port": clean(e.get("API_PORT")) or None,
            "web_port": clean(e.get("WEB_PORT")) or None,
            "database_published": (
                {
                    "bind": published_bind,
                    "port": clean(e.get("DB_PUBLISH_PORT")) or None,
                    "network_reachable": bool(published_bind) and published_bind not in LOOPBACK,
                }
                if mode == "container"
                else None
            ),
        },
    }

    developer = {
        "build": {
            "git_branch": build["git_branch"] or None,
            "git_commit": build["git_commit"] or None,
            "git_tag": build["git_tag"] or None,
            "git_dirty": build["git_dirty"],
            "i18n_check": build["i18n_check"] or None,
            "image_version": build["image"]["version"] or None,
            "image_build_time": build["image"]["build_time"] or None,
            "image_info_status": build["image_info_status"],
            "version_source": build["version_source"],
            "build_time_source": build["build_time_source"],
            "overrides": build["overrides"],
        },
        "runtime": {
            "python": platform.python_version(),
            "implementation": platform.python_implementation(),
            "os": platform.platform(),
            "architecture": platform.machine(),
            "hostname": socket.gethostname(),
            "pid": os.getpid(),
            "uid": os.getuid() if hasattr(os, "getuid") else None,
            "in_container": in_container(),
            "executable": sys.executable,
        },
        "packages": package_versions(),
        "database": {
            "driver": engine.url.drivername,
            "user": target.user,
            "server_timezone": db.get("server_timezone"),
            "data_directory_container": db.get("data_directory") if mode == "container" else None,
            "pool": {
                **_pool_state(engine),
                "configured_size": e.get_int("DB_ENGINE_POOL_SIZE", 10),
            },
        },
        "environment": {
            "proxy": {
                "http": redact_url(e.get("HTTP_PROXY")),
                "https": redact_url(e.get("HTTPS_PROXY")),
                "no_proxy": clean(e.get("NO_PROXY")) or None,
            },
            "system_info_detail": detail,
        },
    }

    report: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": iso_utc(now),
        "overview": overview,
        "developer": developer,
    }

    # Services tab: application-level probes (no Docker socket). Best-effort; failures must not
    # prevent the rest of the system report from being returned.
    services_block: dict[str, Any] | None = None
    try:
        from app.core.service_probes import collect_services, services_issues

        services_block = await collect_services(overview_database=overview["database"], env=e)
        report["services"] = services_block
        issues = evaluate_issues(overview, developer["build"])
        if services_block and services_block.get("items"):
            issues = issues + services_issues(services_block["items"])
    except Exception:
        report["services"] = None
        issues = evaluate_issues(overview, developer["build"])
    report["status"] = {"level": overall_level(issues), "issues": issues}

    if detail == "minimal":
        report["developer"] = None
        for key in ("log_dir_container", "database_data_dir_host", "backup_dir_host"):
            overview["storage"][key] = None
        overview["database"]["host"] = None
    return report


def _log_setting(name: str) -> Any:
    try:
        from app.core import logging_config

        value = getattr(logging_config, name, None)
        if name == "LOG_DIR" and value:
            return str(
                Path(str(value)).resolve()
            )  # "logs" is relative to the working directory; show where it really is
        return str(value) if isinstance(value, Path) else value
    except Exception:
        return None
