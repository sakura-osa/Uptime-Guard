import asyncio
import time
import uuid
from pathlib import Path

import aiohttp

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


@register_checker(CheckType.HTTP_PROXY.value)
class HttpProxyChecker(BaseChecker):
    def __init__(self):
        super().__init__()

    TEST_URL = "https://www.google.com/generate_204"

    STATE_DIR = alert_state_root() / "proxy_check"

    async def check(
        self,
        session: aiohttp.ClientSession,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> CheckResult | None:
        check_id = uuid.uuid4().hex[:8]

        proxy_url = item.get("url") or item.get("proxy_url")
        proxy_name = item.get("proxy_name") or item.get("name") or item.get("url", "unknown")

        self.log.debug(
            "HTTP_PROXY check started: "
            "check_id=%s proxy=%s retry_count=%s retry_delay=%s timeout=%s",
            check_id,
            proxy_name,
            self.RETRY_COUNT,
            self.RETRY_DELAY,
            self.TIMEOUT,
        )

        if not proxy_url:
            self.log.error(
                "Proxy URL is not available for item: %s (check_id=%s)",
                item,
                check_id,
            )

            return CheckResult(
                triggered=False,
                status=Status.ABNORMAL,
                event="reachability",
                message=f"{mp.MSG_ABNORMAL}HTTP connection failed",
                data={
                    "status_code": 503,
                    "error": f"{mp.MSG_ABNORMAL}Connection timeout",
                    "response_time_ms": 5000,
                },
            )

        display_name = f"{proxy_name} : {proxy_url}"
        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)

        start = time.time()

        success = False
        resp_code = 500
        elapsed_ms = None

        for attempt in range(1, self.RETRY_COUNT + 1):
            self.log.debug(
                "HTTP_PROXY attempt: check_id=%s proxy=%s attempt=%d/%d",
                check_id,
                display_name,
                attempt,
                self.RETRY_COUNT,
            )

            t0 = time.time()
            success, resp_code = await self._test_proxy(
                session,
                proxy_url,
                check_id=check_id,
                attempt=attempt,
            )

            if success:
                elapsed_ms = int((time.time() - t0) * 1000)
                self.log.debug(
                    "HTTP_PROXY attempt succeeded: check_id=%s proxy=%s attempt=%d/%d status=%s",
                    check_id,
                    display_name,
                    attempt,
                    self.RETRY_COUNT,
                    resp_code,
                )
                break

            self.log.debug(
                "HTTP_PROXY attempt failed: check_id=%s proxy=%s attempt=%d/%d status=%s",
                check_id,
                display_name,
                attempt,
                self.RETRY_COUNT,
                resp_code,
            )

            if attempt < self.RETRY_COUNT:
                await asyncio.sleep(self.RETRY_DELAY)

        self.log.debug(
            "HTTP_PROXY check finished: "
            "check_id=%s proxy=%s success=%s attempts=%d/%d "
            "response_time_ms=%s",
            check_id,
            display_name,
            success,
            attempt,
            self.RETRY_COUNT,
            elapsed_ms,
        )

        triggered = False
        title = None
        content = None

        if success:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}Reachable (HTTP 204, {elapsed_ms / 1000:.2f}s)"

            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Proxy Recovered"
                content = (
                    f"Proxy [{display_name}] is reachable again "
                    f"after {state['recovered_after']} failed attempt(s)."
                )
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Proxy unavailable (connection failed or timed out)"

            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Proxy Unavailable"
                content = (
                    f"Proxy [{display_name}] is unreachable.\n"
                    f"Failed {state['fail_count']} time(s), "
                    f"Alert {state['alert_count']} time(s)."
                )
            else:
                self.log.info(
                    "Failed but alert suppressed - %s (check_id=%s)",
                    display_name,
                    check_id,
                )

        save_state(state_file, state)

        await self.post_status(
            session,
            item,
            getattr(status, "value", status),
            msg,
            start,
            ChangeType.URL_TEST,
            None,
            response_time_ms=elapsed_ms,
        )

        return CheckResult(
            triggered=triggered,
            status=status,
            event="reachability",
            message=msg,
            data={
                "status_code": resp_code,
                "response_time_ms": elapsed_ms,
                "title": title,
                "content": content,
            },
        )

    async def _test_proxy(
        self,
        session: aiohttp.ClientSession,
        proxy_url: str,
        check_id: str | None = None,
        attempt: int | None = None,
    ) -> tuple[bool, int]:
        try:
            async with session.get(
                self.TEST_URL,
                proxy=proxy_url,
                timeout=aiohttp.ClientTimeout(total=self.TIMEOUT),
                allow_redirects=True,
            ) as resp:
                return 200 <= resp.status < 400, resp.status

        except Exception as e:
            self.log.debug(
                "Proxy test failed: check_id=%s attempt=%s proxy=%s error=%s",
                check_id,
                attempt,
                proxy_url,
                e,
            )
            return False, 500
