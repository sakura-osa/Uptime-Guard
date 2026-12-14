"""HTTP_LATENCY — ABNORMAL when response time exceeds max_ms."""

from __future__ import annotations

import time
from pathlib import Path

import aiohttp

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import http_ignore_ssl_from_cfg, parse_criteria
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


@register_checker(CheckType.HTTP_LATENCY.value)
class HttpLatencyChecker(BaseChecker):
    """
    criteria:
      {"max_ms": 500}
      or criteria_type LATENCY + criteria "500"
    """

    STATE_DIR = alert_state_root() / "http_latency_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        url = item.get("url")
        if not url:
            return CheckResult(triggered=False, status=Status.ABNORMAL, message="missing url")

        name = item.get("name") or url
        display = f"{name} : {url}"
        rules = parse_criteria(item)
        max_ms = rules.get("max_ms") or rules.get("threshold_ms") or rules.get("value")
        if max_ms is None and rules.get("raw"):
            try:
                max_ms = int(str(rules["raw"]).strip())
            except ValueError:
                max_ms = 1000
        try:
            max_ms = int(max_ms) if max_ms is not None else 1000
        except (TypeError, ValueError):
            max_ms = 1000

        ignore_ssl = http_ignore_ssl_from_cfg(self.cfg)
        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()
        proxy = self.resolve_proxy(item)

        async def _probe(attempt):
            t0 = time.time()
            try:
                async with session.get(
                    url,
                    timeout=aiohttp.ClientTimeout(total=self.TIMEOUT),
                    allow_redirects=True,
                    ssl=False if ignore_ssl else None,
                    proxy=proxy,
                ) as resp:
                    resp_code = resp.status
                    await resp.read()
                return True, (resp_code, int((time.time() - t0) * 1000), None)
            except Exception as e:
                return False, (0, int((time.time() - t0) * 1000), e)

        (fetched, (code, elapsed_ms, err)), _attempt = await self.run_with_retry(_probe)
        response_time_ms = elapsed_ms if fetched else None

        if not fetched:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Request failed ({err!r})"
            ok = False
        elif elapsed_ms > max_ms:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Latency {elapsed_ms}ms > {max_ms}ms (HTTP {code})"
            ok = False
        else:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}Latency {elapsed_ms}ms ≤ {max_ms}ms (HTTP {code})"
            ok = True

        triggered = False
        title = None
        content = None

        if ok:
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nLatency back within {max_ms}ms."
        else:
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Latency"
                content = f"{display}\n{msg}"

        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.HTTP_GET,
            None,
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="http_latency",
            message=msg,
            data={
                "status_code": code,
                "response_time_ms": response_time_ms,
                "max_ms": max_ms,
                "title": title,
                "content": content,
            },
        )
