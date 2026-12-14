"""HTTP_HEADER — validate response headers against criteria rules."""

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


def _match_header(headers: dict, rule: dict) -> tuple[bool, str]:
    name = str(rule.get("name") or rule.get("header") or "").strip()
    if not name:
        return False, "rule missing header name"
    val = None
    for k, v in headers.items():
        if k.lower() == name.lower():
            val = v
            break
    if val is None:
        if rule.get("required", True):
            return False, f"missing header {name}"
        return True, f"{name} optional absent"

    if "equals" in rule and str(val) != str(rule["equals"]):
        return False, f"{name}={val!r} != {rule['equals']!r}"
    if "contains" in rule and str(rule["contains"]) not in str(val):
        return False, f"{name}={val!r} missing {rule['contains']!r}"
    if "regex" in rule:
        import re

        if not re.search(str(rule["regex"]), str(val)):
            return False, f"{name}={val!r} !~ {rule['regex']!r}"
    if "max" in rule:
        try:
            if float(val) > float(rule["max"]):
                return False, f"{name}={val} > max {rule['max']}"
        except (TypeError, ValueError):
            return False, f"{name}={val!r} not numeric for max"
    if "min" in rule:
        try:
            if float(val) < float(rule["min"]):
                return False, f"{name}={val} < min {rule['min']}"
        except (TypeError, ValueError):
            return False, f"{name}={val!r} not numeric for min"
    return True, f"{name} ok"


@register_checker(CheckType.HTTP_HEADER.value)
class HttpHeaderChecker(BaseChecker):
    """
    criteria:
      {"headers": [
         {"name": "Content-Type", "contains": "json"},
         {"name": "Age", "max": 3600}
      ]}
    """

    STATE_DIR = alert_state_root() / "http_header_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        url = item.get("url")
        if not url:
            return CheckResult(triggered=False, status=Status.ABNORMAL, message="missing url")

        name = item.get("name") or url
        display = f"{name} : {url}"
        rules = parse_criteria(item)
        header_rules = rules.get("headers") or rules.get("value") or []
        if isinstance(header_rules, dict):
            header_rules = [header_rules]
        if not header_rules and rules.get("name"):
            header_rules = [rules]

        ignore_ssl = http_ignore_ssl_from_cfg(self.cfg)
        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        hdrs = {}
        code = 0
        err = None
        try:
            async with session.get(
                url,
                timeout=aiohttp.ClientTimeout(total=self.TIMEOUT),
                allow_redirects=True,
                ssl=False if ignore_ssl else None,
                proxy=self.resolve_proxy(item),
            ) as resp:
                code = resp.status
                hdrs = {k: v for k, v in resp.headers.items()}
        except Exception as e:
            err = e

        response_time_ms = int((time.time() - start) * 1000) if err is None else None

        failures = []
        if err:
            failures.append(repr(err))
        else:
            for rule in header_rules:
                if not isinstance(rule, dict):
                    continue
                ok, detail = _match_header(hdrs, rule)
                if not ok:
                    failures.append(detail)

        triggered = False
        title = None
        content = None

        if not failures:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}Headers ok (HTTP {code})"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nHeaders ok."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}" + "; ".join(failures[:5])
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Header"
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
            event="http_header",
            message=msg,
            data={"status_code": code, "failures": failures, "title": title, "content": content},
        )
