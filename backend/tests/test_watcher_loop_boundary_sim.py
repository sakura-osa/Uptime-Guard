"""Drives the real watcher_loop with a scripted clock and records every probe and Maintenance reconcile.

The loop is one `while True`, so these tests replace its edges (time, sleep, target loader, Watcher,
reconcile_maintenance_segments, settings provider) and let the real scheduling logic run in between.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import app.tasks.watcher_task as wt
from app.core import scheduler

TZ = ZoneInfo("Asia/Shanghai")


def at(h, m=0, s=0, day=26):
    return datetime(2026, 11, day, h, m, s, tzinfo=TZ)


class _Stop(BaseException):
    pass


class Sim:
    """One scripted run of watcher_loop."""

    def __init__(self, monkeypatch, *, start, targets=3, interval=7200, maintenance=None, dnd=None):
        self.wall = start
        self.mono = 1000.0
        self.tick = 0
        self.events: list[tuple] = []  # ("check", tick, [(id, scheduled_at)]) / ("reconcile", tick, effective, boundary)
        self.hooks: dict[int, callable] = {}
        self.max_ticks = 0
        self.provider = SimpleNamespace(generation_updated_at=None)
        self.maintenance = maintenance or {"enabled": False, "schedules": []}
        self.dnd = dnd or {"enabled": False, "schedules": []}
        sim = self
        ids = list(range(1, targets + 1))

        class FakeDT(datetime):
            @classmethod
            def now(cls, tz=None):
                return sim.wall.astimezone(tz) if tz else sim.wall

        class FakeLoader:
            async def get_watch_targets(self, _cfg):
                return [{"id": i, "interval": interval, "name": f"t{i}"} for i in ids]

            async def get_paused_targets(self, _cfg):
                return []

        class FakeWatcher:
            async def check_target_items(self, items):
                sim.events.append(("check", sim.tick, [(it["id"], it["_scheduled_at"]) for it in items]))

        async def fake_reconcile(*, effective_at, target_ids=None, boundary_start=None):
            sim.events.append(("reconcile", sim.tick, effective_at, boundary_start))
            return 0

        async def fake_sleep(seconds):
            # The loop sleeps exactly until its next wake-up, so advancing the clock by `seconds` is that wake-up.
            sim.wall += timedelta(seconds=max(0.0, seconds))
            sim.mono += max(0.0, seconds)
            hook = sim.hooks.get(sim.tick)
            if hook:
                hook(sim)
            if sim.tick >= sim.max_ticks:
                raise _Stop

        def write_lock_active():
            # Called once at the top of every pass of the loop: that is the tick counter.
            sim.tick += 1
            return False

        monkeypatch.setattr(wt, "datetime", FakeDT)
        monkeypatch.setattr(wt, "time", SimpleNamespace(monotonic=lambda: sim.mono, perf_counter=lambda: 0.0))
        monkeypatch.setattr(
            wt, "asyncio", SimpleNamespace(sleep=fake_sleep, gather=asyncio.gather, CancelledError=asyncio.CancelledError)
        )
        monkeypatch.setattr(wt, "ops_state", SimpleNamespace(write_lock_active=write_lock_active))
        monkeypatch.setattr(wt, "BaseChecker", FakeLoader)
        monkeypatch.setattr(wt, "Watcher", FakeWatcher)
        monkeypatch.setattr(wt, "reconcile_maintenance_segments", fake_reconcile)
        monkeypatch.setattr(wt, "get_settings_provider", lambda: sim.provider)
        # The scheduler and the watcher share one runtime-settings singleton.
        monkeypatch.setattr(scheduler.cfg, "get_maintenance", lambda: sim.maintenance)
        monkeypatch.setattr(scheduler.cfg, "get_do_not_disturb", lambda: sim.dnd)

    def run(self, ticks, hooks=None):
        """Run `ticks` passes of the loop; `hooks[n](sim)` runs when pass n goes to sleep (edit config, jump time)."""
        self.max_ticks = ticks
        self.hooks = hooks or {}

        async def go():
            try:
                await wt.watcher_loop()
            except _Stop:
                pass

        asyncio.run(go())
        return self

    # --- views ---------------------------------------------------------------------------------------
    def checks(self, after_tick=1):
        return [e for e in self.events if e[0] == "check" and e[1] > after_tick]

    def probes(self, after_tick=1):
        return [p for e in self.checks(after_tick) for p in e[2]]

    def reconciles(self, after_tick=1):
        return [e for e in self.events if e[0] == "reconcile" and e[1] > after_tick]


# ---- intended behaviour ----------------------------------------------------------------------------------


def test_every_target_is_probed_at_maintenance_start_and_end(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 59), maintenance={"enabled": True, "schedules": ["10:00-11:00"]})
    sim.run(ticks=125)

    starts = [e for e in sim.checks() if all(s == at(10) for _, s in e[2])]
    ends = [e for e in sim.checks() if all(s == at(11) for _, s in e[2])]
    assert [sorted(i for i, _ in e[2]) for e in starts] == [[1, 2, 3]]
    assert [sorted(i for i, _ in e[2]) for e in ends] == [[1, 2, 3]]
    assert len(sim.probes()) == 6, "nothing else is probed (7200 s interval)"

    order = [(e[0], e[1]) for e in sim.events if e[1] > 1]
    # START: check first, then the Maintenance transition. END: the transition first, then the check.
    start_tick = starts[0][1]
    end_tick = ends[0][1]
    assert order.index(("check", start_tick)) < order.index(("reconcile", start_tick))
    assert order.index(("reconcile", end_tick)) < order.index(("check", end_tick))


def test_unrelated_settings_saves_do_not_force_checks(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 0), maintenance={"enabled": True, "schedules": ["20:00-21:00"]})

    def unrelated_save(s):
        s.provider.generation_updated_at = s.wall  # generation bumps for any settings save

    sim.run(ticks=6, hooks={3: unrelated_save})
    assert sim.probes() == []


def test_dnd_boundary_probes_every_target_without_touching_maintenance_segments(monkeypatch):
    sim = Sim(monkeypatch, start=at(21, 59), dnd={"enabled": True, "schedules": ["22:00-23:00"]})
    sim.run(ticks=4)

    assert [sorted(i for i, _ in e[2]) for e in sim.checks()] == [[1, 2, 3]]
    assert sim.checks()[0][2][0][1] == at(22)
    assert sim.reconciles() == []


def test_simultaneous_maintenance_and_dnd_boundary_probes_each_target_once(monkeypatch):
    both = {"enabled": True, "schedules": ["22:00-23:00"]}
    sim = Sim(monkeypatch, start=at(21, 59), maintenance=both, dnd=both)
    sim.run(ticks=4)

    assert len(sim.probes()) == 3


# ---- an edit is a boundary only when it changes the effective state --------------------------------------


def test_edit_that_does_not_flip_the_state_does_not_probe_every_target(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 0), maintenance={"enabled": True, "schedules": ["20:00-21:00"]})

    def add_a_window_for_later(s):
        s.maintenance = {"enabled": True, "schedules": ["20:00-21:00", "23:00-23:30"]}
        s.provider.generation_updated_at = s.wall

    sim.run(ticks=6, hooks={3: add_a_window_for_later})
    assert sim.probes() == []
    assert sim.reconciles() == [], "nothing took effect, so nothing to reconcile either"


def test_dnd_edit_that_does_not_flip_the_state_does_not_probe_every_target(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 0), dnd={"enabled": True, "schedules": ["20:00-21:00"]})

    def widen_the_evening_window(s):
        s.dnd = {"enabled": True, "schedules": ["19:00-21:00"]}
        s.provider.generation_updated_at = s.wall

    sim.run(ticks=6, hooks={3: widen_the_evening_window})
    assert sim.probes() == []


def test_edit_that_makes_a_window_cover_now_probes_every_target_at_the_edit_instant(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 0), maintenance={"enabled": True, "schedules": ["20:00-21:00"]})
    edited = {}

    def cover_now(s):
        s.maintenance = {"enabled": True, "schedules": ["20:00-21:00", "08:00-10:00"]}
        s.provider.generation_updated_at = edited["at"] = s.wall

    sim.run(ticks=6, hooks={3: cover_now})

    assert [sorted(i for i, _ in e[2]) for e in sim.checks()] == [[1, 2, 3]]
    assert {s for _, s in sim.probes()} == {edited["at"]}
    assert [r[3] for r in sim.reconciles()] == [edited["at"]]


def test_deleting_an_active_window_probes_every_target_at_the_edit_instant(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 0), maintenance={"enabled": True, "schedules": ["08:00-10:00"]})
    edited = {}

    def delete_it(s):
        s.maintenance = {"enabled": False, "schedules": []}
        s.provider.generation_updated_at = edited["at"] = s.wall

    sim.run(ticks=6, hooks={3: delete_it})

    assert {s for _, s in sim.probes()} == {edited["at"]}
    assert len(sim.probes()) == 3
    assert len(sim.reconciles()) == 1


# ---- catch-up after a stall ------------------------------------------------------------------------------


def test_long_stall_reconciles_every_missed_boundary_but_probes_none_of_them(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 0), targets=150, maintenance={"enabled": True, "schedules": ["02:00-04:00"]})

    def sleep_for_three_days(s):
        s.wall += timedelta(days=3)
        s.mono += 3 * 86400

    sim.run(ticks=5, hooks={3: sleep_for_three_days})

    boundary_stamps = {(2, 0, 0), (4, 0, 0)}
    stamped_at_a_boundary = [p for p in sim.probes() if (p[1].hour, p[1].minute, p[1].second) in boundary_stamps]
    assert stamped_at_a_boundary == [], "a probe now, stamped three days ago, would write today's result into past history"
    # Each target is still naturally due once after three days; the 6 missed boundaries add nothing (was 900).
    assert len(sim.probes()) <= 150
    # 3 days x (START + END): the Maintenance transitions are still applied
    assert len(sim.reconciles()) >= 6


def test_boundary_noticed_a_little_late_is_still_probed(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 59), maintenance={"enabled": True, "schedules": ["10:00-11:00"]})

    def tick_ran_long(s):  # the loop wakes 90 s after the boundary
        s.wall += timedelta(seconds=90)
        s.mono += 90

    sim.run(ticks=4, hooks={2: tick_ran_long})

    assert {s for _, s in sim.probes()} == {at(10)}
    assert len(sim.probes()) == 3


def test_boundary_noticed_much_too_late_is_reconciled_but_not_probed(monkeypatch):
    sim = Sim(monkeypatch, start=at(9, 59), maintenance={"enabled": True, "schedules": ["10:00-11:00"]})

    def tick_ran_very_long(s):  # 210 s after the boundary, past BOUNDARY_PROBE_MAX_AGE
        s.wall += timedelta(seconds=210)
        s.mono += 210

    sim.run(ticks=4, hooks={2: tick_ran_very_long})

    assert sim.probes() == []
    assert [r[3] for r in sim.reconciles()] == [at(10)]
