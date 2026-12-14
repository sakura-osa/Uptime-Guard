"""
Entity domain service — async DB access + business rules.

Matches the project's AsyncSession style (see load_entity_history_by_timespan, etc.).
"""

from __future__ import annotations

import builtins
import logging
import math
import time
from collections import defaultdict
from datetime import datetime, timezone
from urllib.parse import urlparse

from fastapi import HTTPException, status
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.check_control import check_control_lock, check_enabled_change, set_entities_paused
from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.db.repository import (
    get_entity_tree_query,
    list_enabled_entities_query,
    load_history_by_timespan_of_entities,
    load_history_by_timespan_query,
)
from app.enums.check_type import CheckType
from app.enums.status_type import Status
from app.schemas.entity import EntityControlsUpdate, EntityCreate, EntityUpdate
from app.services.compress_adapter import compress_blocks_safe
from app.services.notify_gate import (
    controls_payload,
    get_notify_runtime,
    group_controls_payload,
)

try:
    from app.db.models import Entity
except ImportError:
    from app.models import Entity  # type: ignore


log = get_logger(__name__)
cfg = get_runtime_settings()

# Keep in lockstep with app.enums.check_type.CheckType — never maintain a
# second hand-written list (new checkers were rejected with 422 until listed).
ALLOWED_CHECK_TYPES = frozenset(ct.value for ct in CheckType)

ALLOWED_PROXY_MODES = frozenset({"off", "default", "custom"})

# ----------------------------------------------------------------------
# Module-level constants/helpers for compress_blocks().
# Hoisted out of merge_group() so they are built once per import instead
# of being re-created on every single group merged. Logic is unchanged
# from the original nested-closure version.
# ----------------------------------------------------------------------

_MERGE_STATUS_PRIORITY = (
    Status.CHANGE_DETECTED.value,
    Status.ABNORMAL.value,
    Status.MAINTENANCE.value,
    Status.PAUSED.value,
    Status.MUTED.value,
    Status.DND.value,
)

# Rank lookup for merge_group's single pass. A dict .get() avoids calling
# tuple.index() + catching ValueError on every block — NORMAL (the most
# common status in real history data) is NOT in _MERGE_STATUS_PRIORITY, so
# an index()/except approach would raise-and-catch a ValueError for nearly
# every block. Exceptions are notably more expensive than a dict miss in
# CPython, so that pattern would fight the single-pass optimization instead
# of helping it. _RANK_DEFAULT is intentionally worse (larger) than any
# explicit rank, matching the old "priority = inf" fallback.
_MERGE_STATUS_RANK = {code: i for i, code in enumerate(_MERGE_STATUS_PRIORITY)}
_MERGE_STATUS_RANK_DEFAULT = len(_MERGE_STATUS_PRIORITY)

_MERGE_NORMAL_LIKE_STATUSES = (Status.NORMAL.value, Status.MUTED.value)

# Latency only from real probes (align with frontend latencySeries):
#   exclude MAINTENANCE / PAUSED (no probe → ~0ms noise)
#   keep DND / MUTED / NORMAL / ABNORMAL / CHANGE_DETECTED (probe still runs)
_LATENCY_SKIP_STATUSES = frozenset({Status.MAINTENANCE.value, Status.PAUSED.value})


def _block_status(b) -> int:
    try:
        return int(b.get("status"))
    except (TypeError, ValueError):
        return Status.ABNORMAL.value


def _block_weight(b) -> int:
    """
    Defensive weight coercion — keep ALL three guards from the original:
    int() cast, non-numeric fallback, and negative-value fallback. Do not
    replace call sites with a bare `b.get("count", 1) or 1`: that silently
    drops these guards and can raise (e.g. `int + str`) or produce negative
    weights if upstream data is ever malformed.
    """
    try:
        n = int(b.get("count") or 1)
        return n if n > 0 else 1
    except (TypeError, ValueError):
        return 1


def _block_latency_eligible(b) -> bool:
    return _block_status(b) not in _LATENCY_SKIP_STATUSES


def _extract_ms(b, *keys):
    for key in keys:
        v = b.get(key)
        if v is None:
            continue
        try:
            n = float(v)
        except (TypeError, ValueError):
            continue
        if n >= 0:
            return n
    return None


def _row_to_block(row) -> dict:
    """
    Shared row -> raw block conversion used by both single-entity and
    multi-entity history formatting.

    Keep the int() casts and the getattr(..., default) fallback on
    response_time_ms: some check types may not populate that column, and
    this function's output is sometimes consumed directly (not only via
    compress_blocks/merge_group), so it must be self-consistent on its own.
    """
    return {
        "status": int(row.status),
        "time": row.check_time.isoformat(),
        "message": row.message or "",
        "response_time_ms": int(getattr(row, "response_time_ms", 0) or 0),
    }


# ======================================================================
# History / tree helpers (existing dashboard logic)
# ======================================================================


def _get_inf_param(name, default):
    value = cfg.get(name, default)
    try:
        return int(value)
    except (ValueError, TypeError):
        log.warning("Invalid %s=%s, fallback to %s", name, value, default)
        return default


def _normalize_history_params(
    hours: int,
    max_blocks: int | None,
    entity_ids: list[int] | None = None,
):
    timespan_hours = _get_inf_param("timespan_hours", 6)
    default_max_blocks = _get_inf_param("max_blocks", 72)

    if timespan_hours <= 0:
        log.warning("Invalid timespan_hours=%s, fallback to 6", timespan_hours)
        timespan_hours = 6

    if hours == 0:
        hours = timespan_hours

    if max_blocks is None:
        max_blocks = default_max_blocks

    if max_blocks < 30:
        log.warning("max_blocks too small, adjusted to 30, entity_ids=%s", entity_ids)
        max_blocks = 30
    elif max_blocks > 1000:
        log.warning("max_blocks too large, adjusted to 1000, entity_ids=%s", entity_ids)
        max_blocks = 1000

    return hours, max_blocks


def _format_history_response(rows, entity_id: int | None, max_blocks: int | None):
    if not rows:
        return {
            "url": None,
            "name": None,
            "description": None,
            "blocks": [],
            "last_checked": None,
            "check_type": None,
            "last_change_method": None,
            "last_change_key": None,
            "last_change_time": None,
            "criteria_type": None,
            "group_id": None,
            "max_age_minutes": 0,
        }

    entity = rows[0]
    blocks = [_row_to_block(row) for row in rows]

    if max_blocks and max_blocks > 0:
        blocks = compress_blocks_safe(blocks, max_blocks, entity_id)

    return {
        "url": entity.url,
        "name": entity.name,
        "description": entity.description,
        "blocks": blocks,
        "last_checked": rows[-1].check_time.isoformat(),
        "check_type": entity.check_type,
        "last_change_method": entity.last_change_method,
        "last_change_key": entity.last_change_key,
        "last_change_time": entity.last_change_time,
        "criteria_type": entity.criteria_type,
        "group_id": entity.group_id,
        "max_age_minutes": entity.max_age_minutes or 0,
    }


def _format_entities_history(rows, max_blocks):
    if not rows:
        return []

    debug_perf = log.isEnabledFor(logging.DEBUG)
    t0 = time.perf_counter() if debug_perf else None

    entities = defaultdict(list)
    for row in rows:
        entities[row.id].append(row)

    result = []
    for entity_id, entity_rows in entities.items():
        blocks = [_row_to_block(row) for row in entity_rows]

        # IMPORTANT: call compress_blocks whenever max_blocks is set, same as
        # _format_history_response — do NOT gate this on len(blocks) >
        # max_blocks. compress_blocks() still runs every block through
        # merge_group() even when total <= max_blocks (see its own
        # short-circuit branch): that's what adds count/abnormal_count/
        # cd_count/normal_count/start_time/event_time/latency_* and coerces
        # status to int. Skipping the call for "small" entities returns a
        # different, thinner shape than "large" entities get — a real bug,
        # not an optimization.
        if max_blocks:
            blocks = compress_blocks_safe(blocks, max_blocks, target_id=entity_id)

        entity = entity_rows[0]
        result.append(
            {
                "id": entity.id,
                "url": entity.url,
                "name": entity.name,
                "description": entity.description,
                "blocks": blocks,
                "last_checked": entity_rows[-1].check_time.isoformat(),
                "check_type": entity.check_type,
                "last_change_method": entity.last_change_method,
                "last_change_key": entity.last_change_key,
                "last_change_time": entity.last_change_time,
                "criteria_type": entity.criteria_type,
                "group_id": entity.group_id,
                "max_age_minutes": entity.max_age_minutes or 0,
            }
        )

    if debug_perf:
        log.debug(
            "[PERF] format_entities_history total=%.1fms rows=%d entities=%d",
            (time.perf_counter() - t0) * 1000,
            len(rows),
            len(entities),
        )

    return result


async def load_entities_history_by_timespan(
    db: AsyncSession,
    entity_ids: list[int],
    hours: int,
    max_blocks: int | None = None,
):
    hours, max_blocks = _normalize_history_params(hours, max_blocks, entity_ids)
    result = await db.execute(load_history_by_timespan_of_entities(entity_ids, hours))
    rows = result.all()
    return _format_entities_history(rows, max_blocks)


async def load_entity_history_by_timespan(
    db: AsyncSession,
    entity_id: int,
    hours: int,
    max_blocks: int | None = None,
):
    hours, max_blocks = _normalize_history_params(hours, max_blocks, entity_id)
    result = await db.execute(load_history_by_timespan_query(entity_id, hours))
    rows = result.all()
    return _format_history_response(rows, entity_id, max_blocks)


def compress_blocks(blocks: list, max_blocks: int) -> list:
    if not blocks:
        return []

    def merge_group(group: list) -> dict:
        """
        Collapse a window of history points into one display block.

        Priority (same as before for legacy statuses, then soft states):
          CHANGE_DETECTED > ABNORMAL > MAINTENANCE > PAUSED > MUTED > DND > last

        Single pass over `group` (previously up to ~11 separate passes:
        priority search across up to 6 status codes + 4 sum() generator
        scans + 1 latency scan). Every per-block quantity used below is
        computed once per block, in the same iteration order as before, so
        results are identical to the original multi-pass version.
        """
        start_time = group[0].get("time")
        end_time = group[-1].get("time")

        selected = group[-1]
        selected_rank = _MERGE_STATUS_RANK_DEFAULT

        total_w = 0
        abnormal_w = 0
        cd_w = 0
        normal_w = 0

        last_non_empty_message = None

        avg_samples = []  # (avg_ms, weight)
        max_candidates = []
        last_ms = None

        for b in group:
            block_status = _block_status(b)
            weight = _block_weight(b)

            # --- status priority (dict lookup, no exceptions on the hot path) ---
            rank = _MERGE_STATUS_RANK.get(block_status, _MERGE_STATUS_RANK_DEFAULT)
            if rank < selected_rank:
                selected = b
                selected_rank = rank

            # --- weighted counters ---
            total_w += weight
            if block_status == Status.ABNORMAL.value:
                abnormal_w += weight
            if block_status == Status.CHANGE_DETECTED.value:
                cd_w += weight
            if block_status in _MERGE_NORMAL_LIKE_STATUSES:
                normal_w += weight

            # --- last non-empty message (forward scan == reversed-scan's first hit) ---
            message = b.get("message")
            if isinstance(message, str) and message.strip():
                last_non_empty_message = message

            # --- latency (skip MAINTENANCE / PAUSED, no real probe there) ---
            if block_status in _LATENCY_SKIP_STATUSES:
                continue

            avg_v = _extract_ms(b, "latency_avg_ms", "response_time_ms", "latency_last_ms")
            max_v = _extract_ms(b, "latency_max_ms", "response_time_ms", "latency_avg_ms")
            last_v = _extract_ms(b, "latency_last_ms", "response_time_ms", "latency_avg_ms")
            if avg_v is not None:
                avg_samples.append((avg_v, weight))
            if max_v is not None:
                max_candidates.append(max_v)
            if last_v is not None:
                last_ms = last_v  # chronological last among eligible samples

        status = _block_status(selected)

        # Message: prefer selected block; else last non-empty in window
        # (same result as the old reversed() scan for NORMAL windows)
        message = selected.get("message")
        if not (isinstance(message, str) and message.strip()):
            message = last_non_empty_message

        event_time = selected.get("time") or end_time

        latency_avg_ms = None
        latency_max_ms = None
        latency_last_ms = None
        if avg_samples:
            wsum = sum(w for _, w in avg_samples) or 1
            latency_avg_ms = round(sum(ms * w for ms, w in avg_samples) / wsum, 1)
        if max_candidates:
            latency_max_ms = round(max(max_candidates), 1)
        if last_ms is not None:
            latency_last_ms = round(last_ms, 1)
        # If only one metric present, fill the rest so consumers always see a value
        if latency_avg_ms is not None:
            if latency_max_ms is None:
                latency_max_ms = latency_avg_ms
            if latency_last_ms is None:
                latency_last_ms = latency_avg_ms

        out = {
            "status": status,
            "start_time": start_time,
            "time": end_time,
            "event_time": event_time,
            "message": message,
            # Total raw samples in this bin (sum of weights; not just len after re-compress)
            "count": total_w,
            # Accurate KPI counters (not "whole bin counted as selected status")
            "abnormal_count": abnormal_w,
            "cd_count": cd_w,
            "normal_count": normal_w,
        }
        if latency_avg_ms is not None:
            out["latency_avg_ms"] = latency_avg_ms
            out["latency_max_ms"] = latency_max_ms
            out["latency_last_ms"] = latency_last_ms
            # Keep response_time_ms as last for simple consumers
            out["response_time_ms"] = int(latency_last_ms)
        return out

    total = len(blocks)
    if total <= max_blocks:
        return [merge_group([block]) for block in blocks]

    group_size = math.ceil(total / max_blocks)
    result = []
    for i in range(0, total, group_size):
        group = blocks[i : i + group_size]
        result.append(merge_group(group))
    return result


async def get_entity_tree(db: AsyncSession):
    result = await db.execute(get_entity_tree_query())
    groups = result.scalars().unique().all()
    runtime = get_notify_runtime()
    return [group_to_tree(group, runtime) for group in groups]


async def load_enabled_entities(db: AsyncSession):
    result = await db.execute(list_enabled_entities_query())
    return result.scalars().all()


def entity_brief_dict(entity, group=None, runtime=None):
    runtime = runtime or get_notify_runtime()
    payload = controls_payload(entity, group, runtime)
    return {
        "id": entity.id,
        "url": entity.url,
        "icon_url": entity.icon_url,
        "name": entity.name,
        "description": entity.description,
        "check_type": entity.check_type,
        "max_age_minutes": entity.max_age_minutes,
        "group_id": entity.group_id,
        "tags": entity.tags,
        "proxy_mode": entity.proxy_mode,
        "proxy_id": entity.proxy_id,
        **payload,
    }


def entity_out_dict(entity, runtime=None):
    runtime = runtime or get_notify_runtime()
    payload = controls_payload(entity, entity.group, runtime)
    return {
        "id": entity.id,
        "url": entity.url,
        "name": entity.name,
        "description": entity.description,
        "check_type": entity.check_type,
        "max_age_minutes": entity.max_age_minutes,
        "icon_url": entity.icon_url,
        "group_id": entity.group_id,
        "tags": entity.tags,
        "criteria": entity.criteria,
        "criteria_type": entity.criteria_type,
        "proxy_mode": entity.proxy_mode,
        "proxy_id": entity.proxy_id,
        # TODO: these 3 fields only maintained by backend worker
        # "last_change_time": entity.last_change_time,
        # "last_change_method": entity.last_change_method,
        # "last_change_key": entity.last_change_key,
        "created_at": entity.created_at,
        "updated_at": entity.updated_at,
        **payload,
    }


def group_to_tree(group, runtime=None):
    runtime = runtime or get_notify_runtime()
    group_payload = group_controls_payload(group, runtime)
    return {
        "id": group.id,
        "name": group.name,
        "description": group.description,
        "icon_url": group.icon_url,
        "tags": group.tags,
        "is_enabled": group.is_enabled,
        "check_enabled": group.check_enabled,
        "notify_enabled": group.notify_enabled,
        "check_effective": group_payload["check_effective"],
        "notify_effective": group_payload["notify_effective"],
        "notify_blocked_reason": group_payload["notify_blocked_reason"],
        "entities": [entity_brief_dict(e, group, runtime) for e in group.entities if e.enabled],
    }


# ======================================================================
# Entity CRUD (async — AsyncSession)
# ======================================================================
UNGROUPED_GROUP_ID = 1000


class EntityService:
    """All public methods are async. Pass AsyncSession only."""

    def __init__(self, db: AsyncSession):
        self.db = db

    @staticmethod
    def _apply_filters(
        stmt,
        *,
        group_id: int | None = None,
        enabled: bool | None = None,
        check_enabled: bool | None = None,
        notify_enabled: bool | None = None,
        check_type: str | None = None,
        q: str | None = None,
    ):
        """Shared WHERE-clause builder for list()/count()."""
        if group_id is not None:
            stmt = stmt.where(Entity.group_id == group_id)
        if enabled is not None:
            stmt = stmt.where(Entity.enabled.is_(enabled))
        if check_enabled is not None:
            stmt = stmt.where(Entity.check_enabled.is_(check_enabled))
        if notify_enabled is not None:
            stmt = stmt.where(Entity.notify_enabled.is_(notify_enabled))
        if check_type:
            stmt = stmt.where(Entity.check_type == check_type)
        if q:
            like = f"%{q.strip()}%"
            stmt = stmt.where(
                or_(
                    Entity.name.ilike(like),
                    Entity.url.ilike(like),
                    Entity.tags.ilike(like),
                    Entity.description.ilike(like),
                )
            )
        return stmt

    async def list(
        self,
        *,
        group_id: int | None = None,
        enabled: bool | None = None,
        check_enabled: bool | None = None,
        notify_enabled: bool | None = None,
        check_type: str | None = None,
        q: str | None = None,
        offset: int = 0,
        limit: int = 200,
    ) -> builtins.list[Entity]:
        stmt = self._apply_filters(
            select(Entity),
            group_id=group_id,
            enabled=enabled,
            check_enabled=check_enabled,
            notify_enabled=notify_enabled,
            check_type=check_type,
            q=q,
        )
        stmt = stmt.order_by(Entity.id.desc()).offset(max(0, offset)).limit(min(max(1, limit), 500))
        result = await self.db.scalars(stmt)
        return list(result.all())

    async def count(
        self,
        *,
        group_id: int | None = None,
        enabled: bool | None = None,
        check_enabled: bool | None = None,
        notify_enabled: bool | None = None,
        check_type: str | None = None,
        q: str | None = None,
    ) -> int:
        stmt = self._apply_filters(
            select(func.count()).select_from(Entity),
            group_id=group_id,
            enabled=enabled,
            check_enabled=check_enabled,
            notify_enabled=notify_enabled,
            check_type=check_type,
            q=q,
        )
        total = await self.db.scalar(stmt)
        return int(total or 0)

    async def get(self, entity_id: int) -> Entity:
        result = await self.db.execute(
            select(Entity).where(Entity.id == entity_id).options(selectinload(Entity.group))
        )
        obj = result.scalar_one_or_none()
        if obj is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Entity {entity_id} not found",
            )
        return obj

    async def get_optional(self, entity_id: int) -> Entity | None:
        return await self.db.get(Entity, entity_id)

    async def create(self, data: EntityCreate) -> Entity:
        self._validate_create_or_update(data)

        now = datetime.now(timezone.utc)
        obj = Entity(
            url=data.url.strip(),
            name=data.name,
            description=data.description,
            enabled=data.enabled,
            check_enabled=data.check_enabled,
            notify_enabled=data.notify_enabled,
            dnd_exempt=getattr(data, "dnd_exempt", False),
            check_type=data.check_type,
            interval=data.interval,
            max_age_minutes=data.max_age_minutes,
            icon_url=data.icon_url,
            group_id=data.group_id if data.group_id is not None else UNGROUPED_GROUP_ID,
            tags=data.tags,
            criteria=data.criteria,
            criteria_type=data.criteria_type,
            proxy_mode=data.proxy_mode or "off",
            proxy_id=data.proxy_id,
            created_at=now,
            updated_at=now,
            # TODO: using the default values or keep them None
            # last_change_time=now,
            # last_change_method="API",
            # last_change_key="create",
        )
        self.db.add(obj)
        await self.db.commit()
        await self.db.refresh(obj)
        return obj

    async def update(self, entity_id: int, data: EntityUpdate) -> Entity:
        obj = await self.get(entity_id)
        payload = data.model_dump(exclude_unset=True)

        if not payload:
            return obj

        if "url" in payload and payload["url"] is not None:
            payload["url"] = str(payload["url"]).strip()
            self._validate_url(payload["url"])

        if "check_type" in payload and payload["check_type"] is not None:
            self._validate_check_type(payload["check_type"])

        effective_check_type = payload.get("check_type", obj.check_type)
        effective_interval = payload.get("interval", obj.interval)
        effective_max_age = payload.get("max_age_minutes", obj.max_age_minutes)
        self._validate_age_interval(
            effective_check_type,
            effective_interval,
            effective_max_age,
        )
        if "proxy_mode" in payload or "proxy_id" in payload:
            effective_proxy_mode = payload.get("proxy_mode", obj.proxy_mode)
            effective_proxy_id = payload.get("proxy_id", obj.proxy_id)
            self._validate_proxy_mode(effective_proxy_mode, effective_proxy_id)
            if "proxy_mode" in payload and payload["proxy_mode"] is not None:
                payload["proxy_mode"] = str(payload["proxy_mode"]).strip().lower()
        if "group_id" in payload and payload["group_id"] is None:
            payload["group_id"] = UNGROUPED_GROUP_ID
        # log.debug("--------------------Entity %s interval=%s", entity_id, payload.get("interval"))
        # log.debug(
        #     "Entity %s payload=%r, interval_present=%s, interval=%r",
        #     entity_id,
        #     payload,
        #     "interval" in payload,
        #     payload.get("interval"),
        # )
        # Any write that flips check_enabled goes through the same gate as the
        # group controls: block + cancel before the commit, unblock after a
        # resume. Writes that leave check_enabled alone take no lock.
        async with check_enabled_change([entity_id], payload.get("check_enabled")):
            try:
                for key, value in payload.items():
                    setattr(obj, key, value)

                obj.updated_at = datetime.now(timezone.utc)
                obj.last_change_time = obj.updated_at
                # TODO: fix the bug.  These should be decided based on check result or at least keep them unchanged.
                # TODO: So commented these two lines
                # obj.last_change_method = "API"
                # obj.last_change_key = "update"

                await self.db.commit()
            except BaseException:
                await self.db.rollback()
                raise

        await self.db.refresh(obj)
        return obj

    async def patch_enabled(self, entity_id: int, enabled: bool) -> Entity:
        return await self.update(entity_id, EntityUpdate(enabled=enabled))

    async def patch_controls(self, entity_id: int, data: EntityControlsUpdate) -> Entity:
        payload = data.model_dump(exclude_unset=True)
        if not payload:
            return await self.get(entity_id)
        return await self.update(entity_id, EntityUpdate(**payload))

    async def delete(self, entity_id: int) -> None:
        obj = await self.get(entity_id)
        await self.db.delete(obj)
        await self.db.commit()
        # A deleted entity must not leave a stale entry in the admission gate.
        async with check_control_lock():
            await set_entities_paused([entity_id], False)

    def _validate_create_or_update(self, data: EntityCreate) -> None:
        self._validate_url(data.url)
        self._validate_check_type(data.check_type)
        self._validate_age_interval(data.check_type, data.interval, data.max_age_minutes)
        self._validate_proxy_mode(data.proxy_mode, data.proxy_id)

    def _validate_proxy_mode(self, proxy_mode: str | None, proxy_id: str | None) -> None:
        mode = (proxy_mode or "off").strip().lower()
        if mode not in ALLOWED_PROXY_MODES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"proxy_mode must be one of: {sorted(ALLOWED_PROXY_MODES)}",
            )
        if mode == "custom" and not (proxy_id and str(proxy_id).strip()):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="proxy_id is required when proxy_mode='custom'",
            )

    def _validate_age_interval(
        self,
        check_type: str,
        interval: float | None,
        max_age_minutes: int | None,
    ) -> None:
        if max_age_minutes is not None and max_age_minutes < 0:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="max_age_minutes must be >= 0 (0 disables expiry check)",
            )
        if check_type != "HTTP_TIMESTAMP":
            return
        if max_age_minutes is None or max_age_minutes < 1:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="max_age_minutes must be >= 1 for HTTP_TIMESTAMP",
            )
        if interval is not None and interval > 60 * max_age_minutes:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="interval must be <= max_age_minutes * 60 for HTTP_TIMESTAMP",
            )

    def _validate_url(self, url: str) -> None:
        if not url or not str(url).strip():
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="url is required",
            )
        s = str(url).strip()
        # Allow host:port / bare host for TCP_PORT / DNS / TLS_CERT
        if "://" not in s:
            if len(s) < 1:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="invalid url",
                )
            return
        try:
            parsed = urlparse(s)
        except Exception:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="invalid url",
            )
        scheme = (parsed.scheme or "").lower()
        if scheme in ("http", "https"):
            if not parsed.hostname:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="url must be http or https with a host",
                )
            return
        if scheme in ("tcp", "ssl", "tls", "dns"):
            if not parsed.hostname:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="url host required",
                )
            return
        # POSTGRESQL / REDIS connection URIs
        if scheme in ("postgresql", "postgres", "redis", "rediss"):
            if not parsed.hostname:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=f"url must be a {scheme} URI with a host",
                )
            return
        # other schemes: require host-like netloc or path
        if not (parsed.hostname or parsed.path):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="invalid url",
            )

    def _validate_check_type(self, check_type: str) -> None:
        if check_type not in ALLOWED_CHECK_TYPES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"check_type must be one of: {sorted(ALLOWED_CHECK_TYPES)}",
            )
