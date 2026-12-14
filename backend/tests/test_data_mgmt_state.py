"""Data-management state endpoints: read the operational state, switch manual Maintenance."""

from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core import ops_state
from app.core.ops_state import OpsState, make_flag
from app.data_mgmt import audit, auth
from app.data_mgmt.config import DataMgmtConfig, get_config
from app.data_mgmt.router import router

TOKEN = "t" * 32
AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture()
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(ops_state, "CACHE_TTL_SECONDS", 0.0)
    (tmp_path / ".dm").mkdir()
    ops_state.set_default_state(OpsState(tmp_path))  # what the running app consults
    yield tmp_path
    ops_state.set_default_state(None)


@pytest.fixture()
def client(root, monkeypatch):
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()
    cfg = DataMgmtConfig(TOKEN, root, False, "", 7)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: cfg
    return TestClient(app)


def url(p: str) -> str:
    return f"/api/v1/data-mgmt{p}"


def events(root, action: str) -> list[dict]:
    p = audit.audit_path(root)
    return [e for e in map(json.loads, p.read_text().splitlines()) if e["action"] == action]


def test_state_requires_the_token(client):
    assert client.get(url("/state")).status_code == 401
    assert client.post(url("/state/maintenance"), json={"enabled": True}).status_code == 401


def test_state_is_empty_by_default(client):
    body = client.get(url("/state"), headers=AUTH).json()
    assert body == {
        "forced_maintenance": None,
        "write_lock": None,
        "restore": None,
        "boot_blocked": False,
    }


def test_enable_takes_effect_for_the_running_application_and_is_audited(client, root):
    from app.core import scheduler
    from app.enums.status_type import Status

    assert not scheduler.is_in_period(Status.MAINTENANCE)
    resp = client.post(
        url("/state/maintenance"), json={"enabled": True, "note": "disk swap"}, headers=AUTH
    )
    assert resp.status_code == 200
    flag = resp.json()["forced_maintenance"]
    assert (flag["reason"], flag["set_by"], flag["note"]) == ("manual", "admin-token", "disk swap")
    assert scheduler.is_in_period(Status.MAINTENANCE)  # same directory, no waiting for the cache
    assert events(root, "maintenance.enable")[0]["result"] == "ok"

    resp = client.post(url("/state/maintenance"), json={"enabled": False}, headers=AUTH)
    assert resp.json()["forced_maintenance"] is None
    assert not scheduler.is_in_period(Status.MAINTENANCE)
    assert events(root, "maintenance.disable")[0]["result"] == "ok"


def test_enable_and_disable_are_idempotent(client):
    for _ in range(2):
        assert (
            client.post(url("/state/maintenance"), json={"enabled": True}, headers=AUTH).status_code
            == 200
        )
    first = client.get(url("/state"), headers=AUTH).json()["forced_maintenance"]["since"]
    client.post(url("/state/maintenance"), json={"enabled": True, "note": "again"}, headers=AUTH)
    state = client.get(url("/state"), headers=AUTH).json()["forced_maintenance"]
    assert state["since"] == first and state["note"] is None  # the original switch is left alone
    for _ in range(2):
        assert (
            client.post(
                url("/state/maintenance"), json={"enabled": False}, headers=AUTH
            ).status_code
            == 200
        )


@pytest.mark.parametrize("enabled", [True, False])
def test_a_switch_owned_by_a_task_cannot_be_changed_here(client, root, enabled):
    OpsState(root).mutate(
        lambda d: d.update(forced_maintenance=make_flag("restore", "worker", task_id="T9"))
    )
    resp = client.post(url("/state/maintenance"), json={"enabled": enabled}, headers=AUTH)
    assert resp.status_code == 409 and resp.json()["detail"]["code"] == "maintenance_owned_by_task"
    assert client.get(url("/state"), headers=AUTH).json()["forced_maintenance"]["task_id"] == "T9"
    assert (
        events(root, "maintenance.enable" if enabled else "maintenance.disable")[0]["result"]
        == "denied"
    )


def test_state_shows_locks_and_boot_blocking(client, root):
    OpsState(root).mutate(
        lambda d: d.update(
            write_lock=make_flag("restore", "worker", task_id="T1"),
            restore={"task_id": "T1", "phase": "restore_started", "backup_id": "b1"},
        )
    )
    body = client.get(url("/state"), headers=AUTH).json()
    assert body["write_lock"]["task_id"] == "T1" and body["boot_blocked"] is True
    assert body["restore"] == {"task_id": "T1", "phase": "restore_started", "backup_id": "b1"}


def test_overview_carries_the_state(client, root):
    client.post(url("/state/maintenance"), json={"enabled": True}, headers=AUTH)
    assert (
        client.get(url("/overview"), headers=AUTH).json()["system_state"]["forced_maintenance"][
            "reason"
        ]
        == "manual"
    )


def test_validation_and_unwritable_directory(client, root):
    assert client.post(url("/state/maintenance"), json={}, headers=AUTH).status_code == 422
    assert (
        client.post(
            url("/state/maintenance"), json={"enabled": True, "note": "x" * 201}, headers=AUTH
        ).status_code
        == 422
    )
    (root / ".dm").rmdir()
    (root / ".dm").write_text("a file where the directory should be")
    resp = client.post(url("/state/maintenance"), json={"enabled": True}, headers=AUTH)
    assert resp.status_code == 503 and resp.json()["detail"]["code"] == "state_unwritable"


def test_an_unreadable_state_file_is_not_overwritten(client, root):
    (root / ".dm" / "state.json").write_text("{broken")
    resp = client.post(url("/state/maintenance"), json={"enabled": False}, headers=AUTH)
    assert resp.status_code == 503
    assert (root / ".dm" / "state.json").read_text() == "{broken"
