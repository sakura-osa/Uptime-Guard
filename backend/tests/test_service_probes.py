"""Unit tests for System Information service probes (no Docker socket)."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.core import service_probes as sp
from app.data_mgmt.tasks import WORKER_FILE, dm_dir, now_iso


def test_probe_app_ok():
    row = sp.probe_app()
    assert row["id"] == "app"
    assert row["status"] == "ok"
    assert row["reachability"] == "not_applicable"
    assert row["detail_code"] == "self_ok"


def test_probe_db_connected():
    row = sp.probe_db_from_overview(
        {
            "connected": True,
            "latency_ms": 4.2,
            "mode": "container",
            "server_version": "16.3",
            "migration": {"state": "ok", "current": "abc", "head": "abc"},
        }
    )
    assert row["id"] == "db"
    assert row["status"] == "ok"
    assert row["reachability"] == "reachable"
    assert row["detail_code"] == "db_connected"
    assert row["detail_params"]["server_version"] == "16.3"


def test_probe_db_disconnected():
    row = sp.probe_db_from_overview({"connected": False, "error": "connection refused", "migration": {}})
    assert row["status"] == "down"
    assert row["reachability"] == "unreachable"
    assert row["detail_code"] == "db_disconnected"


def test_probe_db_migration_pending():
    row = sp.probe_db_from_overview(
        {
            "connected": True,
            "latency_ms": 1,
            "migration": {"state": "behind", "current": "a", "head": "b"},
        }
    )
    assert row["status"] == "degraded"
    assert row["detail_code"] == "db_migration_pending"


def test_probe_worker_missing(tmp_path: Path):
    row = sp.probe_worker(tmp_path)
    assert row["id"] == "dm-worker"
    assert row["status"] == "down"
    assert row["detail_code"] == "worker_heartbeat_missing"


def test_probe_worker_alive(tmp_path: Path):
    root = dm_dir(tmp_path)
    root.mkdir(parents=True)
    (root / WORKER_FILE).write_text(
        json.dumps({"heartbeat_at": now_iso(), "worker_id": "w1", "version": "1.0"}),
        encoding="utf-8",
    )
    row = sp.probe_worker(tmp_path)
    assert row["status"] == "ok"
    assert row["detail_code"] == "worker_alive"


def test_probe_worker_stale(tmp_path: Path):
    root = dm_dir(tmp_path)
    root.mkdir(parents=True)
    old = (datetime.now(UTC) - timedelta(seconds=120)).strftime("%Y-%m-%dT%H:%M:%SZ")
    (root / WORKER_FILE).write_text(
        json.dumps({"heartbeat_at": old, "worker_id": "w1"}),
        encoding="utf-8",
    )
    row = sp.probe_worker(tmp_path)
    assert row["status"] == "down"
    assert row["detail_code"] == "worker_heartbeat_stale"
    assert row["detail_params"].get("age_seconds", 0) >= 100


def test_services_issues_skips_db():
    items = [
        {"id": "db", "status": "down", "detail_code": "db_disconnected", "detail_params": {}},
        {"id": "dm-worker", "status": "down", "detail_code": "worker_heartbeat_missing", "detail_params": {}},
        {"id": "web", "status": "down", "detail_code": "http_unreachable", "detail_params": {}},
    ]
    issues = sp.services_issues(items)
    codes = {i["code"] for i in issues}
    assert "service_worker_down" in codes
    assert "service_web_unreachable" in codes
    assert not any(i["code"].startswith("db_") for i in issues)


def test_probe_web_unreachable():
    import asyncio

    row = asyncio.run(sp.probe_web("http://127.0.0.1:9/", timeout=0.3))
    assert row["id"] == "web"
    assert row["status"] in ("down", "unknown")
    assert row["reachability"] == "unreachable"
