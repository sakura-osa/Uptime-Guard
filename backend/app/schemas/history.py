from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class HistoryBase(BaseModel):
    entity_id: int
    status: int = Field(..., description="1=NORMAL, 0=ABNORMAL, 2=MAINTENANCE")
    response_time_ms: int | None = Field(
        None,
        ge=0,
        description=(
            "Response time in milliseconds, or null if no response was "
            "ever received for this check (e.g. every retry failed to "
            "connect) — distinct from 0, which would mean an instant "
            "response."
        ),
    )
    message: str | None = Field(None, description="Error message")
    change_method: str | None = None
    change_key: str | None = None


class HistoryCreate(HistoryBase):
    """Create a History record (usually written by the system, rarely created manually)."""


class HistoryOut(HistoryBase):
    """History returned to the frontend."""

    id: int
    check_time: datetime

    model_config = ConfigDict(from_attributes=True)


class HistoryBriefOut(BaseModel):
    """Compact history (for charts and timelines)."""

    id: int
    status: int
    response_time_ms: int | None = None
    check_time: datetime
    message: str | None = None

    model_config = ConfigDict(from_attributes=True)
