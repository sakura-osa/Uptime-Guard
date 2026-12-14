"""
Pydantic schemas for Entity (aligned with ORM uptime_monitor.entity).
"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

# ==================== Entity ====================


class EntityControlsMixin(BaseModel):
    """Computed + stored control fields for API responses."""

    check_enabled: bool = True
    notify_enabled: bool = True
    dnd_exempt: bool = False
    check_effective: bool = True
    notify_effective: bool = True
    notify_blocked_reason: str | None = None
    interval: float | None = Field(
        default=None,
        ge=10,
        description="Check interval in seconds. Omit or set null to use the global default.",
    )


class EntityBase(BaseModel):
    url: str = Field(..., description="Monitor target URL")
    name: str | None = Field(None, description="Display name")
    description: str | None = Field(None, description="Description")
    enabled: bool = Field(True, description="Active on dashboard; false = archived")
    check_enabled: bool = Field(True, description="Include in watcher probes")
    notify_enabled: bool = Field(True, description="Allow notifications when gates pass")
    dnd_exempt: bool = Field(False, description="Exempt from global DND; may notify during DND")
    check_type: str = Field(
        "HTTP", description="HTTP / HTTP_TIMESTAMP / HTTP_PROXY / CONTENT_MATCH"
    )
    max_age_minutes: int = Field(
        0,
        ge=0,
        description=(
            "Max age in minutes for last_change_time / remote timestamp. "
            "0 = disabled (do not evaluate expiry). Used mainly by HTTP_TIMESTAMP "
            "and any ingest path that tracks last_change_time."
        ),
    )
    icon_url: str | None = Field(None, description="Icon URL")
    group_id: int | None = Field(None, description="Group ID")
    tags: str | None = Field(None, description="Tags")
    criteria: str | None = Field(None, description="Criteria")
    criteria_type: str | None = Field(None, description="Criteria type")
    interval: float | None = Field(
        default=None,
        ge=10,
        description="Check interval in seconds. Omit or set null to use the global default.",
    )
    proxy_mode: str = Field(
        "off",
        description=(
            "off / default / custom — whether this target's checks go through "
            "a proxy. 'default' uses the checkers.proxies entry marked "
            "is_default; 'custom' uses proxy_id. Only HTTP-family check_types "
            "(HTTP, HTTP_STATUS, HTTP_LATENCY, HTTP_HEADER, HTTP_TIMESTAMP, "
            "CONTENT_MATCH) act on this."
        ),
    )
    proxy_id: str | None = Field(
        None,
        description="Configured proxy id (checkers.proxies[].id) used when proxy_mode='custom'.",
    )


class EntityCreate(EntityBase):
    """Create an Entity."""


class EntityUpdate(BaseModel):
    """Update an Entity (all fields optional — PATCH / partial PUT)."""

    url: str | None = None
    name: str | None = None
    description: str | None = None
    enabled: bool | None = None
    check_enabled: bool | None = None
    notify_enabled: bool | None = None
    dnd_exempt: bool | None = None
    check_type: str | None = None
    max_age_minutes: int | None = Field(None, ge=0, description="0 = disabled")
    icon_url: str | None = None
    group_id: int | None = None
    tags: str | None = None
    criteria: str | None = None
    criteria_type: str | None = None
    interval: float | None = Field(
        default=None,
        ge=10,
        description="Check interval in seconds. Omit or set null to use the global default.",
    )
    proxy_mode: str | None = None
    proxy_id: str | None = None


class EntityControlsUpdate(BaseModel):
    """Partial update for dashboard / ops toggles."""

    check_enabled: bool | None = None
    notify_enabled: bool | None = None
    dnd_exempt: bool | None = None


class EntityOut(EntityBase):
    """Entity returned to the frontend."""

    id: int
    # TODO: review and check. commented them out to avoid updating them causing changedetection version abnormal
    # last_change_time: Optional[datetime] = None
    # last_change_method: Optional[str] = None
    # last_change_key: Optional[str] = None
    created_at: datetime
    updated_at: datetime
    check_effective: bool = True
    notify_effective: bool = True
    notify_blocked_reason: str | None = None

    model_config = ConfigDict(from_attributes=True)
    interval: float | None = Field(
        default=None,
        ge=10,
        description="Check interval in seconds. Omit or set null to use the global default.",
    )


class EntityBriefOut(BaseModel):
    """Compact version (for lists, trees, and nesting)."""

    id: int
    name: str | None = None
    url: str
    enabled: bool
    check_enabled: bool = True
    notify_enabled: bool = True
    dnd_exempt: bool = False
    check_effective: bool = True
    notify_effective: bool = True
    notify_blocked_reason: str | None = None
    check_type: str
    icon_url: str | None = None
    group_id: int | None = None
    tags: str | None = None
    description: str | None = None
    interval: float | None = Field(
        default=None,
        ge=10,
        description="Check interval in seconds. Omit or set null to use the global default.",
    )
    model_config = ConfigDict(from_attributes=True)


class EntityListOut(BaseModel):
    """Optional envelope for list endpoints."""

    items: list[EntityOut]
    total: int


class EntityTreeOut(BaseModel):
    """Group tree with nested entities (dashboard). Override as needed."""

    id: int
    name: str
    description: str | None = None
    icon_url: str | None = None
    tags: str | None = None
    is_enabled: bool | None = True
    check_enabled: bool = True
    notify_enabled: bool = True
    dnd_exempt: bool = False
    check_effective: bool = True
    notify_effective: bool = True
    notify_blocked_reason: str | None = None
    entities: list[EntityBriefOut] = Field(default_factory=list)
    interval: float | None = Field(
        default=None,
        ge=10,
        description="Check interval in seconds. Omit or set null to use the global default.",
    )
    model_config = ConfigDict(from_attributes=True)


class EntityWithHistoriesOut(BaseModel):
    """
    Entity plus history payload (dashboard detail).

    History payload uses ``HistoryOut`` from ``app.schemas.history``
    (not HistoryBriefOut). Example::

        from app.schemas.history import HistoryOut
        # histories: List[HistoryOut]
    """

    item: EntityBriefOut
    d: dict[str, Any] = Field(default_factory=dict)

    model_config = ConfigDict(from_attributes=True)
