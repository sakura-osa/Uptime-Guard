from datetime import datetime
from zoneinfo import ZoneInfo

from app.core import scheduler
from app.enums.status_type import Status
from app.tasks.scheduler_queue import ScheduleQueue

TZ = ZoneInfo("Asia/Shanghai")


def dt(hour: int, minute: int) -> datetime:
    return datetime(2026, 9, 20, hour, minute, tzinfo=TZ)


def test_maintenance_boundaries():
    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["10:00-11:00"],
    }

    assert not scheduler.is_in_period_at(Status.MAINTENANCE, dt(9, 59))
    assert scheduler.is_in_period_at(Status.MAINTENANCE, dt(10, 0))
    assert not scheduler.is_in_period_at(Status.MAINTENANCE, dt(11, 0))

    # Exact START is processed after the scheduled check.
    assert not scheduler.is_in_period_for_check_at(Status.MAINTENANCE, dt(10, 0))
    assert scheduler.is_in_period_for_check_at(Status.MAINTENANCE, dt(10, 30))

    # Exact END is processed before the scheduled check.
    assert not scheduler.is_in_period_for_check_at(Status.MAINTENANCE, dt(11, 0))


def test_overlapping_and_adjacent_windows_have_no_internal_transition():
    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["10:00-11:00", "10:30-12:00"],
    }
    assert scheduler.transitions_between(
        Status.MAINTENANCE,
        dt(9, 0),
        dt(12, 0),
    ) == [dt(10, 0), dt(12, 0)]

    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["10:00-10:30", "10:30-11:00"],
    }
    assert scheduler.next_transition(Status.MAINTENANCE, dt(10, 0)) == dt(11, 0)


def test_overnight_weekday_belongs_to_start_day():
    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["23:00-05:00 MON"],
    }

    assert scheduler.is_in_period_at(
        Status.MAINTENANCE,
        datetime(2026, 9, 21, 23, 30, tzinfo=TZ),
    )
    assert scheduler.is_in_period_at(
        Status.MAINTENANCE,
        datetime(2026, 9, 22, 4, 30, tzinfo=TZ),
    )
    assert not scheduler.is_in_period_at(
        Status.MAINTENANCE,
        datetime(2026, 9, 22, 5, 0, tzinfo=TZ),
    )


def test_checker_queue_preserves_scheduled_wall_time():
    queue = ScheduleQueue(default_interval=3600)
    queue.sync(
        [{"id": 1, "interval": 3600}],
        now=100.0,
        wall_now=dt(9, 0),
    )

    first = queue.pop_due_items(now=100.0, wall_now=dt(9, 0))
    assert first[0]["_scheduled_at"] == dt(9, 0)

    second = queue.pop_due_items(now=3700.0, wall_now=dt(10, 0))
    assert second[0]["_scheduled_at"] == dt(10, 0)


def test_target_schedule_state_and_next_transition_are_target_oriented():
    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["10:00-11:00"],
    }
    scheduler.cfg.get_do_not_disturb = lambda: {
        "enabled": True,
        "schedules": ["09:30-10:30"],
    }

    state = scheduler.get_schedule_state(42, dt(10, 15))
    assert state.target_id == 42
    assert state.maintenance is True
    assert state.dnd is True

    check_state = scheduler.get_schedule_state_for_check(42, dt(10, 0))
    assert check_state.maintenance is False
    assert check_state.dnd is True

    transition = scheduler.get_next_schedule_transition(42, dt(9, 0))
    assert transition is not None
    assert transition.status == Status.DND
    assert transition.transition == "start"
    assert transition.at == dt(9, 30)


def test_exact_boundaries_for_adjacent_windows_are_deterministic():
    scheduler.cfg.get_maintenance = lambda: {
        "enabled": True,
        "schedules": ["10:00-11:00", "11:00-12:00"],
    }

    assert scheduler.is_in_period_at(Status.MAINTENANCE, dt(11, 0))
    # The 11:00 check belongs to the post-transition state, i.e. the
    # newly-started adjacent window is not suppressed by its own START.
    assert scheduler.is_in_period_for_check_at(Status.MAINTENANCE, dt(11, 0)) is False


def test_schedule_queue_interval_change_rebases_future_schedule_once():
    queue = ScheduleQueue(default_interval=60)
    queue.sync([{"id": 7, "interval": 3600}], now=100.0, wall_now=dt(9, 0))
    first = queue.pop_due_items(now=100.0, wall_now=dt(9, 0))
    assert first[0]["_scheduled_at"] == dt(9, 0)

    # An interval edit is a checker scheduling change, not a Maintenance
    # transition. The queue deliberately rebases one next execution at the
    # sync observation point rather than replaying a backlog of old intervals.
    added = queue.sync(
        [{"id": 7, "interval": 300}],
        now=101.0,
        wall_now=dt(9, 0),
    )
    assert added == set()
    second = queue.pop_due_items(now=101.0, wall_now=dt(9, 0))
    assert second[0]["_scheduled_at"] == dt(9, 0)


def test_checker_queue_does_not_reuse_previous_scheduled_time():
    queue = ScheduleQueue(default_interval=3600)
    queue.sync(
        [{"id": 1, "interval": 3600}],
        now=100.0,
        wall_now=dt(9, 0),
    )

    first = queue.pop_due_items(now=100.0, wall_now=dt(9, 0))
    assert first[0]["_scheduled_at"] == dt(9, 0)

    # The next run is one hour later. It must carry its own wall-clock
    # timestamp instead of the previous 09:00 timestamp. Reusing 09:00 here
    # would make a check during a later Maintenance window appear to have
    # been scheduled before Maintenance and would therefore run the probe.
    second = queue.pop_due_items(now=3700.0, wall_now=dt(10, 0))
    assert second[0]["_scheduled_at"] == dt(10, 0)
