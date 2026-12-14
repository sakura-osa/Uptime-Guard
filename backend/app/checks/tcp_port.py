"""TCP_PORT — open TCP connection to host:port."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import parse_criteria, parse_host_port
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


@register_checker(CheckType.TCP_PORT.value)
class TcpPortChecker(BaseChecker):
    """
    url: host:port | tcp://host:port | http(s)://host:port (port from URL)
    criteria: {"timeout": 5}  # seconds
    """

    STATE_DIR = alert_state_root() / "tcp_port_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        # session unused — TCP only
        url = item.get("url") or ""
        name = item.get("name") or url
        display = f"{name} : {url}"
        rules = parse_criteria(item)
        timeout = float(rules.get("timeout") or rules.get("value") or 5)

        try:
            host, port = parse_host_port(url, default_port=int(rules.get("port") or 80))
        except Exception as e:
            return CheckResult(triggered=False, status=Status.ABNORMAL, message=f"bad url: {e}")

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        err = None
        try:
            conn = asyncio.open_connection(host, port)
            reader, writer = await asyncio.wait_for(conn, timeout=timeout)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            ok = True
        except Exception as e:
            err = e
            ok = False

        elapsed_ms = int((time.time() - start) * 1000)
        response_time_ms = elapsed_ms if ok else None

        triggered = False
        title = None
        content = None

        if ok:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}TCP {host}:{port} open ({elapsed_ms}ms)"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nPort open."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}TCP {host}:{port} failed ({err!r})"
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - TCP"
                content = f"{display}\n{msg}"

        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.REACHABILITY,
            f"{host}:{port}",
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="tcp_port",
            message=msg,
            data={
                "host": host,
                "port": port,
                "response_time_ms": response_time_ms,
                "title": title,
                "content": content,
            },
        )
