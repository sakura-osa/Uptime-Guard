"""DNS — resolve hostname and optionally match expected addresses."""

from __future__ import annotations

import asyncio
import socket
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


@register_checker(CheckType.DNS.value)
class DnsChecker(BaseChecker):
    """
    url: hostname or URL (hostname extracted)
    criteria:
      {"record": "A", "expect": ["1.2.3.4", "5.6.7.8"]}
      expect empty → any successful resolution is OK
    """

    STATE_DIR = alert_state_root() / "dns_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        url = item.get("url") or ""
        name = item.get("name") or url
        display = f"{name} : {url}"
        rules = parse_criteria(item)
        expect = rules.get("expect") or rules.get("expected") or rules.get("value") or []
        if isinstance(expect, str):
            expect = [e.strip() for e in expect.split(",") if e.strip()]
        record = str(rules.get("record") or "A").upper()

        try:
            host, _ = parse_host_port(url if "://" in url else f"https://{url}", 443)
        except Exception:
            host = url.strip().split("/")[0].split(":")[0]

        if not host:
            return CheckResult(triggered=False, status=Status.ABNORMAL, message="missing host")

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        family = socket.AF_INET if record in ("A", "ANY") else socket.AF_INET6
        if record == "AAAA":
            family = socket.AF_INET6
        elif record == "A":
            family = socket.AF_INET
        else:
            family = 0  # AF_UNSPEC

        resolved = False
        try:
            infos = await asyncio.to_thread(
                socket.getaddrinfo, host, None, family, socket.SOCK_STREAM
            )
            resolved = True
            addrs = sorted({info[4][0] for info in infos})
            if expect:
                expect_set = set(expect)
                ok = bool(expect_set & set(addrs))
                if not ok:
                    msg = (
                        f"{mp.MSG_ABNORMAL}DNS {host} → {addrs}; expected one of {list(expect_set)}"
                    )
                    status = Status.ABNORMAL
                else:
                    msg = f"{mp.MSG_NORMAL}DNS {host} → {addrs} (matched expect)"
                    status = Status.NORMAL
            else:
                ok = bool(addrs)
                status = Status.NORMAL if ok else Status.ABNORMAL
                msg = (
                    f"{mp.MSG_NORMAL}DNS {host} → {addrs}"
                    if ok
                    else f"{mp.MSG_ABNORMAL}DNS {host} resolved empty"
                )
        except Exception as e:
            ok = False
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}DNS {host} failed: {e!r}"
            addrs = []

        response_time_ms = int((time.time() - start) * 1000) if resolved else None

        triggered = False
        title = None
        content = None

        if ok:
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nDNS OK."
        else:
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - DNS"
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
            event="dns",
            message=msg,
            data={"host": host, "addrs": addrs, "title": title, "content": content},
        )
