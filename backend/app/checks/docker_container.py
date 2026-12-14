"""DOCKER — inspect a container on a configured Docker host.

url: container name or id
criteria (JSON):
  {
    "docker_host_id": "<id from checkers.docker_hosts>",
    "expect_running": true   # default true — require State.Running
  }

Docker hosts live in settings checkers.docker_hosts (see settings_defaults):
  {
    "id": "local",
    "name": "Local",
    "connection_type": "socket" | "tcp",
    "endpoint": "/var/run/docker.sock" | "http://192.0.2.1:2375",
    "enabled": true
  }
"""

from __future__ import annotations

import time
from pathlib import Path
from urllib.parse import quote

import aiohttp

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import parse_criteria
from app.core.models.check_result import CheckResult
from app.core.runtime_settings import get_runtime_settings
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


def _docker_hosts() -> list[dict]:
    cfg = get_runtime_settings()
    raw = cfg.get("checkers.docker_hosts") or cfg.get("checkers", {}).get("docker_hosts") or []
    if not isinstance(raw, list):
        return []
    return [h for h in raw if isinstance(h, dict)]


def resolve_docker_host(host_id: str | None) -> dict | None:
    hosts = _docker_hosts()
    if host_id:
        for h in hosts:
            if str(h.get("id")) == str(host_id) and h.get("enabled", True) is not False:
                return h
    for h in hosts:
        if h.get("enabled", True) is not False:
            return h
    return None


async def docker_api_request(
    host: dict,
    path: str,
    *,
    timeout: float = 10.0,
) -> tuple[int, dict | str]:
    """GET Docker Engine API path. Returns (status_code, json_or_text)."""
    conn_type = str(host.get("connection_type") or "socket").lower().strip()
    endpoint = str(host.get("endpoint") or "").strip()
    to = aiohttp.ClientTimeout(total=timeout)

    if conn_type == "socket":
        import os

        sock = endpoint or "/var/run/docker.sock"
        if not os.path.exists(sock):
            raise FileNotFoundError(
                f"docker socket not found at {sock!r} — mount host "
                "/var/run/docker.sock into the container (see compose volumes) "
                "or use connection_type=tcp/http with a reachable Engine API"
            )
        connector = aiohttp.UnixConnector(path=sock)
        base = "http://docker"
        try:
            async with aiohttp.ClientSession(connector=connector, timeout=to) as session:
                async with session.get(f"{base}{path}") as resp:
                    try:
                        body = await resp.json(content_type=None)
                    except Exception:
                        body = await resp.text()
                    return resp.status, body
        except PermissionError as e:
            raise PermissionError(
                f"cannot access docker socket {sock!r}: {e} — check mount and permissions"
            ) from e
        finally:
            await connector.close()
    else:
        base = endpoint.rstrip("/")
        if not base.startswith("http"):
            base = f"http://{base}"
        async with aiohttp.ClientSession(timeout=to) as session:
            async with session.get(f"{base}{path}") as resp:
                try:
                    body = await resp.json(content_type=None)
                except Exception:
                    body = await resp.text()
                return resp.status, body


@register_checker(CheckType.DOCKER.value)
class DockerContainerChecker(BaseChecker):
    STATE_DIR = alert_state_root() / "docker_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        container = (item.get("url") or "").strip()
        name = item.get("name") or container
        display = f"{name} : {container}"
        rules = parse_criteria(item)
        host_id = rules.get("docker_host_id") or rules.get("host_id")
        expect_running = rules.get("expect_running", True)
        if isinstance(expect_running, str):
            expect_running = expect_running.strip().lower() not in ("0", "false", "no")

        if not container:
            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                message="docker: container name/id (url) is required",
            )

        host = resolve_docker_host(str(host_id) if host_id else None)
        if not host:
            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                message="docker: no enabled docker host configured (Settings → Checkers → Docker hosts). For socket hosts, also mount /var/run/docker.sock into the app container.",
            )

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        ok = False
        err = None
        state_status = None
        running = None
        try:
            path = f"/containers/{quote(container, safe='')}/json"
            code, body = await docker_api_request(host, path, timeout=float(rules.get("timeout") or 10))
            if code == 404:
                err = f"container not found: {container}"
            elif code >= 400:
                err = f"docker API HTTP {code}: {body!r}"
            elif not isinstance(body, dict):
                err = f"unexpected response: {body!r}"
            else:
                st = body.get("State") or {}
                running = bool(st.get("Running"))
                state_status = st.get("Status") or ("running" if running else "stopped")
                ok = running if expect_running else True
                if expect_running and not running:
                    err = f"container state={state_status}"
        except Exception as e:
            err = e
            ok = False
            es = str(e)
            if "Connect call failed" in es or "Connection refused" in es:
                ep = host.get("endpoint") or ""
                err = (
                    f"{e}; cannot reach Docker API at {ep!r}. "
                    "On the target host, expose the Engine API "
                    "(e.g. tcp://<docker-host>:2375) and allow this network; "
                    "verify: curl -s http://<host>:2375/version"
                )

        elapsed_ms = int((time.time() - start) * 1000)
        response_time_ms = elapsed_ms if ok else None

        triggered = False
        title = None
        content = None
        host_label = host.get("name") or host.get("id") or "docker"

        if ok:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}Docker {container} on {host_label} {state_status or 'ok'} ({elapsed_ms}ms)"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nContainer ok on {host_label}."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Docker {container} on {host_label} failed ({err!r})"
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Docker"
                content = f"{display}\n{msg}"

        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.REACHABILITY,
            container,
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="docker",
            message=msg,
            data={
                "container": container,
                "docker_host": host_label,
                "running": running,
                "response_time_ms": response_time_ms,
                "title": title,
                "content": content,
            },
        )
