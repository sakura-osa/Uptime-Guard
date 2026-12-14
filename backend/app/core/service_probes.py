"""Application-level health / reachability probes for the System Information Services tab.

Probes run from the API (app) process on the Compose network. They do not use the Docker socket
and do not prove that a browser on another host can reach published ports.
"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.core.env_provider import EnvProvider, get_env_provider
from app.core.logger import get_logger

log = get_logger(__name__)

DEFAULT_WEB_URL = "http://web/"
DEFAULT_TIMEOUT_SECONDS = 2.0


def _iso_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _item(
    *,
    id: str,
    role: str,
    status: str,
    health: str,
    reachability: str,
    latency_ms: float | int | None = None,
    detail_code: str | None = None,
    detail_params: dict[str, Any] | None = None,
    checked_at: str | None = None,
) -> dict[str, Any]:
    return {
        "id": id,
        "role": role,
        "status": status,
        "health": health,
        "reachability": reachability,
        "latency_ms": None if latency_ms is None else round(float(latency_ms), 2),
        "detail_code": detail_code,
        "detail_params": detail_params or {},
        "checked_at": checked_at or _iso_now(),
    }


def probe_app() -> dict[str, Any]:
    """The API process answering this request is alive."""
    return _item(
        id="app",
        role="api",
        status="ok",
        health="ok",
        reachability="not_applicable",
        latency_ms=0,
        detail_code="self_ok",
    )


def probe_db_from_overview(db: dict[str, Any]) -> dict[str, Any]:
    """Map the existing system_info database probe into a service row (no second query)."""
    connected = bool(db.get("connected"))
    latency = db.get("latency_ms")
    migration = db.get("migration") or {}
    state = migration.get("state")
    params: dict[str, Any] = {}
    if db.get("mode"):
        params["mode"] = db["mode"]
    if db.get("server_version"):
        params["server_version"] = db["server_version"]

    if not connected:
        if db.get("error"):
            params["error"] = db["error"]
        return _item(
            id="db",
            role="database",
            status="down",
            health="down",
            reachability="unreachable",
            latency_ms=latency,
            detail_code="db_disconnected",
            detail_params=params,
        )

    if state == "behind":
        return _item(
            id="db",
            role="database",
            status="degraded",
            health="degraded",
            reachability="reachable",
            latency_ms=latency,
            detail_code="db_migration_pending",
            detail_params={**params, "current": migration.get("current"), "head": migration.get("head")},
        )

    return _item(
        id="db",
        role="database",
        status="ok",
        health="ok",
        reachability="reachable",
        latency_ms=latency,
        detail_code="db_connected",
        detail_params=params,
    )


def probe_worker(backup_dir: Path) -> dict[str, Any]:
    """Data-management worker liveness via shared heartbeat file (no Docker API)."""
    from app.data_mgmt.tasks import worker_status

    st = worker_status(backup_dir)
    age: int | None = None
    if st.get("last_seen"):
        try:
            seen = datetime.strptime(st["last_seen"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
            age = max(0, int((datetime.now(UTC) - seen).total_seconds()))
        except (ValueError, TypeError):
            age = None

    params: dict[str, Any] = {}
    if age is not None:
        params["age_seconds"] = age
    if st.get("worker_id"):
        params["worker_id"] = st["worker_id"]
    if st.get("version"):
        params["version"] = st["version"]

    if st.get("alive"):
        return _item(
            id="dm-worker",
            role="data_management_worker",
            status="ok",
            health="ok",
            reachability="reachable",
            detail_code="worker_alive",
            detail_params=params,
        )

    if st.get("last_seen"):
        return _item(
            id="dm-worker",
            role="data_management_worker",
            status="down",
            health="down",
            reachability="unreachable",
            detail_code="worker_heartbeat_stale",
            detail_params=params,
        )

    return _item(
        id="dm-worker",
        role="data_management_worker",
        status="down",
        health="down",
        reachability="unreachable",
        detail_code="worker_heartbeat_missing",
        detail_params=params,
    )


async def probe_web(url: str, timeout: float) -> dict[str, Any]:
    """HTTP probe to the web service on the Compose network."""
    import aiohttp

    started = time.perf_counter()
    try:
        timeout_cfg = aiohttp.ClientTimeout(total=timeout)
        async with aiohttp.ClientSession(timeout=timeout_cfg) as session:
            async with session.get(url, allow_redirects=True) as resp:
                latency_ms = (time.perf_counter() - started) * 1000
                status = int(resp.status)
                # Consume body lightly so the connection can close cleanly.
                try:
                    await resp.read()
                except Exception:
                    pass
                if 200 <= status < 400:
                    return _item(
                        id="web",
                        role="web_ui",
                        status="ok",
                        health="ok",
                        reachability="reachable",
                        latency_ms=latency_ms,
                        detail_code="http_ok",
                        detail_params={"http_status": status},
                    )
                return _item(
                    id="web",
                    role="web_ui",
                    status="degraded",
                    health="degraded",
                    reachability="reachable",
                    latency_ms=latency_ms,
                    detail_code="http_bad_status",
                    detail_params={"http_status": status},
                )
    except asyncio.TimeoutError:
        return _item(
            id="web",
            role="web_ui",
            status="down",
            health="down",
            reachability="unreachable",
            detail_code="probe_timeout",
        )
    except aiohttp.ClientError:
        return _item(
            id="web",
            role="web_ui",
            status="down",
            health="down",
            reachability="unreachable",
            detail_code="http_unreachable",
        )
    except Exception as exc:
        log.debug("web probe failed: %s", exc)
        return _item(
            id="web",
            role="web_ui",
            status="unknown",
            health="unknown",
            reachability="unreachable",
            detail_code="probe_error",
        )


def services_issues(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Extra banner issues derived from service rows (avoid duplicating db_unreachable)."""
    issues: list[dict[str, Any]] = []
    for row in items:
        sid = row.get("id")
        if sid == "db":
            # overview already emits db_unreachable / migration_*
            continue
        if sid == "dm-worker" and row.get("status") == "down":
            code = row.get("detail_code") or "service_worker_down"
            params = dict(row.get("detail_params") or {})
            if code == "worker_heartbeat_stale":
                issues.append(
                    {"code": "service_worker_heartbeat_stale", "level": "warning", "params": params}
                )
            else:
                issues.append({"code": "service_worker_down", "level": "warning", "params": params})
        elif sid == "web" and row.get("status") in ("down", "unknown"):
            issues.append(
                {
                    "code": "service_web_unreachable",
                    "level": "warning",
                    "params": dict(row.get("detail_params") or {}),
                }
            )
        elif sid == "web" and row.get("status") == "degraded":
            issues.append(
                {
                    "code": "service_web_bad_status",
                    "level": "warning",
                    "params": dict(row.get("detail_params") or {}),
                }
            )
    return issues


async def collect_services(
    *,
    overview_database: dict[str, Any],
    env: EnvProvider | None = None,
) -> dict[str, Any] | None:
    """Build the ``services`` block for GET /api/v1/system, or None when disabled."""
    env = env or get_env_provider()
    if not env.get_bool("SYSTEM_SERVICES_ENABLED", True):
        return None

    timeout = max(0.2, float(env.get("SYSTEM_SERVICES_PROBE_TIMEOUT_SECONDS") or DEFAULT_TIMEOUT_SECONDS))
    web_url = str(env.get("SYSTEM_SERVICES_WEB_URL") or DEFAULT_WEB_URL).strip() or DEFAULT_WEB_URL
    backup_dir = Path(str(env.get("DATA_MGMT_BACKUP_DIR") or "/backups"))

    app_row = probe_app()
    db_row = probe_db_from_overview(overview_database)

    try:
        worker_row = await asyncio.to_thread(probe_worker, backup_dir)
    except Exception as exc:
        log.warning("worker probe failed: %s", exc)
        worker_row = _item(
            id="dm-worker",
            role="data_management_worker",
            status="unknown",
            health="unknown",
            reachability="unknown",
            detail_code="probe_error",
        )

    try:
        web_row = await asyncio.wait_for(probe_web(web_url, timeout), timeout=timeout + 0.5)
    except asyncio.TimeoutError:
        web_row = _item(
            id="web",
            role="web_ui",
            status="down",
            health="down",
            reachability="unreachable",
            detail_code="probe_timeout",
        )

    items = [app_row, worker_row, web_row, db_row]
    return {
        "generated_at": _iso_now(),
        "probe_from": "app",
        "items": items,
    }
