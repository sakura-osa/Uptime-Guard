"""Whether a scheduled update check is due (server clock)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from app.core import schedule_rules as sr


def _parse_clock_time(value: str) -> tuple[int, int]:
    raw = (value or "10:30").strip()
    parts = raw.split(":")
    try:
        hour = int(parts[0])
        minute = int(parts[1]) if len(parts) > 1 else 0
    except (TypeError, ValueError):
        return 10, 30
    return max(0, min(23, hour)), max(0, min(59, minute))


def interval_hours(prefs: dict[str, Any]) -> int:
    unit = str(prefs.get("interval_unit") or "hours").lower()
    raw = prefs.get("interval_value", 6)
    try:
        value = int(6 if raw is None or raw == "" else raw)
    except (TypeError, ValueError):
        value = 6
    if unit == "days":
        value = max(1, min(30, value))
        return value * 24
    value = max(1, min(168, value))
    return value


def next_clock_after(last_attempt_ms: int, clock_time: str, period: str) -> int:
    """Next due instant (unix ms) at or after now for fixed-time mode."""
    now = datetime.now().astimezone()
    hour, minute = _parse_clock_time(clock_time)
    period = (period or "day").lower()
    if period not in ("day", "week", "month"):
        period = "day"

    candidate = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    last = (
        datetime.fromtimestamp(last_attempt_ms / 1000.0, tz=timezone.utc).astimezone()
        if last_attempt_ms
        else None
    )

    def advance(dt: datetime) -> datetime:
        if period == "week":
            return dt + timedelta(days=7)
        if period == "month":
            month = dt.month + 1
            year = dt.year
            if month > 12:
                month = 1
                year += 1
            day = min(dt.day, 28)
            return dt.replace(year=year, month=month, day=day)
        return dt + timedelta(days=1)

    # If today's slot is still in the future and we have not succeeded at/after it, use it.
    if candidate > now:
        return int(candidate.timestamp() * 1000)

    # Today's slot has passed: due if never attempted after that slot.
    if last is None or last < candidate:
        return int(candidate.timestamp() * 1000)

    nxt = advance(candidate)
    while nxt <= now:
        nxt = advance(nxt)
    return int(nxt.timestamp() * 1000)


def is_check_due(prefs: dict[str, Any], state: dict[str, Any], *, force: bool = False, source: str = "task") -> bool:
    if force:
        return True
    mode = str(prefs.get("mode") or "interval").lower()
    if mode == "system":
        return source in ("system", "manual")
    last = int(state.get("last_attempt_at") or 0)
    now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    if mode in ("cron", "clock"):
        if mode == "clock":
            due_at = next_clock_after(last, str(prefs.get("clock_time") or "10:30"), str(prefs.get("clock_period") or "day"))
            return now_ms >= due_at
        if last <= 0:
            return True
        try:
            cron = sr.validate_cron_expression(str(prefs.get("cron") or "0 2 * * *"), check_interval=True)
        except sr.ScheduleRuleError:
            return False
        last_dt = datetime.fromtimestamp(last / 1000.0, tz=timezone.utc)
        next_at = sr.next_trigger(cron, last_dt)
        return next_at is not None and now_ms >= int(next_at.timestamp() * 1000)
    if mode == "interval":
        hours = interval_hours(prefs)
        if last <= 0:
            return True
        return (now_ms - last) >= hours * 3600 * 1000
    # interval
    hours = interval_hours(prefs)
    if last <= 0:
        return True
    return (now_ms - last) >= hours * 3600 * 1000
