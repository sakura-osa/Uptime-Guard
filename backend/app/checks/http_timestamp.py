import time
from datetime import datetime
from pathlib import Path

from sqlalchemy import select

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.core.models.check_result import CheckResult
from app.db.database import AsyncSessionLocal
from app.db.models import Entity
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status
from app.utils.content_change import get_change_info
from app.utils.datetime import normalize_time


@register_checker(CheckType.HTTP_TIMESTAMP.value)
class HttpTimestampChecker(BaseChecker):
    # Per-entity incident state, same mechanism as the other checkers.
    STATE_DIR = alert_state_root() / "http_timestamp_check"

    def __init__(self):
        super().__init__()

    async def check(self, session, item, in_dnd: bool, in_maintenance: bool) -> CheckResult | None:
        url = item["url"]
        max_age = item["max_age_minutes"]
        entity_id = item["entity_id"]
        self.log.debug(f"[HTTP_TIMESTAMP] Checking {url}")
        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)
        start = time.time()

        try:
            async with session.get(url, timeout=10, proxy=self.resolve_proxy(item)) as r:
                data = await r.json()
                change = get_change_info(r, data)
        except Exception as e:
            msg = f"{mp.MSG_ABNORMAL}Unable to fetch: {e}"
            status = Status.ABNORMAL
            triggered = self.on_failure(state, item, in_dnd, in_maintenance)
            save_state(state_file, state)
            await self.post_status(
                session, item, status, msg, start, response_time_ms=None
            )
            return CheckResult(
                triggered=triggered,
                status=Status.ABNORMAL,
                event="reachability",
                message=msg,
                data={"title": self.MSG_TITLE, "content": f"{url}\n{msg}"},
            )

        response_time_ms = int((time.time() - start) * 1000)

        method = change["method"]
        key = change["key"]
        last_change_time = change.get("last_change_time")

        status = Status.NORMAL
        age = 0
        msg = f"{mp.MSG_NORMAL}OK age={age}m method={method}"

        if method in (ChangeType.ETAG, ChangeType.HASH):
            entity_last_change_key = None
            entity_last_change_time = None

            async with AsyncSessionLocal() as db:
                result = await db.execute(select(Entity).where(Entity.id == entity_id))
                entity = result.scalar_one_or_none()
                if entity:
                    entity_last_change_key = entity.last_change_key
                    entity_last_change_time = entity.last_change_time

            if entity_last_change_key != key:
                last_change_time = datetime.now(self.TZ)
            else:
                last_change_time = entity_last_change_time
        if last_change_time:
            last_change_time = normalize_time(last_change_time)
            age = 0
            if last_change_time:
                age = int((datetime.now(self.TZ) - last_change_time).total_seconds() / 60)
            msg = f"{mp.MSG_NORMAL}OK age={age}m method={method}"

            try:
                max_age_n = int(max_age) if max_age is not None else 0
            except (TypeError, ValueError):
                max_age_n = 0
            if last_change_time and max_age_n > 0 and age > max_age_n:
                status = Status.ABNORMAL
                msg = f"{mp.MSG_ABNORMAL}Data expired age={age}m limit={max_age_n}m method={method}"

        else:
            last_change_time = datetime.now(self.TZ)

        triggered = False
        title = self.MSG_TITLE
        content = f"{url}\n{msg}"
        if status == Status.ABNORMAL:
            triggered = self.on_failure(state, item, in_dnd, in_maintenance)
        elif self.on_success(state, item, in_dnd, in_maintenance):
            triggered = True
            title = f"{self.MSG_TITLE} - Recovered"
            content = f"{url}\nBack to normal after {state['recovered_after']} failed check(s)."
        save_state(state_file, state)

        await self.post_status(
            session,
            item,
            int(status),
            msg,
            start,
            change_method=method,
            change_key=key,
            last_change_time=last_change_time,
            response_time_ms=response_time_ms,
        )
        return CheckResult(
            triggered=triggered,
            status=status,
            event="reachability",
            message=msg,
            data={"title": title, "content": content},
        )
