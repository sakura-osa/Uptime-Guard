from .base import Base
from .entity import Entity
from .group import Group
from .history import History
from .notification import (
    Notification,
    NotificationChannel,
    NotificationTemplate,
    notification_channel_link,
    notification_template_link,
)
from .notification_event import NotificationEvent
from .settings import AppConfig, ConfigMeta, SystemSetting
from .stats import EntityStatusSegment, StatDaily, StatHourly, StatMinutely
from .stat_change_event import StatChangeEvent
from .tags import Tags

# Add this to allow from app.db.models import *
__all__ = [
    "AppConfig",
    "Base",
    "ConfigMeta",
    "Entity",
    "EntityStatusSegment",
    "Group",
    "History",
    "Notification",
    "NotificationChannel",
    "NotificationEvent",
    "NotificationTemplate",
    "StatChangeEvent",
    "StatDaily",
    "StatHourly",
    "StatMinutely",
    "SystemSetting",
    "Tags",
    "notification_channel_link",
    "notification_template_link",
]
