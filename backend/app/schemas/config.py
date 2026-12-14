"""Pydantic schemas for configuration and notification CRUD."""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class AppConfigOut(BaseModel):
    config: dict[str, Any]
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class AppConfigUpdate(BaseModel):
    config: dict[str, Any]


# ---- Template ----
# content JSONB shape used by YAML loader / exporter:
#   { "title": str, "body": str }


class NotificationTemplateCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = None
    enabled: bool = True
    content: dict[str, Any] = Field(default_factory=dict)


class NotificationTemplateUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    description: str | None = None
    enabled: bool | None = None
    content: dict[str, Any] | None = None


class NotificationTemplateOut(BaseModel):
    id: int
    name: str
    description: str | None = None
    enabled: bool
    content: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


# ---- Channel ----


class NotificationChannelCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    type: str = Field(min_length=1, max_length=64)
    url: str = Field(min_length=1)
    enabled: bool = True


class NotificationChannelUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    type: str | None = Field(None, min_length=1, max_length=64)
    url: str | None = None
    enabled: bool | None = None


class NotificationChannelOut(BaseModel):
    id: int
    name: str
    type: str
    url: str
    enabled: bool
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


# ---- Notification (many-to-many binding: several templates, several channels) ----


class NotificationCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    # Order is meaningful: it's persisted as `position` on the link table
    # and preserved when re-exporting to notifications.yaml.
    template_ids: list[int] = Field(min_length=1)
    channel_ids: list[int] = Field(min_length=1)
    enabled: bool = True


class NotificationUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    # Omit to leave the existing links untouched; pass a (possibly empty)
    # list to fully replace them.
    template_ids: list[int] | None = None
    channel_ids: list[int] | None = None
    enabled: bool | None = None


class NotificationOut(BaseModel):
    id: int
    name: str
    enabled: bool
    templates: list[NotificationTemplateOut] = Field(default_factory=list)
    channels: list[NotificationChannelOut] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)
