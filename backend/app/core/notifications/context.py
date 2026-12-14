from __future__ import annotations

from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from app.core.env_provider import get_env_provider
from app.core.meta import get_meta
from app.core.models.check_result import CheckResult
from app.enums.status_type import Status

env = get_env_provider()

TZ = ZoneInfo(env.get("TZ", "Asia/Shanghai"))

# Maps a check's Status to the same {info, warning, error} vocabulary
# build_context_lite's callers already choose by hand today (each inline
# notify_lite call picks "INFO"/"ERROR" itself). Centralized here so every
# checker's templates get a consistent ${level} regardless of which
# checker produced the result, instead of each one wording it slightly
# differently. Anything not listed (a future Status value) defaults to
# "info" rather than raising -- a template placeholder rendering as a
# mild default beats a notification failing to send at all.
_LEVEL_BY_STATUS: dict[Status, str] = {
    Status.ABNORMAL: "error",
    Status.NORMAL: "info",
    Status.MAINTENANCE: "info",
    Status.DND: "info",
    Status.CHANGE_DETECTED: "warning",
    Status.PAUSED: "info",
    Status.MUTED: "info",
    Status.UNKNOWN: "warning",
}


def level_for_status(status: Status) -> str:
    return _LEVEL_BY_STATUS.get(status, "info")


def _common_context() -> dict[str, Any]:
    meta = get_meta(env)  # same source as the System Information page: env override, then the image's build-info
    return {
        "time": datetime.now(TZ).isoformat(),
        "build_time": meta["build_time"] or None,
        "production_mode": env.get("PRODUCTION_MODE") or env.get("production_mode"),
        "version": meta["version"],
        "app_name": env.get("APP_NAME") or env.get("app_name"),
    }


def _merge_context(
    values: dict[str, Any],
    overrides: dict[str, Any],
) -> dict[str, Any]:
    context = _common_context()
    context.update(values)
    context.update(overrides)
    return context


def build_context(
    entity: dict[str, Any],
    result: CheckResult,
    **kwargs: Any,
) -> dict[str, Any]:
    """
    Build the template context for the rich notify() path.

    Was hardcoded to change-detection's own field names
    (current_change_key/last_change_key) -- fine when notify() only ever
    ran for change-detection, a problem the moment any other checker
    routes through it, since a down/recovery/alert result's `data` dict
    has entirely different fields (whatever that checker chose to put
    there).

    Generalized: result.data is spread into the context first (so ANY
    field a checker's `data` dict happens to carry becomes a usable
    ${...} placeholder in that checker's own template, with no changes
    needed here every time a new checker starts using this path), then
    the well-known keys below are applied on top -- deliberately in that
    order, so a checker's own data can't accidentally shadow entity_id/
    event/message/etc. by reusing one of those names.

    latest/previous/title/watch_title are kept as explicit change-
    detection aliases (still pulled from result.data) rather than
    dropped, so every notification template already stored in the DB for
    CHANGE_DETECTED keeps rendering exactly as before -- this function
    getting more general must not be a breaking change for the one path
    already relying on it.
    """
    result_data = result.data

    return _merge_context(
        {
            **result_data,
            "title": result_data.get("title"),
            "entity_id": entity.get("id", "0"),
            "entity_name": entity.get("name", "noname"),
            "watch_url": entity.get("url", "url"),
            "latest": result_data.get("current_change_key"),
            "previous": result_data.get("last_change_key"),
            "event": result.event,
            "message": result.message,
            "level": level_for_status(result.status),
            "watch_title": result_data.get("title"),
        },
        kwargs,
    )


def build_context_lite(
    data: dict[str, Any],
    **kwargs: Any,
) -> dict[str, Any]:
    return _merge_context(
        {
            "title": data.get("title"),
            "level": data.get("level", "info"),
            "content": data.get("content", ""),
        },
        kwargs,
    )