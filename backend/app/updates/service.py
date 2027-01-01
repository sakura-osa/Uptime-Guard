"""Update-check service: policy from settings, GitHub fetch, persist state."""

from __future__ import annotations

import time
from typing import Any

from app.core.build_info import resolve_build_info
from app.core.logger import get_logger
from app.core.settings_provider import get_settings_provider
from app.db.database import AsyncSessionLocal
from app.services.settings_admin import patch_settings_namespace
from app.updates.due import interval_hours, is_check_due, next_clock_after
from app.updates.github import fetch_latest_release

log = get_logger(__name__)

_check_lock = None


def _lock():
    global _check_lock
    if _check_lock is None:
        import asyncio

        _check_lock = asyncio.Lock()
    return _check_lock


def _default_prefs() -> dict[str, Any]:
    return {
        "mode": "interval",
        "interval_value": 6,
        "interval_unit": "hours",
        "clock_time": "10:30",
        "clock_period": "day",
        "toast_enabled": True,
    }


def _default_state() -> dict[str, Any]:
    return {
        "last_attempt_at": 0,
        "last_error": "",
        "latest": {"tag": "", "name": "", "html_url": "", "fetched_at": 0},
    }


def normalize_prefs(raw: Any) -> dict[str, Any]:
    base = _default_prefs()
    if not isinstance(raw, dict):
        return base
    mode = str(raw.get("mode") or base["mode"]).lower()
    if mode not in ("interval", "clock", "system"):
        mode = "interval"
    unit = str(raw.get("interval_unit") or base["interval_unit"]).lower()
    if unit not in ("hours", "days"):
        unit = "hours"
    raw_val = raw.get("interval_value", base["interval_value"])
    try:
        value = int(base["interval_value"] if raw_val is None or raw_val == "" else raw_val)
    except (TypeError, ValueError):
        value = 6
    if unit == "days":
        value = max(1, min(30, value))
    else:
        value = max(1, min(168, value))
    period = str(raw.get("clock_period") or base["clock_period"]).lower()
    if period not in ("day", "week", "month"):
        period = "day"
    toast = raw.get("toast_enabled", True)
    if isinstance(toast, str):
        toast = toast.strip().lower() in ("1", "true", "yes", "on")
    else:
        toast = bool(toast)
    clock_time = str(raw.get("clock_time") or base["clock_time"]).strip() or "10:30"
    return {
        "mode": mode,
        "interval_value": value,
        "interval_unit": unit,
        "clock_time": clock_time,
        "clock_period": period,
        "toast_enabled": toast,
    }


def normalize_state(raw: Any) -> dict[str, Any]:
    base = _default_state()
    if not isinstance(raw, dict):
        return base
    latest_raw = raw.get("latest") if isinstance(raw.get("latest"), dict) else {}
    try:
        last_attempt = int(raw.get("last_attempt_at") or 0)
    except (TypeError, ValueError):
        last_attempt = 0
    try:
        fetched_at = int(latest_raw.get("fetched_at") or 0)
    except (TypeError, ValueError):
        fetched_at = 0
    return {
        "last_attempt_at": last_attempt,
        "last_error": str(raw.get("last_error") or ""),
        "latest": {
            "tag": str(latest_raw.get("tag") or ""),
            "name": str(latest_raw.get("name") or ""),
            "html_url": str(latest_raw.get("html_url") or ""),
            "fetched_at": fetched_at,
        },
    }


def read_prefs() -> dict[str, Any]:
    return normalize_prefs(get_settings_provider().get("ui.update_check"))


def read_state() -> dict[str, Any]:
    return normalize_state(get_settings_provider().get("ui.update_check_state"))


def is_newer_version(current: str, remote: str) -> bool:
    def parts(v: str) -> list[int]:
        cleaned = str(v or "").strip().lstrip("vV").split("+")[0].split("-")[0]
        out: list[int] = []
        for p in cleaned.split("."):
            try:
                out.append(int(p))
            except ValueError:
                out.append(0)
        while len(out) < 3:
            out.append(0)
        return out

    return parts(remote) > parts(current)


def _next_due_ms(prefs: dict[str, Any], state: dict[str, Any]) -> int | None:
    mode = prefs["mode"]
    if mode == "system":
        return None
    last = int(state.get("last_attempt_at") or 0)
    if mode == "clock":
        return next_clock_after(last, prefs["clock_time"], prefs["clock_period"])
    hours = interval_hours(prefs)
    if last <= 0:
        return int(time.time() * 1000)
    return last + hours * 3600 * 1000


def get_update_status() -> dict[str, Any]:
    prefs = read_prefs()
    state = read_state()
    current = str(resolve_build_info().get("version") or "0.0.0")
    latest = state.get("latest") or {}
    remote_tag = str(latest.get("tag") or "")
    available = bool(remote_tag and is_newer_version(current, remote_tag))
    return {
        "current_version": current,
        "policy": prefs,
        "state": state,
        "update_available": available,
        "next_due_at": _next_due_ms(prefs, state),
    }


async def _persist_state(state: dict[str, Any]) -> None:
    async with AsyncSessionLocal() as session:
        await patch_settings_namespace(
            session,
            "ui",
            {"update_check_state": normalize_state(state)},
        )
        await session.commit()
    # Reload provider so subsequent reads see the write
    try:
        async with AsyncSessionLocal() as session:
            await get_settings_provider().reload_from_db(session)
    except Exception as exc:  # noqa: BLE001
        log.warning("reload after update_check_state write failed: %s", exc)


async def _perform_check() -> dict[str, Any]:
    prefs = read_prefs()
    state = read_state()
    now_ms = int(time.time() * 1000)
    state["last_attempt_at"] = now_ms
    try:
        release = await fetch_latest_release()
        state["last_error"] = ""
        state["latest"] = {
            "tag": release["tag"],
            "name": release["name"],
            "html_url": release["html_url"],
            "fetched_at": now_ms,
        }
        log.info("update check ok tag=%s", release["tag"])
    except Exception as exc:  # noqa: BLE001
        state["last_error"] = str(exc)
        log.warning("update check failed: %s", exc)
    await _persist_state(state)
    return get_update_status()


async def run_check_if_due(*, source: str = "task") -> dict[str, Any] | None:
    prefs = read_prefs()
    state = read_state()
    if not is_check_due(prefs, state, force=False, source=source):
        return None
    async with _lock():
        # Re-read under lock
        prefs = read_prefs()
        state = read_state()
        if not is_check_due(prefs, state, force=False, source=source):
            return None
        return await _perform_check()


async def run_forced_check() -> dict[str, Any]:
    async with _lock():
        return await _perform_check()
