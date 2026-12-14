"""HTTP_STATUS — accept only configured status codes / ranges."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

import aiohttp

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.checks.criteria_util import (
    http_ignore_ssl_from_cfg,
    parse_criteria,
    status_code_ok,
)
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


@register_checker(CheckType.HTTP_STATUS.value)
class HttpStatusChecker(BaseChecker):
    """
    Probe URL and require response status to match criteria.

    criteria JSON examples:
      {"ok_codes": [200, 204]}
      {"ok_range": [200, 299]}
      criteria_type RESPONSE_CODE + criteria "200,201" also accepted via ok_codes list
    """

    STATE_DIR = alert_state_root() / "http_status_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        url = item.get("url")
        if not url:
            return CheckResult(triggered=False, status=Status.ABNORMAL, message="missing url")

        name = item.get("name") or url
        display = f"{name} : {url}"
        rules = parse_criteria(item)
        if "ok_codes" not in rules and "raw" in rules:
            parts = [p.strip() for p in str(rules["raw"]).split(",") if p.strip().isdigit()]
            if parts:
                rules = {"ok_codes": [int(p) for p in parts]}

        ignore_ssl = http_ignore_ssl_from_cfg(self.cfg)
        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        code = 0
        ok = False
        err = None
        elapsed_ms = None
        proxy = self.resolve_proxy(item)
        for attempt in range(1, self.RETRY_COUNT + 1):
            t0 = time.time()
            try:
                async with session.get(
                    url,
                    timeout=aiohttp.ClientTimeout(total=self.TIMEOUT),
                    allow_redirects=True,
                    ssl=False if ignore_ssl else None,
                    proxy=proxy,
                ) as resp:
                    code = resp.status
                    ok = status_code_ok(code, rules)
                    elapsed_ms = int((time.time() - t0) * 1000)
                    break
            except Exception as e:
                err = e
                code = 0
                elapsed_ms = None
                if attempt < self.RETRY_COUNT:
                    await asyncio.sleep(self.RETRY_DELAY)

        triggered = False
        title = None
        content = None

        if ok:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}HTTP {code} ok ({(elapsed_ms or 0) / 1000:.2f}s)"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nBack to acceptable status ({code})."
        else:
            status = Status.ABNORMAL
            detail = f"HTTP {code}" if code else f"error: {err!r}"
            msg = f"{mp.MSG_ABNORMAL}Status not accepted ({detail})"
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Status"
                content = f"{display}\n{msg}\nFail #{state['fail_count']}"
        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.HTTP_GET,
            str(code or ""),
            response_time_ms=elapsed_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="http_status",
            message=msg,
            data={
                "status_code": code,
                "response_time_ms": elapsed_ms,
                "fail_count": state["fail_count"],
                "title": title,
                "content": content,
            },
        )
