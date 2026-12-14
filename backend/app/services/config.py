"""
CRUD services for application configuration and notification resources.

Create helpers accept Pydantic schemas (or plain dicts) and never set `id`
so PostgreSQL SERIAL / identity can assign primary keys.
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import delete, insert, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.core.scheduler import is_in_period
from app.db.models import (
    AppConfig,
    Notification,
    NotificationChannel,
    NotificationTemplate,
    notification_channel_link,
    notification_template_link,
)
from app.enums.status_type import Status
from app.schemas.config import (
    NotificationChannelCreate,
    NotificationChannelUpdate,
    NotificationCreate,
    NotificationTemplateCreate,
    NotificationTemplateUpdate,
    NotificationUpdate,
)

log = get_logger(__name__)
cfg = get_runtime_settings()


# ======================================================================
# Intervals (runtime settings.yaml via Config)
# ======================================================================


def _get_inf_param(name, default):
    value = cfg.get(name, default)
    try:
        return int(value)
    except (ValueError, TypeError):
        log.warning("Invalid %s=%s, fallback to %s", name, value, default)
        return default


def get_check_intervals():
    intervals = _get_inf_param("interval", 120)
    timespan_hours = _get_inf_param("timespan_hours", 6)
    max_blocks = _get_inf_param("max_blocks", 144)

    if intervals <= 0:
        log.warning("Invalid interval=%s, fallback to 120", intervals)
        intervals = 120

    if timespan_hours <= 0:
        log.warning("Invalid timespan_hours=%s, fallback to 6", timespan_hours)
        timespan_hours = 6

    log.debug(
        "interval=%s seconds, span=%s hours, max_blocks=%s",
        intervals,
        timespan_hours,
        max_blocks,
    )

    try:
        from app.core.settings_provider import get_settings_provider

        gen = get_settings_provider().generation
    except Exception:
        gen = 0
    return {
        "interval": intervals,
        "timespan_hours": timespan_hours,
        "max_blocks": max_blocks,
        "in_maintenance": is_in_period(Status.MAINTENANCE),
        "in_dnd": is_in_period(Status.DND),
        "maintenance_details": cfg.get_maintenance(),
        "dnd_details": cfg.get_do_not_disturb(),
        "config_generation": gen,
    }


# ======================================================================
# App config (singleton id=1)
# ======================================================================


async def get_app_config(db: AsyncSession) -> AppConfig:
    result = await db.execute(select(AppConfig).where(AppConfig.id == 1))
    row = result.scalar_one_or_none()
    if row is None:
        row = AppConfig(id=1, config={})
        db.add(row)
        await db.commit()
        await db.refresh(row)
    return row


async def update_app_config(db: AsyncSession, config: dict) -> AppConfig:
    row = await get_app_config(db)
    row.config = config
    await db.commit()
    await db.refresh(row)
    return row


# ======================================================================
# Helpers
# ======================================================================


def _as_dict(data: Any) -> dict:
    if data is None:
        return {}
    if hasattr(data, "model_dump"):
        return data.model_dump(exclude_unset=False)
    if isinstance(data, dict):
        return dict(data)
    raise TypeError(f"Unsupported payload type: {type(data)!r}")


def _as_dict_unset(data: Any) -> dict:
    """Only fields explicitly set (for partial update)."""
    if data is None:
        return {}
    if hasattr(data, "model_dump"):
        return data.model_dump(exclude_unset=True)
    if isinstance(data, dict):
        return dict(data)
    raise TypeError(f"Unsupported payload type: {type(data)!r}")


def _apply_values(obj: Any, values: dict, *, skip: frozenset[str] = frozenset({"id"})) -> None:
    for key, value in values.items():
        if key in skip:
            continue
        if hasattr(obj, key):
            setattr(obj, key, value)


# ======================================================================
# Templates
# ======================================================================


async def list_templates(db: AsyncSession) -> list[NotificationTemplate]:
    result = await db.execute(select(NotificationTemplate).order_by(NotificationTemplate.name))
    return list(result.scalars().all())


async def get_template(db: AsyncSession, template_id: int) -> NotificationTemplate | None:
    return await db.get(NotificationTemplate, template_id)


async def create_template(
    db: AsyncSession,
    data: NotificationTemplateCreate | dict,
) -> NotificationTemplate:
    payload = _as_dict(data)
    name = str(payload.get("name") or "").strip()
    if not name:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "name is required")
    await _ensure_unique_template_name(db, name)

    obj = NotificationTemplate(
        name=name,
        description=payload.get("description"),
        enabled=bool(payload.get("enabled", True)),
        content=payload.get("content") or {},
    )
    db.add(obj)
    await db.flush()
    await db.refresh(obj)
    return obj


async def update_template(
    db: AsyncSession,
    obj_or_id: NotificationTemplate | int,
    values: NotificationTemplateUpdate | dict,
) -> NotificationTemplate:
    if isinstance(obj_or_id, int):
        obj = await get_template(db, obj_or_id)
        if obj is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Template not found")
    else:
        obj = obj_or_id

    payload = _as_dict_unset(values)
    if "name" in payload and payload["name"] is not None:
        payload["name"] = str(payload["name"]).strip()
        if not payload["name"]:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "name cannot be empty")
        await _ensure_unique_template_name(db, payload["name"], exclude_id=obj.id)

    _apply_values(obj, payload)
    # await db.commit()
    await db.flush()
    await db.refresh(obj)
    return obj


async def delete_template(db: AsyncSession, obj_or_id: NotificationTemplate | int) -> None:
    if isinstance(obj_or_id, int):
        obj = await get_template(db, obj_or_id)
        if obj is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Template not found")
    else:
        obj = obj_or_id
    await db.delete(obj)
    # await db.commit()
    await db.flush()


async def _ensure_unique_template_name(
    db: AsyncSession, name: str, exclude_id: int | None = None
) -> None:
    stmt = select(NotificationTemplate).where(NotificationTemplate.name == name)
    if exclude_id is not None:
        stmt = stmt.where(NotificationTemplate.id != exclude_id)
    existing = (await db.execute(stmt)).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"template name already exists: {name}",
        )


# ======================================================================
# Channels
# ======================================================================


async def list_channels(db: AsyncSession) -> list[NotificationChannel]:
    result = await db.execute(select(NotificationChannel).order_by(NotificationChannel.name))
    return list(result.scalars().all())


async def get_channel(db: AsyncSession, channel_id: int) -> NotificationChannel | None:
    return await db.get(NotificationChannel, channel_id)


async def create_channel(
    db: AsyncSession,
    data: NotificationChannelCreate | dict,
) -> NotificationChannel:
    payload = _as_dict(data)
    name = str(payload.get("name") or "").strip()
    url = str(payload.get("url") or "").strip()
    type_ = str(payload.get("type") or "").strip() or "unknown"
    if not name:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "name is required")
    if not url:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "url is required")
    await _ensure_unique_channel_name(db, name)

    obj = NotificationChannel(
        name=name,
        type=type_,
        url=url,
        enabled=bool(payload.get("enabled", True)),
    )
    db.add(obj)
    # await db.commit()
    await db.flush()

    await db.refresh(obj)
    return obj


async def update_channel(
    db: AsyncSession,
    obj_or_id: NotificationChannel | int,
    values: NotificationChannelUpdate | dict,
) -> NotificationChannel:
    if isinstance(obj_or_id, int):
        obj = await get_channel(db, obj_or_id)
        if obj is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Channel not found")
    else:
        obj = obj_or_id

    payload = _as_dict_unset(values)
    if "name" in payload and payload["name"] is not None:
        payload["name"] = str(payload["name"]).strip()
        if not payload["name"]:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "name cannot be empty")
        await _ensure_unique_channel_name(db, payload["name"], exclude_id=obj.id)

    _apply_values(obj, payload)
    # await db.commit()
    await db.flush()

    await db.refresh(obj)
    return obj


async def delete_channel(db: AsyncSession, obj_or_id: NotificationChannel | int) -> None:
    if isinstance(obj_or_id, int):
        obj = await get_channel(db, obj_or_id)
        if obj is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Channel not found")
    else:
        obj = obj_or_id
    await db.delete(obj)
    # await db.commit()
    await db.flush()


async def _ensure_unique_channel_name(
    db: AsyncSession, name: str, exclude_id: int | None = None
) -> None:
    stmt = select(NotificationChannel).where(NotificationChannel.name == name)
    if exclude_id is not None:
        stmt = stmt.where(NotificationChannel.id != exclude_id)
    existing = (await db.execute(stmt)).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"channel name already exists: {name}",
        )


# ======================================================================
# Notifications (many-to-many: several templates, several channels)
# ======================================================================

_NOTIFICATION_LOAD_OPTS = (
    selectinload(Notification.templates),
    selectinload(Notification.channels),
)


async def list_notifications(db: AsyncSession) -> list[Notification]:
    result = await db.execute(
        select(Notification).options(*_NOTIFICATION_LOAD_OPTS).order_by(Notification.name)
    )
    return list(result.scalars().all())


async def get_notification_old(db: AsyncSession, notification_id: int) -> Notification | None:
    return await db.get(Notification, notification_id, options=list(_NOTIFICATION_LOAD_OPTS))


async def get_notification(
    db: AsyncSession,
    notification_id: int,
) -> Notification | None:
    stmt = (
        select(Notification)
        .options(*_NOTIFICATION_LOAD_OPTS)
        .where(Notification.id == notification_id)
        .execution_options(populate_existing=True)
    )

    result = await db.execute(stmt)
    return result.scalar_one_or_none()


async def _set_notification_templates(
    db: AsyncSession, notification_id: int, template_ids: list[int]
) -> None:
    await db.execute(
        delete(notification_template_link).where(
            notification_template_link.c.notification_id == notification_id
        )
    )
    if template_ids:
        await db.execute(
            insert(notification_template_link),
            [
                {"notification_id": notification_id, "template_id": tid, "position": i}
                for i, tid in enumerate(template_ids)
            ],
        )


async def _set_notification_channels(
    db: AsyncSession, notification_id: int, channel_ids: list[int]
) -> None:
    await db.execute(
        delete(notification_channel_link).where(
            notification_channel_link.c.notification_id == notification_id
        )
    )
    if channel_ids:
        await db.execute(
            insert(notification_channel_link),
            [
                {"notification_id": notification_id, "channel_id": cid, "position": i}
                for i, cid in enumerate(channel_ids)
            ],
        )


async def create_notification(
    db: AsyncSession,
    data: NotificationCreate | dict,
) -> Notification:
    payload = _as_dict(data)
    name = str(payload.get("name") or "").strip()
    template_ids = list(payload.get("template_ids") or [])
    channel_ids = list(payload.get("channel_ids") or [])
    if not name:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "name is required")
    if not template_ids:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "template_ids is required")
    if not channel_ids:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "channel_ids is required")

    await _ensure_unique_notification_name(db, name)
    await _ensure_fk_templates(db, template_ids)
    await _ensure_fk_channels(db, channel_ids)

    obj = Notification(name=name, enabled=bool(payload.get("enabled", True)))
    db.add(obj)
    await db.flush()  # assign obj.id before writing link rows

    await _set_notification_templates(db, obj.id, template_ids)
    await _set_notification_channels(db, obj.id, channel_ids)

    # await db.commit()
    await db.flush()

    return await get_notification(db, obj.id)  # re-fetch with relationships loaded


async def update_notification(
    db: AsyncSession,
    obj_or_id: Notification | int,
    values: NotificationUpdate | dict,
) -> Notification:
    notification_id = obj_or_id if isinstance(obj_or_id, int) else obj_or_id.id
    obj = await db.get(Notification, notification_id)
    if obj is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Notification not found")

    payload = _as_dict_unset(values)
    if "name" in payload and payload["name"] is not None:
        payload["name"] = str(payload["name"]).strip()
        if not payload["name"]:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "name cannot be empty")
        await _ensure_unique_notification_name(db, payload["name"], exclude_id=obj.id)

    template_ids = payload.pop("template_ids", None)
    channel_ids = payload.pop("channel_ids", None)

    if template_ids is not None:
        if not template_ids:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY, "template_ids cannot be empty"
            )
        await _ensure_fk_templates(db, template_ids)
        await _set_notification_templates(db, obj.id, template_ids)

    if channel_ids is not None:
        if not channel_ids:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "channel_ids cannot be empty")
        await _ensure_fk_channels(db, channel_ids)
        await _set_notification_channels(db, obj.id, channel_ids)

    _apply_values(obj, payload)
    # await db.commit()
    await db.flush()

    return await get_notification(db, obj.id)


async def delete_notification(db: AsyncSession, obj_or_id: Notification | int) -> None:
    if isinstance(obj_or_id, int):
        obj = await db.get(Notification, obj_or_id)
        if obj is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Notification not found")
    else:
        obj = obj_or_id
    # Link-table rows are removed automatically (ondelete="CASCADE" on the
    # notification_id side of both link tables).
    await db.delete(obj)
    # await db.commit()
    await db.flush()


async def _ensure_unique_notification_name(
    db: AsyncSession, name: str, exclude_id: int | None = None
) -> None:
    stmt = select(Notification).where(Notification.name == name)
    if exclude_id is not None:
        stmt = stmt.where(Notification.id != exclude_id)
    existing = (await db.execute(stmt)).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"notification name already exists: {name}",
        )


async def _ensure_fk_templates(db: AsyncSession, template_ids: list[int]) -> None:
    for template_id in template_ids:
        if await get_template(db, template_id) is None:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                f"template_id {template_id} not found",
            )


async def _ensure_fk_channels(db: AsyncSession, channel_ids: list[int]) -> None:
    for channel_id in channel_ids:
        if await get_channel(db, channel_id) is None:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                f"channel_id {channel_id} not found",
            )
