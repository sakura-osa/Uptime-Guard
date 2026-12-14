import asyncio
import json
import time
from collections import defaultdict
from datetime import datetime, timedelta

from app.checks.base import BaseChecker
from app.core.env_provider import get_env_provider
from app.core import ops_state
from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.core.schedule_rules import normalize_schedule_block
from app.core.settings_provider import get_settings_provider
from app.core.scheduler import (
    get_next_schedule_transition,
    get_schedule_state,
    is_in_period_at,
    is_in_period_for_check_at,
    previous_transition,
    transitions_between,
)
from app.enums.status_type import Status
from app.services.schedule_transition import reconcile_maintenance_segments
from app.services.watcher import Watcher
from app.tasks.scheduler_queue import ScheduleQueue

cfg = get_runtime_settings()
env = get_env_provider()

log = get_logger(__name__)

RESYNC_INTERVAL = env.get_float("WATCHER_RESYNC_INTERVAL", 30.0)
# Forced boundary probes are only for boundaries that are still current. After a stall (host sleep, a long write
# lock, a very slow tick) the loop catches up on every missed boundary: those are still reconciled and dispatched,
# but not probed. A catch-up probe runs now yet is stamped at the old boundary (the stamp becomes the segment
# time), so it would write today's result into past history, and it costs one probe per target per missed boundary.
BOUNDARY_PROBE_MAX_AGE = timedelta(
    seconds=env.get_float("WATCHER_BOUNDARY_PROBE_MAX_AGE", 120.0)
)
WRITE_LOCK_POLL_SECONDS = 5.0


def _semantic_block_fingerprint(raw: dict) -> str:
    """Fingerprint effective schedule behavior, not editor metadata.

    Rule IDs and list order do not affect the union of schedule intervals.
    Disabled blocks have no effective intervals, so their dormant rules are
    intentionally excluded as well.
    """
    block = normalize_schedule_block(raw, strict=False)
    rules = []
    if block.enabled:
        for rule in block.rules:
            rule_data = rule.to_dict()
            rule_data.pop("id", None)
            rules.append(rule_data)
        rules.sort(
            key=lambda item: json.dumps(item, sort_keys=True, separators=(",", ":"))
        )
    return json.dumps(
        {"enabled": block.enabled, "rules": rules},
        sort_keys=True,
        separators=(",", ":"),
    )


def _time_window_fingerprints() -> tuple[str, str]:
    """Return independent semantic fingerprints for Maintenance and DND."""
    return (
        _semantic_block_fingerprint(cfg.get_maintenance() or {}),
        _semantic_block_fingerprint(cfg.get_do_not_disturb() or {}),
    )


def _split_recent_boundaries(
    transition_times: list[datetime],
    now_wall: datetime,
    max_age: timedelta = BOUNDARY_PROBE_MAX_AGE,
) -> tuple[list[datetime], list[datetime]]:
    """Split boundaries into (recent, stale) by age at `now_wall`; both keep their order.

    Only recent boundaries get forced probes (see BOUNDARY_PROBE_MAX_AGE). Stale ones are still reconciled.
    """
    recent = [t for t in transition_times if now_wall - t <= max_age]
    stale = [t for t in transition_times if now_wall - t > max_age]
    return recent, stale


def _collect_transitions_for_status(
    status: Status,
    *,
    last_eval: datetime,
    now_wall: datetime,
    edit_at: datetime | None,
    include_edit_instant: bool = True,
) -> list[datetime]:
    """Return state-change times that are valid under config effective-time rules.

    When `edit_at` is set (this status' config changed this tick), the *new*
    configuration is only authoritative after that instant. Transitions derived
    from the new rules must not be applied in (last_eval, edit_at] — that would
    backdate Maintenance/DND history to boundaries that did not exist yet.

    The edit instant itself is included (unless `include_edit_instant` is
    False) so callers can reconcile and force-check at the moment the new
    policy takes effect (including schedule deletion, which produces no
    transitions_between points under the empty new config). Callers pass
    False when the edit did not change the effective state at that instant:
    nothing takes effect then, so there is nothing to reconcile or probe.
    """
    if edit_at is not None:
        found = transitions_between(status, edit_at, now_wall)
        return sorted(set(found) | ({edit_at} if include_edit_instant else set()))
    return transitions_between(status, last_eval, now_wall)


def _inject_boundary_checks(
    queue: ScheduleQueue,
    due_by_time: dict[datetime, list[dict]],
    transition_times: list[datetime],
    *,
    now_mono: float,
    wall_now: datetime,
) -> int:
    """At each Maintenance/DND boundary, force a check for every target.

    Adds a separate probe at each schedule boundary. Natural due items retain
    their original `_scheduled_at`, so a check just after START or before END
    is evaluated on the correct side of the half-open schedule interval.
    Exact-boundary ordering (START: check then transition; END: transition
    then check) is preserved by `_dispatch_due_grouped`.

    Dedup is per boundary: a target forced (or already due) at T1 is still
    force-checked at a later T2 in the same catch-up tick.
    """
    if not transition_times:
        return 0

    injected = 0
    for event_at in transition_times:
        # Only skip targets that already have a check at *this* boundary.
        exclude = {
            item.get("id")
            for item in due_by_time.get(event_at, [])
            if item.get("id") is not None
        }
        forced = queue.force_all_at(
            scheduled_at=event_at,
            now=now_mono,
            wall_now=wall_now,
            exclude_ids=exclude,
        )
        if forced:
            due_by_time.setdefault(event_at, []).extend(forced)
            injected += len(forced)
    if injected:
        log.info(
            "Boundary alignment: injected %s check(s) across %s transition(s)",
            injected,
            len(transition_times),
        )
    return injected


async def _dispatch_due_grouped(
    due_by_time: dict[datetime, list[dict]],
    transition_times: list[datetime],
    maintenance_transition_times: set[datetime] | None = None,
) -> None:
    """Dispatch checks and Maintenance transitions in chronological order.

    Same-timestamp ordering:
      - Maintenance START: check first, then START.
      - Maintenance END: END first, then check.

    DND transitions do not write status segments; they only participate so
    boundary force-checks run with the correct `_scheduled_at`.
    """
    event_times = sorted(set(due_by_time) | set(transition_times))
    maint_set = set(maintenance_transition_times or ())

    for event_at in event_times:
        checks = due_by_time.get(event_at, [])
        is_maint_transition = event_at in maint_set

        if is_maint_transition and is_in_period_at(Status.MAINTENANCE, event_at):
            if checks:
                await Watcher().check_target_items(checks)
                checks = []
            await reconcile_maintenance_segments(effective_at=event_at, boundary_start=event_at)

        elif is_maint_transition:
            await reconcile_maintenance_segments(effective_at=event_at, boundary_start=event_at)
            if checks:
                await Watcher().check_target_items(checks)
                checks = []

        if checks:
            await Watcher().check_target_items(checks)


async def watcher_loop():
    log.info("Uptime Guard - Watcher Loop STARTED (Asia/Shanghai)")

    loader = BaseChecker()
    queue = ScheduleQueue(default_interval=cfg.get("interval", 120))

    loop_count = 0
    last_sync = 0.0
    last_schedule_eval_at: datetime | None = None
    last_maintenance_fp: str | None = None
    last_dnd_fp: str | None = None
    # Effective state at the end of the previous tick: an edit only counts as a boundary if it changes this.
    last_maintenance_active: bool | None = None
    last_dnd_active: bool | None = None

    while True:
        if ops_state.write_lock_active():
            log.warning("Write lock active - watcher paused")
            await asyncio.sleep(WRITE_LOCK_POLL_SECONDS)
            continue

        loop_count += 1
        start = time.perf_counter()
        now_mono = time.monotonic()
        now_wall = datetime.now().astimezone()
        settings_provider = get_settings_provider()
        schedule_changed_at = settings_provider.generation_updated_at
        if schedule_changed_at is not None and schedule_changed_at.tzinfo is None:
            schedule_changed_at = schedule_changed_at.replace(tzinfo=now_wall.tzinfo)
        elif schedule_changed_at is not None:
            schedule_changed_at = schedule_changed_at.astimezone(now_wall.tzinfo)
        due_items: list[dict] = []

        try:
            added_ids: set[int] = set()

            if now_mono - last_sync >= RESYNC_INTERVAL:
                active, paused = await asyncio.gather(
                    loader.get_watch_targets(cfg),
                    loader.get_paused_targets(cfg),
                )
                added_ids = queue.sync(
                    [*active, *paused],
                    now=now_mono,
                    wall_now=now_wall,
                )
                last_sync = now_mono
                log.debug(
                    "Resynced schedule: %s active, %s paused, %s new/reactivated",
                    len(active),
                    len(paused),
                    len(added_ids),
                )

            due_items = queue.pop_due_items(
                now=now_mono,
                wall_now=now_wall,
            )

            due_by_time: dict[datetime, list[dict]] = defaultdict(list)
            for item in due_items:
                scheduled_at = item.get("_scheduled_at") or now_wall
                due_by_time[scheduled_at].append(item)

            current_maintenance_fp, current_dnd_fp = _time_window_fingerprints()

            if last_schedule_eval_at is None:
                schedule_state = get_schedule_state(None, now_wall)
                maintenance_active = schedule_state.maintenance
                exact_start = maintenance_active and not is_in_period_for_check_at(
                    Status.MAINTENANCE,
                    now_wall,
                )

                if not exact_start:
                    await reconcile_maintenance_segments(effective_at=now_wall)

                transition_times = [now_wall] if exact_start else []
                maintenance_transition_times = set(transition_times)
                if transition_times:
                    _inject_boundary_checks(
                        queue,
                        due_by_time,
                        transition_times,
                        now_mono=now_mono,
                        wall_now=now_wall,
                    )
                await _dispatch_due_grouped(
                    due_by_time,
                    transition_times,
                    maintenance_transition_times,
                )

                if exact_start:
                    await reconcile_maintenance_segments(effective_at=now_wall)

                last_schedule_eval_at = now_wall
                last_maintenance_fp = current_maintenance_fp
                last_dnd_fp = current_dnd_fp
                last_maintenance_active = is_in_period_at(Status.MAINTENANCE, now_wall)
                last_dnd_active = is_in_period_at(Status.DND, now_wall)

            else:
                # Only Maintenance/DND fingerprint changes count as schedule edits.
                # SettingsProvider.generation also bumps for unrelated saves.
                maintenance_changed = (
                    last_maintenance_fp is not None
                    and current_maintenance_fp != last_maintenance_fp
                )
                dnd_changed = (
                    last_dnd_fp is not None and current_dnd_fp != last_dnd_fp
                )
                schedule_changed = maintenance_changed or dnd_changed
                edit_at: datetime | None = None
                if schedule_changed:
                    if (
                        schedule_changed_at is not None
                        and last_schedule_eval_at < schedule_changed_at <= now_wall
                    ):
                        edit_at = schedule_changed_at
                    else:
                        # Fingerprint changed but meta timestamp missing/out of
                        # range — take effect at observation time, never before
                        # last_eval.
                        edit_at = now_wall

                # An edit is a boundary only if the effective state at that instant differs from the state
                # the previous tick ended in. Adding a window for later today changes the fingerprint but
                # nothing takes effect: no reconcile, no probe of every target. Unknown previous state
                # (should not happen after the first tick) is treated as a change.
                maintenance_flips = (
                    maintenance_changed
                    and edit_at is not None
                    and (
                        last_maintenance_active is None
                        or is_in_period_at(Status.MAINTENANCE, edit_at) != last_maintenance_active
                    )
                )
                dnd_flips = (
                    dnd_changed
                    and edit_at is not None
                    and (
                        last_dnd_active is None
                        or is_in_period_at(Status.DND, edit_at) != last_dnd_active
                    )
                )

                maint_transitions = _collect_transitions_for_status(
                    Status.MAINTENANCE,
                    last_eval=last_schedule_eval_at,
                    now_wall=now_wall,
                    edit_at=edit_at if maintenance_changed else None,
                    include_edit_instant=maintenance_flips,
                )
                dnd_transitions = _collect_transitions_for_status(
                    Status.DND,
                    last_eval=last_schedule_eval_at,
                    now_wall=now_wall,
                    edit_at=edit_at if dnd_changed else None,
                    include_edit_instant=dnd_flips,
                )

                if not maintenance_changed:
                    previous_maintenance = is_in_period_at(
                        Status.MAINTENANCE,
                        last_schedule_eval_at,
                    )
                    current_maintenance = is_in_period_at(
                        Status.MAINTENANCE,
                        now_wall,
                    )
                    if previous_maintenance != current_maintenance and not maint_transitions:
                        boundary = previous_transition(Status.MAINTENANCE, now_wall)
                        if boundary is not None and last_schedule_eval_at < boundary <= now_wall:
                            maint_transitions = [boundary]

                current_maintenance = is_in_period_at(
                    Status.MAINTENANCE,
                    now_wall,
                )

                if added_ids and current_maintenance:
                    exact_start = not is_in_period_for_check_at(
                        Status.MAINTENANCE,
                        now_wall,
                    )
                    if not exact_start:
                        await reconcile_maintenance_segments(
                            effective_at=now_wall,
                            target_ids=list(added_ids),
                        )

                # The edit instant, when it is a boundary, is already in these lists.
                transition_times = sorted(set(maint_transitions) | set(dnd_transitions))
                maintenance_transition_times = set(maint_transitions)

                probe_times, stale_times = _split_recent_boundaries(
                    transition_times, now_wall
                )
                if stale_times:
                    log.info(
                        "Boundary alignment: %s transition(s) older than %ss are reconciled but not probed",
                        len(stale_times),
                        int(BOUNDARY_PROBE_MAX_AGE.total_seconds()),
                    )
                if probe_times:
                    _inject_boundary_checks(
                        queue,
                        due_by_time,
                        probe_times,
                        now_mono=now_mono,
                        wall_now=now_wall,
                    )

                await _dispatch_due_grouped(
                    due_by_time,
                    transition_times,
                    maintenance_transition_times,
                )

                if not maintenance_changed:
                    previous_maintenance = is_in_period_at(
                        Status.MAINTENANCE,
                        last_schedule_eval_at,
                    )
                    if current_maintenance and not previous_maintenance and not maint_transitions:
                        await reconcile_maintenance_segments(effective_at=now_wall)
                    elif not current_maintenance and previous_maintenance and not maint_transitions:
                        await reconcile_maintenance_segments(effective_at=now_wall)

                last_schedule_eval_at = now_wall
                last_maintenance_fp = current_maintenance_fp
                last_dnd_fp = current_dnd_fp
                last_maintenance_active = is_in_period_at(Status.MAINTENANCE, now_wall)
                last_dnd_active = is_in_period_at(Status.DND, now_wall)

            if due_items:
                log.info("Dispatched %s due target(s)", len(due_items))

        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Watcher Loop Error")

        elapsed = time.perf_counter() - start
        log.debug(
            "Finished loop tick [ #%s ] in %.3fs (%s dispatched)",
            loop_count,
            elapsed,
            len(due_items),
        )

        now_mono = time.monotonic()
        sleep_for = queue.seconds_until_next(now=now_mono, cap=RESYNC_INTERVAL)

        wall_now = datetime.now().astimezone()
        transition_waits = []
        for target_id in (None,):
            transition = get_next_schedule_transition(target_id, wall_now)
            if transition is not None:
                transition_waits.append(
                    max(0.0, (transition.at - wall_now).total_seconds())
                )
        if transition_waits:
            sleep_for = min(sleep_for, min(transition_waits))

        await asyncio.sleep(max(0.0, sleep_for))


if __name__ == "__main__":
    asyncio.run(watcher_loop())
