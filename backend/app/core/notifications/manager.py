from __future__ import annotations

from typing import Any

from app.core.logger import get_logger
from app.core.models.check_result import CheckResult
from app.core.notifications.context import (
    build_context,
    build_context_lite,
)
from app.core.notifications.runtime import NotificationRuntimeManager

log = get_logger(__name__)


class NotificationManager:
    def __init__(
        self,
        runtime_manager: NotificationRuntimeManager,
    ):
        self.runtime_manager = runtime_manager

    async def notify(
        self,
        entity: dict,
        result: CheckResult,
        notification_name: str,
        tag: str | None = None,
        **kwargs: Any,
    ) -> bool:
        context = build_context(
            entity=entity,
            result=result,
            **kwargs,
        )

        return await self._send(
            notification_name=notification_name,
            context=context,
            tag=tag,
        )

    async def notify_lite(
        self,
        data: dict,
        notification_name: str,
        tag: str | None = None,
        **kwargs: Any,
    ) -> bool:
        context = build_context_lite(
            data,
            **kwargs,
        )

        return await self._send(
            notification_name=notification_name,
            context=context,
            tag=tag,
        )

    async def _send(
        self,
        *,
        notification_name: str,
        context: dict,
        tag: str | None,
    ) -> bool:
        try:
            runtime = await self.runtime_manager.get_runtime()

            notification = runtime.get(notification_name)
            if notification is None:
                # Falls back to "COMMON" rather than dropping the
                # notification outright. This matters most while checkers
                # are being migrated onto per-check-type notification_name
                # routing (e.g. notification_name=check_type): a check
                # type with no dedicated config configured yet must not
                # silently stop alerting just because nobody's created a
                # TELEGRAM/DISCORD/etc entry for it specifically -- that's
                # a monitoring tool going quiet exactly when it matters
                # most. "COMMON" not existing either is the only case
                # that still returns False below.
                if notification_name != "COMMON":
                    log.warning(
                        "Notification '%s' not found, falling back to 'COMMON'",
                        notification_name,
                    )
                    notification = runtime.get("COMMON")

                if notification is None:
                    log.warning(
                        "Notification '%s' not found (and no 'COMMON' fallback configured)",
                        notification_name,
                    )
                    return False

            title, body = notification.template.render(context)

            return await notification.notifier.send(
                title=title,
                body=body,
                tag=tag,
            )

        except Exception:
            log.exception(
                "Notification failed: notification_name=%s tag=%s",
                notification_name,
                tag,
            )
            return False