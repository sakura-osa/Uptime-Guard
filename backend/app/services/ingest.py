from datetime import datetime
from zoneinfo import ZoneInfo

from sqlalchemy import select

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.db.database import AsyncSession
from app.db.models import Entity, History
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status
from app.services.change_event_service import record_change_event
from app.services.ingest_service import on_check_completed
from app.utils.datetime import normalize_time

TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))

log = get_logger(__name__)

# TZ = ZoneInfo("Asia/Shanghai")

cfg = get_runtime_settings()


def _should_apply_entity_change_key(entity, method, key) -> bool:
    """
    Decide whether incoming change_key may update entity.last_change_*.

    History always records the payload as-is; this only gates the entity columns.

    - CHANGE_DETECTION / CONTENT_MATCH: never apply keys posted by HTTP reachability
      (change_method HTTP_GET / http / …) — those are status codes (e.g. "200").
    - Optional safety: for those check_types, ignore pure 3-digit HTTP status keys
      unless method looks like a content fingerprint (change/etag/hash/timestamp).
    """
    if key is None or str(key).strip() == "":
        return False
    ct = (getattr(entity, "check_type", None) or "").strip().upper()
    m = str(method or "").strip().lower()

    contentish = {"CHANGE_DETECTION", "CONTENT_MATCH"}
    httpish_methods = {
        "http_get",
        "http",
        "get",
        "http_status",
        "http_latency",
        "http_header",
        "http_proxy",
    }
    # ChangeType enum values may be "HTTP_GET" etc.
    if m.replace("-", "_") in httpish_methods or m in httpish_methods:
        if ct in contentish:
            return False

    # Safety net: CD/CONTENT must not store bare HTTP status codes from any method
    # except explicit content methods.
    if ct in contentish:
        ks = str(key).strip()
        if ks.isdigit() and 100 <= int(ks) <= 599:
            content_methods = (
                "changedetection",
                "change_detection",
                "etag",
                "hash",
                "timestamp",
                "content",
            )
            if not any(x in m for x in content_methods):
                log.warning(
                    "skip entity last_change_key=%r for %s entity_id=%s method=%r "
                    "(looks like HTTP status, not content fingerprint)",
                    ks,
                    ct,
                    getattr(entity, "id", None),
                    method,
                )
                return False
    return True


# Only entrance for history records
async def ingest_service(db: AsyncSession, data: dict):

    # Move clean up to app.tasks.cleanup_task.py
    # retain_hours = int(cfg.get("history_retention_hours", 72))

    # await db.execute(
    #     delete(History)
    #     .where(
    #         History.check_time <
    #         now - timedelta(hours=retain_hours)
    #     )
    # )
    now = datetime.now(TZ)

    # `scheduled_at` is optional and is supplied only by the per-target
    # scheduler. It represents the wall-clock time to which the status/stat
    # segment belongs. Raw History intentionally keeps the actual ingest time
    # (`now`) so delayed execution remains auditable.
    segment_time = now
    raw_scheduled_at = data.get("scheduled_at")
    if raw_scheduled_at:
        try:
            if isinstance(raw_scheduled_at, str):
                segment_time = datetime.fromisoformat(raw_scheduled_at.replace("Z", "+00:00"))
            elif isinstance(raw_scheduled_at, datetime):
                segment_time = raw_scheduled_at
            segment_time = normalize_time(segment_time)
        except (TypeError, ValueError):
            log.warning(
                "Invalid scheduled_at=%r for entity_id=%s; using ingest time",
                raw_scheduled_at,
                data.get("entity_id"),
            )
            segment_time = now

    # Lock the entity before accepting a check result. This serializes ingest
    # with pause updates: a result either commits before the pause, or observes
    # check_enabled=False and is discarded. PAUSED records remain allowed.
    result = await db.execute(
        select(Entity).where(Entity.id == data["entity_id"]).with_for_update(of=Entity)
    )
    entity = result.scalar_one_or_none()
    status = data["status"]
    message = data.get("message", "")

    if entity and not entity.check_enabled and int(status) != Status.PAUSED.value:
        log.info(
            "Discard stale check result for paused entity_id=%s status=%s",
            entity.id,
            status,
        )
        await db.rollback()
        return {"success": True, "skipped": "entity_paused"}
    if entity:
        method = data.get("change_method")
        incoming_key = data.get("change_key")
        input_time = data.get("last_change_time")

        # ------------------------------------------------------------------
        # entity.last_change_key / method / time
        # Only update when a real key change occurs (design intent):
        #   e.g. HTTP 200→204, version bump, remote timestamp change.
        # - History row still stores this probe's change_key as-is (status code etc.).
        # - Empty/missing change_key → leave entity last_change_* untouched.
        # - Same key as stored → no entity write (avoids noise & false CD triggers).
        # ------------------------------------------------------------------
        key_for_age = entity.last_change_key  # used below for max-age logs
        change_event = None
        # Treat blank as "not extracted this probe"
        if incoming_key is not None and str(incoming_key).strip() != "":
            new_key = str(incoming_key).strip()
            if not _should_apply_entity_change_key(entity, method, new_key):
                log.debug(
                    "entity last_change_* not applied entity_id=%s key=%r method=%s check_type=%s",
                    entity.id,
                    new_key,
                    method,
                    getattr(entity, "check_type", None),
                )
            else:
                prev_key = entity.last_change_key
                prev_s = str(prev_key).strip() if prev_key not in (None, "") else None
                if prev_s != new_key:
                    entity.last_change_key = new_key
                    if method is not None:
                        entity.last_change_method = method
                    if input_time:
                        if isinstance(input_time, str):
                            input_time = datetime.fromisoformat(input_time.replace("Z", "+00:00"))
                        entity.last_change_time = normalize_time(input_time)
                    else:
                        entity.last_change_time = now
                    key_for_age = new_key
                    if (
                        (getattr(entity, "check_type", None) or "").strip().upper()
                        == "CHANGE_DETECTION"
                        and prev_s is not None
                    ):
                        event_time = input_time if input_time else now
                        change_event = {
                            "occurred_at": normalize_time(event_time),
                            "previous_key": prev_s,
                            "current_key": new_key,
                            "change_method": method,
                            "message": message,
                        }
                    log.info(
                        "last_change_* updated entity_id=%s %r → %r method=%s",
                        entity.id,
                        prev_s,
                        new_key,
                        method,
                    )
                # else: key unchanged — do not touch last_change_key/method/time
        method = method if method is not None else entity.last_change_method
        key = key_for_age
        #
        # Max age check (based on last *key-change* time, not every probe)
        #
        if entity.last_change_time:
            last_time = normalize_time(entity.last_change_time)
            age = int((now - last_time).total_seconds() / 60)
            log.debug(f"URL={entity.url}")
            log.debug(f"method={method}")
            log.debug(f"key={key}")
            log.debug(f"last_change_time={last_time}")
            log.debug(f"age={age}")
            log.debug(f"max_age={entity.max_age_minutes}\n")
            #
            # max_age_minutes:
            #   0 / None → disabled (no expiry judgment)
            #   >0 → ABNORMAL when age since last_change_time exceeds limit
            # Applies to any check that maintains last_change_time (HTTP_TIMESTAMP,
            # CHANGE_DETECTION keys, HTTP status-code keys, etag/hash, …).
            # Soft states: skip override (maintenance/paused/dnd/muted).
            max_age = entity.max_age_minutes
            try:
                max_age = int(max_age) if max_age is not None else 0
            except (TypeError, ValueError):
                max_age = 0
            if (
                max_age > 0
                and age > max_age
                and status
                not in (
                    Status.MAINTENANCE,
                    Status.PAUSED,
                    Status.DND,
                    Status.MUTED,
                )
            ):
                status = Status.ABNORMAL.value
                message = (
                    f"{mp.MSG_ABNORMAL}Data expired age={age}m limit={max_age}m method={method}"
                )
    if change_event is not None:
        await record_change_event(
            db,
            entity_id=data["entity_id"],
            **change_event,
        )

    db.add(
        History(
            entity_id=data["entity_id"],
            status=int(status if status is not None else Status.NORMAL),
            message=message,
            response_time_ms=data.get("response_time_ms", 0),
            change_method=data.get("change_method"),
            change_key=data.get("change_key"),
        )
    )
    # -----------------------------------
    # Populate data aggregation records.
    # -----------------------------------
    await on_check_completed(
        db,
        entity_id=data["entity_id"],
        interval_seconds=entity.interval,
        status=status,
        check_time=segment_time,
        message=message,
        response_time_ms=data.get("response_time_ms", 0),
    )

    await db.commit()

    return {"success": True}
