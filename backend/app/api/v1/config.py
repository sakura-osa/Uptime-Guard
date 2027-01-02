"""
Configuration & notification REST endpoints.

Mount::

    from app.api.v1.config import router as config_router
    app.include_router(config_router, prefix="/api/v1/config", tags=["config"])

Static paths (/intervals, /import, /export, /templates, ...) must stay
before any future /{id} routes on this router.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.core.logging import reload_log_levels
from app.data_mgmt.auth import require_admin_if_configured
from app.core.notifications.dependencies import (
    get_notification_runtime_manager,
)
from app.core.notifications.runtime import (
    NotificationRuntimeManager,
)
from app.db.database import get_db, get_notification_db, get_read_db
from app.enums.check_type import list_check_types
from app.schemas.config import (
    AppConfigOut,
    AppConfigUpdate,
    NotificationChannelCreate,
    NotificationChannelOut,
    NotificationChannelUpdate,
    NotificationCreate,
    NotificationOut,
    NotificationTemplateCreate,
    NotificationTemplateOut,
    NotificationTemplateUpdate,
    NotificationUpdate,
)
from app.services import config as service
from app.services.config import get_check_intervals as load_check_intervals

router = APIRouter()

log = get_logger(__name__)

# ------------------------------------------------------------------
# Runtime / YAML bridge
# ------------------------------------------------------------------


@router.get("/intervals")
async def get_check_intervals():
    return load_check_intervals()


@router.get("/check-types")
async def get_check_types():
    """
    Check types the backend supports, with a short description each.

    The admin UI builds its check-type dropdowns from this instead of keeping
    its own list, so a type added to the CheckType enum shows up without a
    frontend change.
    """
    return list_check_types()


@router.post("/seed/import", dependencies=[Depends(require_admin_if_configured)])
async def seed_import(
    body: dict,
    mode: str = Query("merge", pattern="^(empty|merge|replace)$"),
    db: AsyncSession = Depends(get_db),
):
    """
    Seed Import — initialize or restore L1/L2 from a snapshot body.
    Query mode: empty | merge | replace
    """
    from app.services.seed_snapshot import import_snapshot

    try:
        return await import_snapshot(db, body, mode=mode)  # type: ignore[arg-type]
    except ValueError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e


@router.get("/seed/export")
async def seed_export(
    redact: bool = Query(True),
    db: AsyncSession = Depends(get_read_db),
):
    """Snapshot Export — download the current settings tree (not a runtime file write)."""
    from app.services.seed_snapshot import export_snapshot

    return await export_snapshot(db, redact=redact)


# ------------------------------------------------------------------
# App config (singleton)
# ------------------------------------------------------------------


@router.get("", response_model=AppConfigOut)
async def get_config(db: AsyncSession = Depends(get_read_db)):
    return await service.get_app_config(db)


@router.put("", response_model=AppConfigOut)
async def update_config(payload: AppConfigUpdate, db: AsyncSession = Depends(get_db)):
    result = await service.update_app_config(db, payload.config)
    # get_runtime_settings().reload_log_levels()
    reload_log_levels()
    return result


# ------------------------------------------------------------------
# Templates
# ------------------------------------------------------------------


@router.get("/templates", response_model=list[NotificationTemplateOut])
async def get_templates(db: AsyncSession = Depends(get_read_db)):
    return await service.list_templates(db)


@router.post(
    "/templates",
    response_model=NotificationTemplateOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_template(
    payload: NotificationTemplateCreate,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    # Pass schema to service — do NOT build ORM with model_dump() (avoids id issues)
    templ = await service.create_template(db, payload)
    await db.commit()
    runtime_manager.invalidate()
    return templ


@router.put("/templates/{template_id}", response_model=NotificationTemplateOut)
async def update_template(
    template_id: int,
    payload: NotificationTemplateUpdate,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    templ = await service.update_template(db, template_id, payload)
    await db.commit()
    runtime_manager.invalidate()
    return templ


@router.delete(
    "/templates/{template_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_template(
    template_id: int,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    await service.delete_template(db, template_id)
    await db.commit()
    runtime_manager.invalidate()


# ------------------------------------------------------------------
# Channels
# ------------------------------------------------------------------


@router.get("/channels", response_model=list[NotificationChannelOut])
async def get_channels(db: AsyncSession = Depends(get_read_db)):
    return await service.list_channels(db)


@router.post(
    "/channels",
    response_model=NotificationChannelOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_channel(
    payload: NotificationChannelCreate,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    channel = await service.create_channel(db, payload)
    await db.commit()
    runtime_manager.invalidate()
    return channel


@router.put("/channels/{channel_id}", response_model=NotificationChannelOut)
async def update_channel(
    channel_id: int,
    payload: NotificationChannelUpdate,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    channel = await service.update_channel(db, channel_id, payload)
    await db.commit()
    runtime_manager.invalidate()
    return channel


@router.delete(
    "/channels/{channel_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_channel(
    channel_id: int,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    await service.delete_channel(db, channel_id)
    await db.commit()
    runtime_manager.invalidate()


# ------------------------------------------------------------------
# Notifications
# ------------------------------------------------------------------


@router.get("/notifications", response_model=list[NotificationOut])
async def get_notifications(db: AsyncSession = Depends(get_read_db)):
    return await service.list_notifications(db)


# NEW: single-notification lookup. The frontend edit form needs this to
# prefill the (single-select) template and (multi-select) channel controls
# with the notification's current template_ids/channel_ids.
@router.get("/notifications/{notification_id}", response_model=NotificationOut)
async def get_notification(notification_id: int, db: AsyncSession = Depends(get_read_db)):
    obj = await service.get_notification(db, notification_id)
    if obj is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Notification not found")
    return obj


@router.post(
    "/notifications",
    response_model=NotificationOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_notification(
    payload: NotificationCreate,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    noti = await service.create_notification(db, payload)
    await db.commit()
    runtime_manager.invalidate()

    return noti


@router.put(
    "/notifications/{notification_id}",
    response_model=NotificationOut,
)
async def update_notification(
    notification_id: int,
    payload: NotificationUpdate,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    log.debug(f"notification_id={notification_id}")
    log.debug(f"payload = {payload}")
    noti = await service.update_notification(db, notification_id, payload)
    await db.commit()
    runtime_manager.invalidate()

    return noti


@router.delete(
    "/notifications/{notification_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_notification(
    notification_id: int,
    db: AsyncSession = Depends(get_notification_db),
    runtime_manager: NotificationRuntimeManager = Depends(get_notification_runtime_manager),
):
    await service.delete_notification(db, notification_id)
    await db.commit()
    runtime_manager.invalidate()


# ------------------------------------------------------------------
# SettingsProvider namespaces (P3)
# ------------------------------------------------------------------


@router.get("/public")
async def get_public_config(db: AsyncSession = Depends(get_read_db)):
    """Frontend-safe slice: scheduler read-only + ui + generation."""
    from app.core.settings_provider import get_settings_provider
    from app.services.settings_admin import get_settings_tree

    tree = await get_settings_tree(db)
    sp = get_settings_provider()
    return {
        "generation": sp.generation,
        "scheduler": tree.get("scheduler") or {},
        "ui": tree.get("ui") or {},
        "time_windows": {
            "maintenance": (tree.get("time_windows") or {}).get("maintenance") or {},
            "dnd": (tree.get("time_windows") or {}).get("dnd") or {},
        },
    }


@router.get("/settings")
async def get_all_settings(db: AsyncSession = Depends(get_read_db)):
    from app.services.settings_admin import get_settings_tree

    return await get_settings_tree(db)


@router.get("/proxies/usage")
async def proxy_usage(
    ids: str | None = Query(None, description="Comma-separated proxy IDs"),
    db: AsyncSession = Depends(get_read_db),
):
    """Return reference counts for proxies, keyed by stable proxy ID."""
    from app.services.settings_admin import get_proxy_usage

    proxy_ids = [value for value in (ids or "").split(",") if value] if ids is not None else None
    return await get_proxy_usage(db, proxy_ids)


@router.post("/settings/checkers/proxies/apply-changes")
async def apply_proxy_changes(
    body: dict,
    db: AsyncSession = Depends(get_db),
):
    """Delete proxies while atomically reassigning all entities that reference them."""
    from app.services.settings_admin import apply_proxy_changes as apply_changes

    proxies = body.get("proxies")
    replacements = body.get("replacements")
    if not isinstance(proxies, list) or not isinstance(replacements, dict):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "Expected 'proxies' array and 'replacements' object",
        )
    try:
        result = await apply_changes(db, proxies, replacements)
        reload_log_levels()
        return result
    except ValueError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e


@router.patch("/settings/{namespace}")
async def patch_settings(
    namespace: str,
    body: dict,
    expected_generation: int | None = Query(
        None,
        description="Refuse (409 stale_generation) unless the settings are still at this generation.",
    ),
    db: AsyncSession = Depends(get_db),
):
    from app.core.schedule_rules import ScheduleRuleError
    from app.services.settings_admin import StaleGenerationError, patch_settings_namespace

    if namespace == "ui" and isinstance(body, dict):
        update_check = body.get("update_check")
        if isinstance(update_check, dict) and str(update_check.get("mode") or "").lower() == "cron":
            from app.core.schedule_rules import validate_cron_expression

            update_check["cron"] = validate_cron_expression(
                str(update_check.get("cron") or ""),
                check_interval=True,
            )

    try:
        tree = await patch_settings_namespace(
            db, namespace, body, expected_generation=expected_generation
        )
        reload_log_levels()
    except StaleGenerationError as e:
        await db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={
                "code": "stale_generation",
                "expected": e.expected,
                "current": e.current,
            },
        ) from e
    except ScheduleRuleError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=e.to_detail()) from e
    except ValueError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e
    return tree.get(namespace) if namespace in tree else tree


# ------------------------------------------------------------------
# Schedule rules preview (read-only, no side effects)
# ------------------------------------------------------------------
@router.post("/schedule-rules/preview")
async def preview_schedule_rule(body: dict):
    """Validate a single rule and return next trigger windows + limits."""
    from zoneinfo import ZoneInfo

    from app.core.env_provider import get_env_provider
    from app.core.schedule_rules import (
        MAX_DURATION_MINUTES,
        MAX_RULES,
        TYPE_CRON_WINDOW,
        TYPE_TIME_WINDOW,
        ScheduleRuleError,
        canonical_rule_type,
        cron_min_interval_minutes,
        normalize_schedule_block,
        preview_triggers,
        validate_cron_expression,
        parse_window_schedule,
    )

    tz_name = get_env_provider().get("TZ", "Asia/Shanghai")
    limits = {
        "min_interval_minutes": cron_min_interval_minutes(),
        "max_duration_minutes": MAX_DURATION_MINUTES,
        "max_rules": MAX_RULES,
    }
    base = {
        "valid": False,
        "normalized": None,
        "timezone": tz_name,
        "limits": limits,
        "next": [],
        "warnings": [],
        "errors": [],
    }
    rtype = canonical_rule_type((body or {}).get("type"))
    try:
        if rtype == TYPE_CRON_WINDOW:
            expr = validate_cron_expression(
                str(body.get("expression") or ""),
                check_interval=True,
            )
            duration = int(body.get("duration_minutes") or 0)
            if duration < 1 or duration > MAX_DURATION_MINUTES:
                raise ScheduleRuleError(
                    "duration_invalid" if duration < 1 else "duration_too_long",
                    field="duration_minutes",
                )
            block = normalize_schedule_block(
                {
                    "enabled": True,
                    "rules": [
                        {
                            "type": TYPE_CRON_WINDOW,
                            "expression": expr,
                            "duration_minutes": duration,
                        }
                    ],
                },
                strict=True,
            )
            rule = block.rules[0]
            next_rows = preview_triggers(
                rule.expression or expr,
                rule.duration_minutes or duration,
                count=5,
                tz=ZoneInfo(tz_name),
            )
            base.update(
                {
                    "valid": True,
                    "normalized": rule.to_dict(),
                    "next": [
                        {"start": r["start_local"], "end": r["end_local"]}
                        for r in next_rows
                    ],
                    "warnings": block.warnings,
                }
            )
            return base
        if rtype == TYPE_TIME_WINDOW:
            schedule = str(body.get("schedule") or "")
            parse_window_schedule(schedule)
            block = normalize_schedule_block(
                {
                    "enabled": True,
                    "rules": [{"type": TYPE_TIME_WINDOW, "schedule": schedule}],
                },
                strict=True,
            )
            rule = block.rules[0]
            base.update(
                {
                    "valid": True,
                    "normalized": rule.to_dict(),
                    "next": [],
                    "warnings": block.warnings,
                }
            )
            return base
        raise ScheduleRuleError(
            "rule_type_invalid",
            field="type",
            message="type must be 'time_window' or 'cron_window'",
        )
    except ScheduleRuleError as e:
        base["errors"] = [e.to_detail()]
        return base
    except Exception as e:  # pragma: no cover
        base["errors"] = [{"code": "cron_value_invalid", "message": str(e)}]
        return base


@router.post("/docker-hosts/test", dependencies=[Depends(require_admin_if_configured)])
async def test_docker_host(body: dict | None = None):
    """Probe a Docker host definition (socket or tcp/http) without saving.

    Body: {connection_type, endpoint, timeout?} — same shape as one
    checkers.docker_hosts entry (id/name optional).
    """
    from app.checks.docker_container import docker_api_request

    body = body or {}
    host = {
        "connection_type": body.get("connection_type") or "socket",
        "endpoint": body.get("endpoint") or "",
    }
    if not str(host["endpoint"]).strip():
        raise HTTPException(status_code=400, detail="endpoint is required")
    timeout = float(body.get("timeout") or 5)
    try:
        code, payload = await docker_api_request(host, "/version", timeout=timeout)
    except Exception as e:
        return {"ok": False, "error": str(e)}
    if code >= 400:
        return {"ok": False, "error": f"HTTP {code}", "detail": payload}
    return {"ok": True, "version": payload if isinstance(payload, dict) else {"raw": payload}}
