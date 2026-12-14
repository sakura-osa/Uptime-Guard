from dataclasses import dataclass, field
from typing import Any

from app.enums.status_type import Status as CheckStatus


@dataclass
class CheckResult:
    # Whether an event should be emitted
    triggered: bool = False

    # Current check status
    status: CheckStatus = CheckStatus.NORMAL

    # Event type
    event: str | None = None

    # Display message
    message: str = ""

    # notification template context
    data: dict[str, Any] = field(default_factory=dict)
