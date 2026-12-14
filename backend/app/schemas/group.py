"""
Group Pydantic schemas — aligned with uptime_monitor.group ORM.
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field

from app.schemas.entity import EntityOut


class GroupBase(BaseModel):
    name: str = Field(..., min_length=1, description="Group name")
    is_enabled: bool = Field(True, description="Active on dashboard; false = archived")
    check_enabled: bool = Field(True, description="Group check gate")
    notify_enabled: bool = Field(True, description="Group notify gate")
    dnd_exempt: bool = Field(False, description="Group-level DND exemption")
    description: str | None = None
    icon_url: str | None = None
    tags: str | None = None


class GroupCreate(GroupBase):
    """Create a Group."""


class GroupUpdate(BaseModel):
    """Partial update a Group."""

    name: str | None = Field(None, min_length=1)
    is_enabled: bool | None = None
    check_enabled: bool | None = None
    notify_enabled: bool | None = None
    dnd_exempt: bool | None = None
    description: str | None = None
    icon_url: str | None = None
    tags: str | None = None


class GroupControlsUpdate(BaseModel):
    dnd_exempt: bool | None = None
    """Partial update for group check / notify toggles."""

    check_enabled: bool | None = None
    notify_enabled: bool | None = None


class GroupOut(GroupBase):
    """Group returned to the frontend."""

    id: int
    check_effective: bool = True
    notify_effective: bool = True
    notify_blocked_reason: str | None = None

    model_config = ConfigDict(from_attributes=True)


class GroupWithEntitiesOut(GroupOut):
    """Group with nested entities."""

    entities: list[EntityOut] = Field(default_factory=list)

    model_config = ConfigDict(from_attributes=True)


class GroupWithEntitiesHistoriesOut(GroupWithEntitiesOut):
    """Group + entities; histories attached at service layer if needed."""


class GroupBriefOut(BaseModel):
    """Compact group for dropdowns."""

    id: int
    name: str
    is_enabled: bool | None = True
    check_enabled: bool = True
    notify_enabled: bool = True

    model_config = ConfigDict(from_attributes=True)
