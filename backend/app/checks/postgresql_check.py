"""POSTGRESQL — connect with a DSN and run an optional query.

url: PostgreSQL connection URI
  e.g. postgresql://user:REDACTED@host:5432/dbname
criteria (JSON):
  {
    "query": "SELECT 1",   # default SELECT 1
    "timeout": 5           # seconds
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


@register_checker(CheckType.POSTGRESQL.value)
class PostgreSQLChecker(BaseChecker):
    STATE_DIR = alert_state_root() / "postgresql_check"

    async def check(self, session, item, in_dnd=False, in_maintenance=False):
        dsn = (item.get("url") or "").strip()
        name = item.get("name") or "postgresql"
        display = f"{name}"
        rules = parse_criteria(item)
        query = (rules.get("query") or "SELECT 1").strip() or "SELECT 1"
        timeout = float(rules.get("timeout") or 5)

        if not dsn:
            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                message="postgresql: connection string (url) is required",
            )

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        ok = False
        err = None
        try:
            try:
                import asyncpg as _asyncpg
            except ImportError as ie:
                raise RuntimeError(
                    "asyncpg package not installed — rebuild the backend image "
                    "with requirements.txt"
                ) from ie
            conn = await _asyncpg.connect(dsn=dsn, timeout=timeout)
            try:
                await conn.fetchval(query, timeout=timeout)
                ok = True
            finally:
                await conn.close()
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
            msg = f"{mp.MSG_NORMAL}PostgreSQL ok ({elapsed_ms}ms)"
            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display}\nQuery ok."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}PostgreSQL failed ({err!r})"
            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - PostgreSQL"
                content = f"{display}\n{msg}"

        save_state(state_file, state)
        await self.post_status(
            session,
            item,
            status.value,
            msg,
            start,
            ChangeType.REACHABILITY,
            "postgresql",
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="postgresql",
            message=msg,
            data={
                "response_time_ms": response_time_ms,
                "title": title,
                "content": content,
            },
        )
