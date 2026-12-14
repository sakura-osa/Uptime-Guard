"""PING — ICMP echo via system `ping` (hostname or IP).

url: hostname or IPv4/IPv6 address
criteria (JSON):
  {
    "packet_size": 56,   # bytes (-s), default 56
    "timeout": 2,        # per-ping timeout seconds (-W), default 2
    "count": 1           # echo requests (-c), default 1
  }
"""

from __future__ import annotations

import asyncio
import re
import shutil
import time
from pathlib import Path

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import parse_criteria
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


@register_checker(CheckType.PING.value)
class PingChecker(BaseChecker):
    STATE_DIR = alert_state_root() / "ping_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        host = (item.get("url") or "").strip()
        name = item.get("name") or host
        display = f"{name} : {host}"
        rules = parse_criteria(item)

        packet_size = int(rules.get("packet_size") or rules.get("size") or 56)
        timeout = float(rules.get("timeout") or 2)
        count = max(1, int(rules.get("count") or 1))

        if not host:
            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                message="ping: hostname/ip (url) is required",
            )

        ping_bin = shutil.which("ping")
        if not ping_bin:
            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                message=(
                    "ping: system ping binary not found "
                    "(image needs iputils-ping; rebuild backend image)"
                ),
            )

        # Linux: -c count, -W timeout (seconds), -s packet size
        cmd = [
            ping_bin,
            "-c",
            str(count),
            "-W",
            str(max(1, int(timeout))),
            "-s",
            str(max(0, packet_size)),
            host,
        ]

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        ok = False
        err = None
        rtt_ms = None
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout_b, stderr_b = await asyncio.wait_for(
                    proc.communicate(),
                    timeout=timeout * count + 5,
                )
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                raise TimeoutError(f"ping timed out after {timeout * count + 5}s")

            out = (stdout_b or b"").decode("utf-8", errors="replace")
            err_out = (stderr_b or b"").decode("utf-8", errors="replace")
            ok = proc.returncode == 0
            if not ok:
                err = err_out.strip() or out.strip() or f"exit {proc.returncode}"
            else:
                m = re.search(r"time[=<]([\d.]+)\s*ms", out)
                if m:
                    rtt_ms = float(m.group(1))
        except Exception as e:
            err = e
            ok = False

        elapsed_ms = int((time.time() - start) * 1000)
        response_time_ms = int(rtt_ms) if rtt_ms is not None else (elapsed_ms if ok else None)

        triggered = False
        title = None
        content = None

        if ok:
            status = Status.NORMAL
            latency_bit = f", {response_time_ms}ms" if response_time_ms is not None else ""
            msg = f"{mp.MSG_NORMAL}Ping {host} ok (size={packet_size}{latency_bit})"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nPing ok."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Ping {host} failed ({err!r})"
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Ping"
                content = f"{display}\n{msg}"

        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.REACHABILITY,
            host,
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="ping",
            message=msg,
            data={
                "host": host,
                "packet_size": packet_size,
                "response_time_ms": response_time_ms,
                "title": title,
                "content": content,
            },
        )
