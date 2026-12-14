from __future__ import annotations

from apprise import Apprise
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.logger import get_logger
from app.core.notifications.apprise import AppriseNotifier
from app.core.notifications.models import (
    NotificationRuntime,
    NotificationWrapper,
)
from app.core.notifications.template import NotificationTemplate
from app.db.models import Notification

log = get_logger(__name__)


async def load_notification_runtime(
    session: AsyncSession,
) -> NotificationRuntime:

    notifications = await _load_notifications(session)

    configs: dict[str, NotificationWrapper] = {}

    for notification in notifications:
        template = _get_template(notification)

        if template is None:
            log.warning(
                "Notification '%s' has no enabled template",
                notification.name,
            )
            continue

        urls = _get_channel_urls(notification)

        notifier = _build_notifier(
            urls,
            notification.name,
        )

        configs[notification.name] = NotificationWrapper(
            name=notification.name,
            template=_build_template(template),
            notifier=notifier,
        )

    return NotificationRuntime(
        notifications=configs,
    )


async def _load_notifications(
    session: AsyncSession,
) -> list[Notification]:

    result = await session.execute(
        select(Notification)
        .where(Notification.enabled.is_(True))
        .options(
            selectinload(Notification.templates),
            selectinload(Notification.channels),
        )
    )

    return result.scalars().unique().all()


def _get_template(notification: Notification):
    """
    Business rule:
    one Notification uses one enabled template.
    """

    for template in notification.templates or []:
        if template.enabled:
            return template

    return None


def _build_template(
    template,
) -> NotificationTemplate:

    content = template.content or {}

    return NotificationTemplate(
        title=str(content.get("title") or ""),
        body=str(content.get("body") or ""),
    )


def _get_channel_urls(
    notification: Notification,
) -> list[str]:

    return [
        channel.url for channel in notification.channels or [] if channel.enabled and channel.url
    ]


def _build_notifier(
    urls: list[str],
    notification_name: str,
) -> AppriseNotifier:

    app = Apprise()

    for url in urls:
        try:
            app.add(url)
        except Exception:
            log.exception(
                "Failed to add Apprise URL for notification '%s': %s",
                notification_name,
                url,
            )

    log.info(
        "Notification '%s' loaded: %s channels",
        notification_name,
        len(urls),
    )

    return AppriseNotifier(app)
