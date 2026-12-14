from __future__ import annotations

import asyncio

from apprise import Apprise

from app.core.logger import get_logger

log = get_logger(__name__)

# Hard ceiling so a hung channel cannot hold a dispatcher worker forever.
_DEFAULT_TIMEOUT_S = 30.0


class AppriseNotifier:
    def __init__(self, app: Apprise, *, timeout: float = _DEFAULT_TIMEOUT_S):
        self._app = app
        self._timeout = max(1.0, float(timeout))

    async def send(
        self,
        *,
        title: str,
        body: str,
        tag: str | None = None,
    ) -> bool:
        """
        Send notification through Apprise (async, with timeout).

        tag:
            None  -> all configured targets
            value -> only targets matching the tag
        """
        try:
            kwargs: dict = {"title": title, "body": body}
            if tag:
                kwargs["tag"] = tag

            # apprise>=1.12 provides async_notify; fall back only if missing.
            notify_coro = getattr(self._app, "async_notify", None)
            if notify_coro is not None:
                result = await asyncio.wait_for(
                    notify_coro(**kwargs),
                    timeout=self._timeout,
                )
            else:
                # Last-resort sync path (should not run on current requirements).
                result = await asyncio.to_thread(self._app.notify, **kwargs)

            return bool(result)

        except asyncio.TimeoutError:
            log.error(
                "Apprise notification timed out after %.1fs: tag=%s",
                self._timeout,
                tag,
            )
            return False
        except Exception:
            log.exception(
                "Apprise notification failed: tag=%s",
                tag,
            )
            return False
