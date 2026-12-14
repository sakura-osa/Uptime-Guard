"""Operational state file: reading, atomic locked writes, and fail-safe behaviour on a damaged file."""

from __future__ import annotations

import json
import stat
import threading
import time

import pytest

from app.core import ops_state
from app.core.ops_state import OpsState, make_flag, normalise


@pytest.fixture(autouse=True)
def no_cache(monkeypatch):
    monkeypatch.setattr(ops_state, "CACHE_TTL_SECONDS", 0.0)


@pytest.fixture()
def state(tmp_path):
    return OpsState(tmp_path)


def write_raw(state: OpsState, text: str) -> None:
    state.directory.mkdir(parents=True, exist_ok=True)
    state.path.write_text(text)


def test_no_directory_and_no_file_mean_no_state(tmp_path):
    for s in (OpsState(tmp_path / "missing"), OpsState(tmp_path)):
        assert not s.forced_maintenance_active()
        assert not s.write_lock_active()
        assert not s.boot_blocked()
        assert s.snapshot()["restore"] is None


def test_mutate_roundtrip_and_private_atomic_file(state):
    doc = state.mutate(
        lambda d: d.update(forced_maintenance=make_flag("manual", "admin-token", note="n"))
    )
    assert doc["forced_maintenance"]["reason"] == "manual"
    assert state.forced_maintenance_active() and not state.write_lock_active()
    on_disk = json.loads(state.path.read_text())
    assert on_disk["version"] == 1 and on_disk["forced_maintenance"]["note"] == "n"
    assert stat.S_IMODE(state.path.stat().st_mode) == 0o600
    assert not list(state.directory.glob(".state-*.tmp"))


def test_aborted_mutation_writes_nothing(state):
    def boom(_doc):
        raise RuntimeError("no")

    with pytest.raises(RuntimeError):
        state.mutate(boom)
    assert not state.path.exists() and not list(state.directory.glob(".state-*.tmp"))


def test_changes_by_another_writer_are_seen(state, tmp_path):
    other = OpsState(tmp_path)
    assert not state.write_lock_active()
    other.mutate(lambda d: d.update(write_lock=make_flag("restore", "worker", task_id="t1")))
    assert state.write_lock_active() and state.boot_blocked()
    assert state.snapshot()["write_lock"]["task_id"] == "t1"
    other.mutate(lambda d: d.update(write_lock=None))
    assert not state.write_lock_active()


def test_cache_holds_for_the_ttl(state, monkeypatch):
    monkeypatch.setattr(ops_state, "CACHE_TTL_SECONDS", 60.0)
    assert not state.forced_maintenance_active()
    write_raw(state, json.dumps({"forced_maintenance": {"reason": "manual", "set_by": "x"}}))
    assert not state.forced_maintenance_active()  # still the cached answer
    state.invalidate()
    assert state.forced_maintenance_active()


@pytest.mark.parametrize(
    ("phase", "blocked"),
    [
        ("restore_started", True),
        ("post_restore_validation", True),
        ("recovery_required", True),
        ("queued", False),
        ("preflight", False),
        ("completed", False),
    ],
)
def test_restore_phase_decides_boot_blocking(state, phase, blocked):
    state.mutate(lambda d: d.update(restore={"task_id": "t", "phase": phase, "backup_id": "b"}))
    assert state.boot_blocked() is blocked
    assert not state.write_lock_active()  # the phase alone does not reject writes


def test_unreadable_file_at_first_read_is_never_all_clear(state):
    write_raw(state, "{not json")
    assert state.forced_maintenance_active() and state.write_lock_active() and state.boot_blocked()
    assert state.snapshot()["restore"]["phase"] == "recovery_required"
    write_raw(state, json.dumps({"version": 1}))  # an operator repairs it
    assert not state.boot_blocked() and not state.forced_maintenance_active()


@pytest.mark.parametrize(
    "garbage", ["[]", "42", '"text"', "null", "x" * (ops_state.MAX_STATE_BYTES + 1)]
)
def test_non_object_or_oversized_file_is_unreadable_too(state, garbage):
    write_raw(state, garbage)
    assert state.boot_blocked()


def test_a_damaged_file_keeps_the_last_known_locks(state):
    state.mutate(lambda d: d.update(write_lock=make_flag("restore", "worker")))
    assert state.write_lock_active()
    write_raw(state, "{broken")
    assert state.write_lock_active() and state.boot_blocked()


def test_a_damaged_file_does_not_invent_locks_that_were_never_set(state):
    state.mutate(lambda d: d.update(forced_maintenance=None))
    assert not state.boot_blocked()
    write_raw(state, "{broken")
    assert not state.boot_blocked()  # last known good was "clear"


def test_mutate_refuses_to_overwrite_an_unreadable_file(state):
    write_raw(state, "{broken")
    with pytest.raises(OSError, match="unreadable"):
        state.mutate(lambda d: d.update(write_lock=None))
    assert state.path.read_text() == "{broken"


def test_normalise_drops_unknown_shapes_and_sanitises():
    doc = normalise(
        {
            "forced_maintenance": "yes",
            "write_lock": {"reason": "a\nb", "set_by": "x" * 1000, "evil": "field"},
            "restore": {"phase": "restore_started", "task_id": 5, "extra": 1},
            "restart_requested": ["no"],
            "unknown_top": 1,
        }
    )
    assert doc["forced_maintenance"] is None and doc["restart_requested"] is None
    assert (
        doc["write_lock"]["reason"] == "ab"
        and len(doc["write_lock"]["set_by"]) == ops_state.MAX_FIELD
    )
    assert "evil" not in doc["write_lock"] and "unknown_top" not in doc
    assert doc["restore"] == {"task_id": "5", "phase": "restore_started", "backup_id": None}
    assert normalise("junk")["write_lock"] is None


def test_concurrent_mutations_are_serialised(state):
    counter = {"n": 0}

    def bump(_doc):
        value = counter["n"]
        time.sleep(0.005)  # a lost update would show up here
        counter["n"] = value + 1

    threads = [threading.Thread(target=state.mutate, args=(bump,)) for _ in range(10)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert counter["n"] == 10
    assert json.loads(state.path.read_text())["version"] == 1


def test_default_instance_follows_the_environment_and_can_be_replaced(tmp_path):
    custom = OpsState(tmp_path)
    ops_state.set_default_state(custom)
    try:
        custom.mutate(lambda d: d.update(forced_maintenance=make_flag("manual", "t")))
        assert ops_state.forced_maintenance_active() and not ops_state.write_lock_active()
        assert not ops_state.boot_blocked()
    finally:
        ops_state.set_default_state(None)
