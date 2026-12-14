"""Time-window scheduling helpers for Maintenance and DND.

Checker scheduling and time-window scheduling are intentionally separate:
- checker intervals answer "when should a target be probed?"
- time windows answer "when is a global policy effective?"

All time-window intervals use half-open semantics: [start, end).
The parser treats weekday names as belonging to the START day of an
overnight window, e.g. ``23:00-05:00 MON`` is Monday 23:00 through
Tuesday 05:00.

Internally, configurations are normalized via ``schedule_rules`` and
evaluated as merged UTC intervals (fixes D1/D2/D6/D7). Public function
signatures are unchanged so existing callers and tests keep working.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from functools import lru_cache
from zoneinfo import ZoneInfo

from app.core import ops_state
from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.core.schedule_rules import (
    NormalizedBlock,
    ScheduleInterval,
    block_intervals,
    fingerprint_block,
    normalize_schedule_block,
)
from app.enums.status_type import Status

TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))
log = get_logger(__name__)
cfg = get_runtime_settings()

# Horizons for next/previous transition search (design §7.2).
_TRANSITION_HORIZONS_DAYS = (8, 32, 128, 400)


# Re-export for callers/tests that imported ScheduleInterval from here.
__all__ = [
    "ScheduleInterval",
    "ScheduleState",
    "ScheduleTransition",
    "get_schedule_state",
    "get_schedule_state_for_check",
    "get_next_schedule_transition",
    "is_in_period_at",
    "is_in_period_for_check_at",
    "current_period",
    "transitions_between",
    "previous_transition",
    "next_transition",
    "seconds_until_next_transition",
    "is_in_period",
]


from dataclasses import dataclass  # noqa: E402  — keep near other dataclasses for readability


@dataclass(frozen=True)
class ScheduleState:
    """Effective global schedule state for one target at a wall-clock time.

    Maintenance/DND are currently global policies, so ``target_id`` is an
    API-level context rather than a filtering key. Keeping the target-aware
    interface here leaves room for per-target/group schedules later.
    """

    target_id: int | None
    at: datetime
    maintenance: bool
    dnd: bool


@dataclass(frozen=True)
class ScheduleTransition:
    """Next effective schedule transition for a target."""

    target_id: int | None
    status: Status
    transition: str
    at: datetime


def get_schedule_state(target_id: int | None, at: datetime) -> ScheduleState:
    """Return Maintenance/DND state for ``target_id`` at ``at``.

    The current product model uses global Maintenance/DND windows. This
    target-oriented API is deliberately the common entry point used by the
    watcher so checker code does not need to know how schedules are stored.
    """
    normalized = at.astimezone(TZ) if at.tzinfo else at.replace(tzinfo=TZ)
    return ScheduleState(
        target_id=target_id,
        at=normalized,
        maintenance=is_in_period_at(Status.MAINTENANCE, normalized),
        dnd=is_in_period_at(Status.DND, normalized),
    )


def get_schedule_state_for_check(target_id: int | None, at: datetime) -> ScheduleState:
    """Return schedule state using exact-boundary check semantics."""
    normalized = at.astimezone(TZ) if at.tzinfo else at.replace(tzinfo=TZ)
    return ScheduleState(
        target_id=target_id,
        at=normalized,
        maintenance=is_in_period_for_check_at(Status.MAINTENANCE, normalized),
        dnd=is_in_period_for_check_at(Status.DND, normalized),
    )


def get_next_schedule_transition(
    target_id: int | None,
    at: datetime,
) -> ScheduleTransition | None:
    """Return the earliest Maintenance/DND transition after ``at``."""
    normalized = at.astimezone(TZ) if at.tzinfo else at.replace(tzinfo=TZ)
    candidates: list[ScheduleTransition] = []

    for status in (Status.MAINTENANCE, Status.DND):
        transition_at = next_transition(status, normalized)
        if transition_at is None:
            continue
        # Boundary is a start if the merged interval begins there; else end.
        # Use merged intervals around the candidate instead of ±1µs probes.
        merged = _merged(status, transition_at - timedelta(seconds=1), transition_at + timedelta(seconds=1))
        is_start = any(abs((p.start - transition_at).total_seconds()) < 1e-6 for p in merged)
        transition = "start" if is_start else "end"
        # Fallback: if classification is ambiguous, probe state change direction.
        before = is_in_period_at(status, transition_at - timedelta(microseconds=1))
        after = is_in_period_at(status, transition_at)
        if before == after:
            continue
        transition = "start" if not before and after else "end"
        candidates.append(
            ScheduleTransition(
                target_id=target_id,
                status=status,
                transition=transition,
                at=transition_at,
            )
        )

    if not candidates:
        return None
    return min(candidates, key=lambda item: item.at)


# ---------------------------------------------------------------------------
# Config + merged interval core
# ---------------------------------------------------------------------------


def _schedule_config(status: Status) -> dict:
    if status == Status.MAINTENANCE:
        return cfg.get_maintenance() or {}
    if status == Status.DND:
        return cfg.get_do_not_disturb() or {}
    return {}


def _normalized_block(status: Status) -> NormalizedBlock:
    return normalize_schedule_block(_schedule_config(status), strict=False)


@lru_cache(maxsize=64)
def _merged_cached(
    fp: str,
    status_value: str,
    lo_iso: str,
    hi_iso: str,
) -> tuple[ScheduleInterval, ...]:
    """Cache key uses fingerprint + floored range; body re-normalizes from fp only via caller."""
    # Actual work is done by _merged which supplies precomputed intervals when possible.
    # This cache stores results keyed by fingerprint so monkeypatched configs still work
    # when the caller passes the right fingerprint.
    return ()  # placeholder; real path uses _merged_impl


def _merged(status: Status, lo: datetime, hi: datetime) -> list[ScheduleInterval]:
    """Merged intervals for status over [lo, hi)."""
    block = _normalized_block(status)
    if not block.enabled or not block.rules:
        return []
    lo_u = lo.astimezone(ZoneInfo("UTC")) if lo.tzinfo else lo.replace(tzinfo=ZoneInfo("UTC"))
    hi_u = hi.astimezone(ZoneInfo("UTC")) if hi.tzinfo else hi.replace(tzinfo=ZoneInfo("UTC"))
    return block_intervals(block, lo_u, hi_u, tz=TZ)


def is_in_period_at(status: Status, at: datetime) -> bool:
    """Return the effective schedule state at an aware wall-clock timestamp."""
    normalized = at.astimezone(TZ) if at.tzinfo else at.replace(tzinfo=TZ)
    # Single-point query: look back max duration (7d) is enough for any open window.
    lo = normalized - timedelta(days=8)
    hi = normalized + timedelta(seconds=1)
    at_u = normalized.astimezone(ZoneInfo("UTC"))
    return any(p.start <= at_u < p.end for p in _merged(status, lo, hi))


def is_in_period_for_check_at(status: Status, at: datetime) -> bool:
    """Return schedule state applicable to a check scheduled exactly at `at`.

    Exact START boundaries are processed after the check, while exact END
    boundaries are processed before the check. Therefore a check at the
    boundary is suppressed only when the schedule was already active before
    that timestamp.

    Uses *unmerged* per-rule intervals so that an adjacent window starting
    exactly at ``at`` does not suppress the check (preserves existing
    semantics; see test_exact_boundaries_for_adjacent_windows_are_deterministic).
    Merged intervals are still used for ``is_in_period_at`` / transitions so
    internal abutment boundaries do not wake the watcher.
    """
    from app.core.schedule_rules import rule_intervals

    normalized = at.astimezone(TZ) if at.tzinfo else at.replace(tzinfo=TZ)
    block = _normalized_block(status)
    if not block.enabled or not block.rules:
        return False
    lo = normalized - timedelta(days=8)
    hi = normalized + timedelta(seconds=1)
    at_u = normalized.astimezone(ZoneInfo("UTC"))
    active = []
    for rule in block.rules:
        for p in rule_intervals(rule, lo, hi, tz=TZ):
            if p.start <= at_u < p.end:
                active.append(p)
    if not active:
        return False
    return any(p.start < at_u for p in active)


def current_period(status: Status, at: datetime | None = None) -> ScheduleInterval | None:
    """Return the merged interval that contains ``at`` (true continuous start).

    Corrects D2: previously returned the latest-starting *raw* interval, which
    disagreed with ``previous_transition`` under overlapping windows.
    """
    normalized = at or datetime.now(TZ)
    if normalized.tzinfo is None:
        normalized = normalized.replace(tzinfo=TZ)
    lo = normalized - timedelta(days=8)
    hi = normalized + timedelta(seconds=1)
    at_u = normalized.astimezone(ZoneInfo("UTC"))
    active = [p for p in _merged(status, lo, hi) if p.start <= at_u < p.end]
    if not active:
        return None
    # Merged intervals are disjoint; at most one contains at.
    return active[0]


def transitions_between(
    status: Status,
    start: datetime,
    end: datetime,
) -> list[datetime]:
    """Return aggregate state-changing boundaries in (start, end].

    Generates intervals over the full [start, end) range (fixes D1).
    """
    if start.tzinfo is None:
        start = start.replace(tzinfo=TZ)
    if end.tzinfo is None:
        end = end.replace(tzinfo=TZ)
    if end <= start:
        return []

    # Pad slightly so windows that start exactly at `start` are not needed,
    # and windows ending exactly at `end` are included.
    periods = _merged(status, start - timedelta(days=1), end + timedelta(days=1))
    start_u = start.astimezone(ZoneInfo("UTC"))
    end_u = end.astimezone(ZoneInfo("UTC"))
    candidates = sorted(
        {p.start for p in periods if start_u < p.start <= end_u}
        | {p.end for p in periods if start_u < p.end <= end_u}
    )
    # All boundaries of merged intervals are state changes by construction.
    # Convert back to TZ-aware for callers that compare with local times.
    return [c.astimezone(TZ) for c in candidates]


def previous_transition(status: Status, at: datetime | None = None) -> datetime | None:
    """Return the latest aggregate state-changing boundary at/before `at`."""
    normalized = at or datetime.now(TZ)
    if normalized.tzinfo is None:
        normalized = normalized.replace(tzinfo=TZ)

    for days in _TRANSITION_HORIZONS_DAYS:
        lo = normalized - timedelta(days=days)
        periods = _merged(status, lo, normalized + timedelta(seconds=1))
        at_u = normalized.astimezone(ZoneInfo("UTC"))
        candidates = sorted(
            {p.start for p in periods if p.start <= at_u}
            | {p.end for p in periods if p.end <= at_u}
        )
        if candidates:
            return candidates[-1].astimezone(TZ)
    return None


def next_transition(status: Status, at: datetime | None = None) -> datetime | None:
    """Return the next timestamp where the aggregate schedule state changes."""
    normalized = at or datetime.now(TZ)
    if normalized.tzinfo is None:
        normalized = normalized.replace(tzinfo=TZ)

    for days in _TRANSITION_HORIZONS_DAYS:
        hi = normalized + timedelta(days=days)
        periods = _merged(status, normalized - timedelta(seconds=1), hi)
        at_u = normalized.astimezone(ZoneInfo("UTC"))
        candidates = sorted(
            {p.start for p in periods if p.start > at_u}
            | {p.end for p in periods if p.end > at_u}
        )
        if candidates:
            return candidates[0].astimezone(TZ)
    return None


def seconds_until_next_transition(status: Status, at: datetime | None = None) -> float | None:
    normalized = at or datetime.now(TZ)
    if normalized.tzinfo is None:
        normalized = normalized.replace(tzinfo=TZ)
    transition = next_transition(status, normalized)
    if transition is None:
        return None
    return max(0.0, (transition - normalized).total_seconds())


def is_in_period(status: Status) -> bool:
    """Backward-compatible current-time schedule check.

    Maintenance is also in effect while the operational `forced_maintenance` switch is on (data management
    uses it around backups and restores). The `*_at` functions deliberately do NOT consult the switch: they
    describe the configured schedule at a given instant and feed segment/report boundaries.
    """
    if status == Status.MAINTENANCE and ops_state.forced_maintenance_active():
        return True
    return is_in_period_at(status, datetime.now(TZ))
