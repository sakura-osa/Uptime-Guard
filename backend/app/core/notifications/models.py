from __future__ import annotations

from dataclasses import dataclass

from app.core.notifications.apprise import AppriseNotifier
from app.core.notifications.template import NotificationTemplate


@dataclass
class NotificationRuntime:
    notifications: dict[str, NotificationWrapper]

    def get(self, name: str) -> NotificationWrapper | None:
        return self.notifications.get(name)


@dataclass
class NotificationWrapper:
    name: str
    template: NotificationTemplate
    notifier: AppriseNotifier
