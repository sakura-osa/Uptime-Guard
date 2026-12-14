"""
Seed Import / Snapshot Export — not a runtime config source.
Modes: empty (only if no settings rows) | merge | replace
"""

from __future__ import annotations

import json
from copy import deepcopy
from typing import Any, Literal

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.core.settings_defaults import (
    deep_merge,
    default_settings,
    flatten_settings,
    unflatten_settings,
)
from app.core.settings_provider import get_settings_provider
from app.db.models import SystemSetting
from app.services.settings_admin import bump_generation, lock_generation

log = get_logger(__name__)

Mode = Literal["empty", "merge", "replace"]


async def _settings_count(session: AsyncSession) -> int:
    r = await session.execute(select(SystemSetting))
    return len(list(r.scalars().all()))


async def export_snapshot(session: AsyncSession, *, redact: bool = True) -> dict[str, Any]:
    """Export the settings tree. Maintenance / DND rules are part of it (`time_windows.<kind>.rules`); there is no
    separate time-window table any more (design 5.3)."""
    await get_settings_provider().reload_from_db(session)
    tree = get_settings_provider().get_snapshot()
    snap = {
        "version": 1,
        "settings": tree,
    }
    # notifications export left to existing exporter if needed
    if redact:
        # nothing secret in settings tree by design
        pass
    return snap


_DAY_NAMES = ("MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN")
_KIND_ALIASES = {
    "maintenance": "maintenance",
    "maint": "maintenance",
    "dnd": "dnd",
    "do_not_disturb": "dnd",
    "do-not-disturb": "dnd",
}


def _legacy_days(dow: Any) -> list[str]:
    """Decode a legacy `days_of_week` value ([0, 2] / ["MON"] / JSON text / "MON,WED"; 0 = Monday)."""
    if dow is None:
        return []
    if isinstance(dow, str):
        value = dow.strip()
        try:
            dow = json.loads(value)
        except Exception:  # noqa: BLE001
            tokens = [t.strip().upper()[:3] for t in value.replace(",", " ").split() if t.strip()]
            return [t for t in tokens if t in _DAY_NAMES]
    if not isinstance(dow, (list, tuple)):
        return []
    names: list[str] = []
    for item in dow:
        if isinstance(item, str) and item.strip().upper()[:3] in _DAY_NAMES:
            names.append(item.strip().upper()[:3])
            continue
        try:
            index = int(item)
        except (TypeError, ValueError):
            continue
        if 0 <= index < 7:
            names.append(_DAY_NAMES[index])
    return names


def _legacy_rows_to_schedules(rows: Any) -> dict[str, list[str]]:
    """Old snapshots carried a `time_windows` row list next to the settings tree: turn it into schedule strings per
    kind so it can be normalized into `rules` like any other legacy input. Rows that are disabled or unreadable are
    skipped (as the old loader did)."""
    out: dict[str, list[str]] = {"maintenance": [], "dnd": []}
    if not isinstance(rows, list):
        return out
    for item in rows:
        if not isinstance(item, dict) or not item.get("enabled", True):
            continue
        kind = _KIND_ALIASES.get(str(item.get("kind") or "maintenance").lower())
        st, et = _parse_time(item.get("start_time")), _parse_time(item.get("end_time"))
        if kind is None or st is None or et is None:
            continue
        line = f"{st.strftime('%H:%M')}-{et.strftime('%H:%M')}"
        names = _legacy_days(item.get("days_of_week"))
        if names and len(names) < 7:
            line = f"{line} {', '.join(names)}"
        out[kind].append(line)
    return out


async def import_snapshot(
    session: AsyncSession,
    snapshot: dict[str, Any],
    mode: Mode = "merge",
    *,
    updated_by: str | None = "seed_import",
) -> dict[str, Any]:
    # Same lock order as patch_settings_namespace (generation row first, then settings rows): the other order can
    # deadlock when a settings save runs while a seed is imported.
    await lock_generation(session)

    count = await _settings_count(session)
    if mode == "empty" and count > 0:
        raise ValueError("empty mode requires no existing system_settings rows")

    settings_part = snapshot.get("settings") or {}
    if not isinstance(settings_part, dict):
        raise ValueError("snapshot.settings must be an object")

    # Maintenance / DND rules: `rules` is the only stored copy. Older snapshots carry `schedules` strings and/or a
    # separate `time_windows` row list; convert them to rules first, then validate strictly. Nothing is written for
    # the legacy forms (design 5.3 / 8.4).
    settings_part = dict(settings_part)
    tw_settings = dict(settings_part.get("time_windows") or {}) if isinstance(settings_part.get("time_windows"), dict) else {}
    legacy_rows = _legacy_rows_to_schedules(snapshot.get("time_windows"))
    for kind in ("maintenance", "dnd"):
        block = tw_settings.get(kind)
        block = dict(block) if isinstance(block, dict) else {}
        if "rules" not in block and "schedules" not in block and legacy_rows[kind]:
            block["schedules"] = legacy_rows[kind]
            block.setdefault("enabled", True)
        if block:
            tw_settings[kind] = block
    if tw_settings:
        from app.core.schedule_rules import ScheduleRuleError
        from app.core.settings_defaults import prepare_time_windows_patch

        try:
            settings_part["time_windows"] = prepare_time_windows_patch(tw_settings, current={})
        except ScheduleRuleError as e:
            raise ValueError(f"seed time_windows invalid: {e}") from e

    if mode == "replace" or mode == "empty":
        await session.execute(delete(SystemSetting))
        base = default_settings()
        merged = deep_merge(base, settings_part)
    else:  # merge
        existing_flat: dict[str, Any] = {}
        for row in (await session.execute(select(SystemSetting))).scalars().all():
            existing_flat[row.key] = row.value
        existing_tree = deep_merge(default_settings(), unflatten_settings(existing_flat))
        merged = deep_merge(existing_tree, settings_part)
        # merge only fills missing keys: re-build from existing + new keys only
        # deep_merge overrides; for true merge-missing:
        merged = _merge_missing(existing_tree, settings_part)

    flat = flatten_settings(merged)
    if mode == "merge":
        existing_keys = {
            r.key for r in (await session.execute(select(SystemSetting))).scalars().all()
        }
        for key, value in flat.items():
            if key in existing_keys:
                continue
            cat = key.split(".", 1)[0]
            session.add(SystemSetting(key=key, value=value, category=cat, updated_by=updated_by))
    else:
        for key, value in flat.items():
            cat = key.split(".", 1)[0]
            session.add(SystemSetting(key=key, value=value, category=cat, updated_by=updated_by))

    gen = await bump_generation(session)
    await session.commit()
    await get_settings_provider().reload_from_db(session)
    return {
        "mode": mode,
        "generation": gen,
        "keys": len(flat),
        "message": "seed import completed",
    }


def _merge_missing(base: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    out = deepcopy(base)
    for k, v in (incoming or {}).items():
        if k not in out:
            out[k] = deepcopy(v)
        elif isinstance(out[k], dict) and isinstance(v, dict):
            out[k] = _merge_missing(out[k], v)
    return out


def _parse_time(s):
    from datetime import time as dtime

    if s is None:
        return None
    if hasattr(s, "hour"):
        return s
    parts = str(s).strip().split(":")
    if len(parts) < 2:
        return None
    return dtime(int(parts[0]), int(parts[1]))
