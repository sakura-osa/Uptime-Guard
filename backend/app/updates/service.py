"""Update-check service: policy from settings, GitHub fetch, persist state."""

from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Any

from app.core.build_info import resolve_build_info
from app.core.logger import get_logger
from app.core.settings_provider import get_settings_provider
from app.db.database import AsyncSessionLocal
from app.services.settings_admin import patch_settings_namespace
from app.updates.due import interval_hours, is_check_due, next_clock_after
from app.updates.github import fetch_latest_release
from app.core import schedule_rules as sr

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
        "mode": "cron",
        "cron": "0 2 * * *",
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
    if mode not in ("cron", "system"):
        mode = "cron"
        if not raw.get("cron"):
            legacy_unit = str(raw.get("interval_unit") or "hours").lower()
            legacy_value = raw.get("interval_value", 6)
            try:
                legacy_value = int(legacy_value)
            except (TypeError, ValueError):
                legacy_value = 6
            if legacy_unit == "days":
                legacy_value = max(1, min(30, legacy_value))
                raw = {**raw, "cron": "0 2 */%d * *" % legacy_value}
            else:
                legacy_value = max(1, min(168, legacy_value))
                raw = {**raw, "cron": ("0 */%d * * *" % legacy_value) if legacy_value <= 23 and 24 % legacy_value == 0 else "0 2 * * *"}
            if str(raw.get("mode") or "").lower() == "clock":
                clock_time = str(raw.get("clock_time") or "10:30")
                hour, minute = (clock_time.split(":") + ["0"])[:2]
                period = str(raw.get("clock_period") or "day").lower()
                try:
                    hm = "%d %d" % (max(0, min(23, int(hour))), max(0, min(59, int(minute))))
                except (TypeError, ValueError):
                    hm = "10 30"
                if period == "week":
                    raw = {**raw, "cron": hm + " * * 0"}
                elif period == "month":
                    raw = {**raw, "cron": hm + " 1 * *"}
                else:
                    raw = {**raw, "cron": hm + " * * *"}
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
    cron = str(raw.get("cron") or base["cron"]).strip() or base["cron"]
    if mode == "cron":
        try:
            cron = sr.validate_cron_expression(cron, check_interval=True)
        except sr.ScheduleRuleError:
            cron = base["cron"]
    return {
        "mode": mode,
        "cron": cron,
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
    if last <= 0:
        return int(time.time() * 1000)
    try:
        cron = sr.validate_cron_expression(str(prefs.get("cron") or "0 2 * * *"), check_interval=True)
        last_dt = datetime.fromtimestamp(last / 1000.0, tz=timezone.utc)
        nxt = sr.next_trigger(cron, last_dt)
    except (sr.ScheduleRuleError, ValueError, OSError):
        return None
    return None if nxt is None else int(nxt.timestamp() * 1000)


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
