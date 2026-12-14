"""
Central check / notify resolution for entities and groups.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from app.core.runtime_settings import get_runtime_settings
from app.core.scheduler import is_in_period
from app.enums.status_type import Status

_cfg = get_runtime_settings()


def _as_bool(value: Any, default: bool = True) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"1", "true", "yes", "on"}:
            return True
        if normalized in {"0", "false", "no", "off", ""}:
            return False
    return default


@dataclass(frozen=True)
class NotifyRuntime:
    in_dnd: bool = False
    in_maintenance: bool = False
    notifications_enabled: bool = True


def get_notify_runtime(
    *,
    in_dnd: bool | None = None,
    in_maintenance: bool | None = None,
) -> NotifyRuntime:
    if in_dnd is None:
        in_dnd = is_in_period(Status.DND)
    if in_maintenance is None:
        in_maintenance = is_in_period(Status.MAINTENANCE)
    notifications_enabled = _as_bool(_cfg.get("notifications.enabled", True), default=True)
    return NotifyRuntime(
        in_dnd=in_dnd,
        in_maintenance=in_maintenance,
        notifications_enabled=notifications_enabled,
    )


def _group_from_item(item: Mapping[str, Any]) -> Mapping[str, Any] | None:
    group = item.get("group")
    if isinstance(group, Mapping):
        return group
    return None


def _group_from_entity(entity: Any, group: Any = None) -> Any | None:
    if group is not None:
        return group
    return getattr(entity, "group", None)


def check_effective(
    entity: Mapping[str, Any] | Any,
    group: Any = None,
    *,
    in_maintenance: bool = False,
) -> bool:
    """
    Whether watcher should *probe* this entity.

    Group check_enabled is NOT a hard ceiling: after a group pause cascade,
    users may re-enable a single entity (entity.check_enabled=true) and it
    must run. Group is_enabled still archives the whole group.
    """
    if isinstance(entity, Mapping):
        enabled = bool(entity.get("enabled", True))
        check_enabled = bool(entity.get("check_enabled", True))
        grp = _group_from_item(entity)
    else:
        enabled = bool(getattr(entity, "enabled", True))
        check_enabled = bool(getattr(entity, "check_enabled", True))
        grp = _group_from_entity(entity, group)

    if not enabled or not check_enabled or in_maintenance:
        return False

    if grp is None:
        return True

    if isinstance(grp, Mapping):
        return bool(grp.get("is_enabled", True))

    return bool(getattr(grp, "is_enabled", True))


def notify_blocked_reason(
    entity: Mapping[str, Any] | Any,
    group: Any = None,
    runtime: NotifyRuntime | None = None,
) -> str | None:
    runtime = runtime or get_notify_runtime()

    if not runtime.notifications_enabled:
        return "global_disabled"
    if runtime.in_maintenance:
        return "maintenance"

    if isinstance(entity, Mapping):
        enabled = bool(entity.get("enabled", True))
        notify_enabled = bool(entity.get("notify_enabled", True))
        dnd_exempt = bool(entity.get("dnd_exempt", False))
        grp = _group_from_item(entity)
        # Flat target dict from watcher may carry group_dnd_exempt
        if not dnd_exempt:
            dnd_exempt = bool(entity.get("group_dnd_exempt", False))
    else:
        enabled = bool(getattr(entity, "enabled", True))
        notify_enabled = bool(getattr(entity, "notify_enabled", True))
        dnd_exempt = bool(getattr(entity, "dnd_exempt", False))
        grp = _group_from_entity(entity, group)

    if not enabled:
        return "entity_archived"
    if not notify_enabled:
        return "entity_notify"

    if grp is not None:
        if isinstance(grp, Mapping):
            if not grp.get("is_enabled", True):
                return "group_archived"
            if not dnd_exempt:
                dnd_exempt = bool(grp.get("dnd_exempt", False))
        else:
            if not getattr(grp, "is_enabled", True):
                return "group_archived"
            if not dnd_exempt:
                dnd_exempt = bool(getattr(grp, "dnd_exempt", False))

    # Global DND silences everyone unless entity or group is dnd_exempt
    if runtime.in_dnd and not dnd_exempt:
        return "global_dnd"

    return None


def notify_effective(
    entity: Mapping[str, Any] | Any,
    group: Any = None,
    runtime: NotifyRuntime | None = None,
) -> bool:
    return notify_blocked_reason(entity, group, runtime) is None


def should_notify_item(
    item: Mapping[str, Any],
    in_dnd: bool = False,
    in_maintenance: bool = False,
) -> bool:
    runtime = NotifyRuntime(
        in_dnd=in_dnd,
        in_maintenance=in_maintenance,
        notifications_enabled=_as_bool(_cfg.get("notifications.enabled", True), default=True),
    )
    return notify_effective(item, runtime=runtime)


def controls_payload(
    entity: Any,
    group: Any = None,
    runtime: NotifyRuntime | None = None,
) -> dict[str, Any]:
    runtime = runtime or get_notify_runtime()
    grp = _group_from_entity(entity, group)
    return {
        "enabled": bool(getattr(entity, "enabled", True)),
        "check_enabled": bool(getattr(entity, "check_enabled", True)),
        "notify_enabled": bool(getattr(entity, "notify_enabled", True)),
        "dnd_exempt": bool(getattr(entity, "dnd_exempt", False)),
        "check_effective": check_effective(entity, grp, in_maintenance=runtime.in_maintenance),
        "notify_effective": notify_effective(entity, grp, runtime),
        "notify_blocked_reason": notify_blocked_reason(entity, grp, runtime),
    }


def group_controls_payload(
    group: Any,
    runtime: NotifyRuntime | None = None,
) -> dict[str, Any]:
    runtime = runtime or get_notify_runtime()
    archived = not bool(getattr(group, "is_enabled", True))
    check_enabled = bool(getattr(group, "check_enabled", True))
    notify_enabled = bool(getattr(group, "notify_enabled", True))
    dnd_exempt = bool(getattr(group, "dnd_exempt", False))
    blocked = None
    if archived:
        blocked = "group_archived"
    elif not runtime.notifications_enabled:
        blocked = "global_disabled"
    elif runtime.in_maintenance:
        blocked = "maintenance"
    elif not notify_enabled:
        blocked = "group_notify"
    elif runtime.in_dnd and not dnd_exempt:
        blocked = "global_dnd"
    return {
        "is_enabled": bool(getattr(group, "is_enabled", True)),
        "check_enabled": check_enabled,
        "notify_enabled": notify_enabled,
        "dnd_exempt": dnd_exempt,
        "check_effective": (not archived) and check_enabled and not runtime.in_maintenance,
        "notify_effective": blocked is None,
        "notify_blocked_reason": blocked,
    }
