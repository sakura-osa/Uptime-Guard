import time
from pathlib import Path

import aiohttp

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import BaseChecker, register_checker
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


@register_checker(CheckType.HTTP.value)
class HttpChecker(BaseChecker):
    """
    HTTP accessibility checker with retry + simple file-based alert flood control.
    """

    http_ignore_ssl: bool = False

    def __init__(self):
        super().__init__()
        self._load_config()

    def _load_config(self):
        checkers = self.cfg.get_checkers()
        content_checker = checkers.get("content_checker", {})

        http_ignore = content_checker.get("http_ignore_ssl", True)

        if isinstance(http_ignore, str):
            self.http_ignore_ssl = str(http_ignore).lower() in ("true", "1", "yes", "on")
        else:
            self.http_ignore_ssl = bool(http_ignore)

    @classmethod
    def refresh_config(cls):
        if hasattr(cls, "cfg"):
            instance = cls()
            checkers = cls.cfg.get_checkers()
            content_checker = checkers.get("content_checker", {})
            http_ignore = content_checker.get("http_ignore_ssl", True)
            cls.http_ignore_ssl = (
                bool(http_ignore)
                if not isinstance(http_ignore, str)
                else str(http_ignore).lower() in ("true", "1", "yes", "on")
            )

    # Directory name only; actual root comes from ALERT_STATE_ROOT.
    STATE_DIR = alert_state_root() / "http_check"

    async def check(
        self,
        session: aiohttp.ClientSession,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> CheckResult | None:

        self.log.debug("HTTP SSL verification disabled=%s", self.http_ignore_ssl)
        url = item.get("url")
        name = item.get("name")
        display_name = f"{name} : {url}"

        if not url:
            self.log.error("URL is not available")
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

        name = item.get("name") or url
        display_name = f"{name} : {url}"

        state_file = state_path(self.STATE_DIR, item)
        state = load_state(state_file)

        start = time.time()
        last_elapsed_ms = None
        proxy = self.resolve_proxy(item)

        async def _timed_test_url(attempt):
            nonlocal last_elapsed_ms
            t0 = time.time()
            result = await self._test_url(session, url, proxy=proxy)
            last_elapsed_ms = int((time.time() - t0) * 1000)
            return result

        (success, resp_code), _attempt = await self.run_with_retry(_timed_test_url)
        response_time_ms = last_elapsed_ms if success else None

        triggered = False
        title = None
        content = None

        if success:
            status = Status.NORMAL
            msg = f"{mp.MSG_NORMAL}Accessible (HTTP 200/2xx, {response_time_ms / 1000:.2f}s)"

            if self.on_success(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Recovered"
                content = f"{display_name} is reachable again after {state['recovered_after']} failed attempt(s)."
        else:
            status = Status.ABNORMAL
            msg = f"{mp.MSG_ABNORMAL}Unreachable (after retries)"

            if self.on_failure(state, item, in_dnd, in_maintenance):
                triggered = True
                title = f"{self.MSG_TITLE} - Unreachable"
                content = (
                    f"{display_name} is unreachable.\n"
                    f"Failed {state['fail_count']} time(s) • Alert #{state['alert_count']}"
                )
            else:
                self.log.info(f"Failed but alert suppressed - {display_name}")

        save_state(state_file, state)

        await self.post_status(
            session,
            item,
            getattr(status, "value", status),
            msg,
            start,
            ChangeType.HTTP_GET,
            None,
            response_time_ms=response_time_ms,
        )

        return CheckResult(
            triggered=triggered,
            status=status,
            event="reachability",
            message=msg,
            data={
                "status_code": resp_code,
                "response_time_ms": response_time_ms,
                "title": title,
                "content": content,
            },
        )

    async def _test_url(
        self, session: aiohttp.ClientSession, url: str, proxy: str | None = None
    ) -> tuple[bool, int]:
        try:
            async with session.get(
                url,
                timeout=aiohttp.ClientTimeout(total=self.TIMEOUT),
                allow_redirects=True,
                ssl=False if self.http_ignore_ssl else None,
                proxy=proxy,
            ) as resp:
                return 200 <= resp.status < 400, resp.status

        except Exception:
            return False, 500
