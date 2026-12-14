"""REDIS — connect via URL and PING.

url: Redis connection URI
  e.g. redis://:password@host:6379/0
  or rediss://... for TLS
criteria (JSON):
  {
    "timeout": 5   # seconds
  }
"""

from __future__ import annotations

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


@register_checker(CheckType.REDIS.value)
class RedisChecker(BaseChecker):
    STATE_DIR = alert_state_root() / "redis_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        url = (item.get("url") or "").strip()
        name = item.get("name") or "redis"
        display = f"{name}"
        rules = parse_criteria(item)
        timeout = float(rules.get("timeout") or 5)

        if not url:
            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                message="redis: connection string (url) is required",
            )

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        ok = False
        err = None
        try:
            try:
                import redis.asyncio as redis_async
            except ImportError as ie:
                raise RuntimeError(
                    "redis package not installed — add redis>=5 to requirements and rebuild the backend image"
                ) from ie

            kwargs = dict(
                socket_connect_timeout=timeout,
                socket_timeout=timeout,
                protocol=2,
            )
            try:
                client = redis_async.from_url(url, **kwargs)
            except TypeError:
                kwargs.pop("protocol", None)
                client = redis_async.from_url(url, **kwargs)
            try:
                pong = await client.ping()
                ok = bool(pong)
                if not ok:
                    err = "PING returned false"
            finally:
                await client.aclose()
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
            msg = f"{mp.MSG_NORMAL}Redis PING ok ({elapsed_ms}ms)"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nPING ok."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Redis failed ({err!r})"
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Redis"
                content = f"{display}\n{msg}"

        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.REACHABILITY,
            "redis",
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="redis",
            message=msg,
            data={
                "response_time_ms": response_time_ms,
                "title": title,
                "content": content,
            },
        )
