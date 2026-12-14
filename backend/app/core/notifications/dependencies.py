from app.core.notifications.manager import NotificationManager
from app.core.notifications.runtime import (
    NotificationRuntimeManager,
)
from app.db.database import AsyncSessionLocal

# Application-level singleton
notification_runtime_manager = NotificationRuntimeManager(
    session_factory=AsyncSessionLocal,
)


notification_manager = NotificationManager(
    runtime_manager=notification_runtime_manager,
)


def get_notification_runtime_manager() -> NotificationRuntimeManager:
    return notification_runtime_manager


def get_notification_manager() -> NotificationManager:
    return notification_manager
