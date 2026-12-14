"""Task store and the task/backup-creation API (the worker side is in test_data_mgmt_worker.py)."""

from __future__ import annotations

import json
import threading
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.data_mgmt import audit, auth, catalog, tasks
from app.data_mgmt.config import DataMgmtConfig, get_config
from app.data_mgmt.router import router
from app.data_mgmt.tasks import TaskStore

TOKEN = "t" * 32
AUTH = {"Authorization": f"Bearer {TOKEN}"}



def _events(root, limit=100, action=None):
    """Newest-first audit events (the list only; read_events also returns the total)."""
    return audit.read_events(root, limit, 0, action)[0]

def key(n: int = 0) -> str:
    return f"key-{n:08d}"


@pytest.fixture()
def root(tmp_path):
    (tmp_path / ".dm").mkdir()
    catalog.clear_cache()
    return tmp_path


@pytest.fixture()
def store(root):
    return TaskStore(root)


def heartbeat(root, age_seconds: float = 0) -> None:
    tasks.write_worker_heartbeat(root, {"worker_id": "w1", "version": "1.0.1"})
    if age_seconds:
        path = root / ".dm" / "worker.json"
        doc = json.loads(path.read_text())
        doc["heartbeat_at"] = (datetime.now(UTC) - timedelta(seconds=age_seconds)).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        path.write_text(json.dumps(doc))


def new_task(store, n=0, type_=tasks.TYPE_BACKUP, **kw):
    return store.create(
        type_,
        parameters=kw.pop("parameters", {}),
        requested_by="admin-token",
        idempotency_key=key(n),
        **kw,
    )[0]


# ---- redaction ------------------------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("raw", "gone"),
    [
        ("PGPASSWORD=hunter2 pg_dump", "hunter2"),
        ("connection failed: password=s3cr3t host=db", "s3cr3t"),
        ("postgresql://user:REDACTED@db:5432/x", "pa55word"),
        ("Authorization: Bearer abcdef123456", "abcdef123456"),
        ("token: abcd1234", "abcd1234"),
    ],
)
def test_redact_removes_credentials(raw, gone):
    out = tasks.redact(raw)
    assert gone not in out and "***" in out


def test_redact_removes_known_secret_values_anywhere():
    assert "Zx9-long-secret" not in tasks.redact(
        "failed for Zx9-long-secret on host", ("Zx9-long-secret",)
    )
    assert tasks.redact("short abc", ("abc",)) == "short abc"  # too short to be worth blanking


# ---- worker heartbeat ----------------------------------------------------------------------------------
def test_worker_status(root):
    assert tasks.worker_status(root)["alive"] is False
    heartbeat(root)
    st = tasks.worker_status(root)
    assert st["alive"] and st["worker_id"] == "w1" and st["version"] == "1.0.1"
    heartbeat(root, age_seconds=tasks.WORKER_STALE_SECONDS + 5)
    assert tasks.worker_status(root)["alive"] is False
    (root / ".dm" / "worker.json").write_text("{broken")
    assert tasks.worker_status(root)["alive"] is False


# ---- store ----------------------------------------------------------------------------------------------
def test_create_get_and_public_view(store):
    t = new_task(store, parameters={"note": "x"})
    assert t["status"] == "queued" and t["stage"] == "queued" and t["cancel_requested"] is False
    assert store.get(t["task_id"])["parameters"] == {"note": "x"}
    view = tasks.public_view(store.get(t["task_id"]), detail=False)
    assert "idempotency_key" not in view and "log_tail" not in view and view["cancellable"] is True
    assert "log_tail" in tasks.public_view(t, detail=True)


@pytest.mark.parametrize(
    "bad", ["", "../x", "..", "not-a-uuid", "a" * 36, "00000000-0000-0000-0000-00000000000g"]
)
def test_task_ids_are_validated(store, bad):
    assert store.get(bad) is None
    assert store.update(bad, lambda t: None) is None


def test_same_idempotency_key_returns_the_same_task(store):
    a, created_a = store.create("backup", parameters={}, requested_by="x", idempotency_key=key())
    b, created_b = store.create("backup", parameters={}, requested_by="x", idempotency_key=key())
    assert created_a and not created_b and a["task_id"] == b["task_id"]
    assert len(store.all()) == 1


def test_concurrent_creates_with_one_key_make_one_task(store):
    results = []
    threads = [
        threading.Thread(
            target=lambda: results.append(
                store.create("backup", parameters={}, requested_by="x", idempotency_key=key())
            )
        )
        for _ in range(8)
    ]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sum(1 for _, created in results if created) == 1 and len(store.all()) == 1


def test_queue_is_bounded(store):
    for i in range(tasks.MAX_QUEUED):
        new_task(store, i)
    with pytest.raises(tasks.QueueFull):
        new_task(store, 99)
    assert (
        store.create("backup", parameters={}, requested_by="x", idempotency_key=key(0))[1] is False
    )  # retry ok


def test_claim_takes_the_oldest_and_marks_it_running(store):
    first, second = new_task(store, 1), new_task(store, 2)
    store.update(second["task_id"], lambda t: t.update(created_at="2000-01-01T00:00:00Z"))
    claimed = store.claim_next("w1")
    assert claimed["task_id"] == second["task_id"]
    assert (claimed["status"], claimed["stage"], claimed["worker_id"]) == (
        "running",
        "starting",
        "w1",
    )
    assert store.claim_next("w1")["task_id"] == first["task_id"] and store.claim_next("w1") is None


def test_cancel_only_while_queued(store):
    t = new_task(store)
    task, accepted = store.request_cancel(t["task_id"])
    assert accepted and task["status"] == "cancelled" and store.claim_next("w") is None
    running = new_task(store, 2)
    store.claim_next("w")
    _, accepted = store.request_cancel(running["task_id"])
    assert not accepted and store.get(running["task_id"])["status"] == "running"
    assert store.request_cancel("0" * 8 + "-0000-0000-0000-" + "0" * 12) == (None, False)


def test_claim_skips_a_task_cancelled_in_the_meantime(store):
    t = new_task(store)
    store.update(
        t["task_id"], lambda x: x.update(cancel_requested=True)
    )  # flag set, status still queued
    assert store.claim_next("w") is None and store.get(t["task_id"])["status"] == "cancelled"


def test_prune_keeps_active_tasks_and_the_newest_finished(store):
    active = new_task(store, 0)
    done = []
    for i in range(1, 6):
        t = new_task(store, i)
        store.update(
            t["task_id"],
            lambda x, i=i: x.update(status="completed", created_at=f"2026-01-0{i}T00:00:00Z"),
        )
        done.append(t["task_id"])
    assert store.prune(keep=2) == 3
    left = {t["task_id"] for t in store.all()}
    assert active["task_id"] in left and set(done[-2:]) <= left and not set(done[:3]) & left


def test_list_filters(store):
    a = new_task(store, 1)
    b = new_task(store, 2, type_="delete", backup_id="bk1")
    store.update(a["task_id"], lambda t: t.update(status="failed"))
    assert [t["task_id"] for t in store.list(status="failed")] == [a["task_id"]]
    assert [t["task_id"] for t in store.list(type_="delete")] == [b["task_id"]]
    assert [t["task_id"] for t in store.list(backup_id="bk1")] == [b["task_id"]]


# ---- API -------------------------------------------------------------------------------------------------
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


def hdr(n: int = 0, **extra) -> dict:
    return {**AUTH, "Idempotency-Key": key(n), **extra}


def make_backup_files(root, stem="b1"):
    import hashlib

    payload = b"PGDMP-x"
    (root / f"{stem}.dump").write_bytes(payload)
    (root / f"{stem}.dump.manifest").write_text(
        f"format=1\ncreated=20261016T120000Z\nsha256={hashlib.sha256(payload).hexdigest()}\nsize_bytes={len(payload)}\n"
    )


def test_every_task_route_needs_the_token(client):
    calls = [
        ("POST", "/backups"),
        ("DELETE", "/backups/b1?confirm=b1"),
        ("GET", "/tasks"),
        ("GET", "/tasks/x"),
        ("POST", "/tasks/x/cancel"),
        ("GET", "/audit-events"),
    ]
    for method, path in calls:
        assert client.request(method, url(path)).status_code == 401, path


def test_create_backup_needs_an_idempotency_key(client, root):
    heartbeat(root)
    for headers in (
        AUTH,
        {**AUTH, "Idempotency-Key": "short"},
        {**AUTH, "Idempotency-Key": "has spaces here"},
    ):
        r = client.post(url("/backups"), json={}, headers=headers)
        assert r.status_code == 400 and r.json()["detail"]["code"] == "idempotency_key_required"


def test_create_backup_without_a_live_worker_is_503(client, root):
    r = client.post(url("/backups"), json={}, headers=hdr())
    assert r.status_code == 503 and r.json()["detail"]["code"] == "worker_unavailable"
    heartbeat(root, age_seconds=tasks.WORKER_STALE_SECONDS + 5)
    assert client.post(url("/backups"), json={}, headers=hdr()).status_code == 503
    assert TaskStore(root).all() == []


def test_create_backup_queues_a_task_and_audits_it(client, root):
    heartbeat(root)
    r = client.post(
        url("/backups"), json={"note": "  before\nupgrade ", "quiesce": True}, headers=hdr()
    )
    assert r.status_code == 202
    body = r.json()
    assert (body["type"], body["status"], body["cancellable"]) == ("backup", "queued", True)
    assert body["parameters"] == {"note": "  beforeupgrade ", "quiesce": True, "include_seed": False, "trigger": "manual"}
    assert "idempotency_key" not in body and "log_tail" not in body
    ev = _events(root, 10, "backup.request")[0]
    assert ev["result"] == "queued" and ev["task_id"] == body["task_id"]


def test_retrying_with_the_same_key_returns_the_same_task(client, root):
    heartbeat(root)
    first = client.post(url("/backups"), json={}, headers=hdr(1))
    again = client.post(url("/backups"), json={}, headers=hdr(1))
    other = client.post(url("/backups"), json={}, headers=hdr(2))
    assert (first.status_code, again.status_code, other.status_code) == (202, 200, 202)
    assert first.json()["task_id"] == again.json()["task_id"] != other.json()["task_id"]
    assert len(_events(root, 10, "backup.request")) == 2


def test_a_retry_is_answered_even_if_the_worker_just_went_away(client, root):
    heartbeat(root)
    first = client.post(url("/backups"), json={}, headers=hdr(1))
    (root / ".dm" / "worker.json").unlink()
    again = client.post(url("/backups"), json={}, headers=hdr(1))
    assert again.status_code == 200 and again.json()["task_id"] == first.json()["task_id"]


def test_queue_full_is_429(client, root):
    heartbeat(root)
    for i in range(tasks.MAX_QUEUED):
        assert client.post(url("/backups"), json={}, headers=hdr(i)).status_code == 202
    r = client.post(url("/backups"), json={}, headers=hdr(99))
    assert (
        r.status_code == 429
        and r.json()["detail"]["code"] == "queue_full"
        and "retry-after" in r.headers
    )


def test_create_backup_validates_the_body(client, root):
    heartbeat(root)
    assert client.post(url("/backups"), json={"note": "x" * 201}, headers=hdr()).status_code == 422
    assert client.post(url("/backups"), json={"quiesce": "maybe"}, headers=hdr()).status_code == 422


def test_task_list_detail_and_filters(client, root, store):
    heartbeat(root)
    a = client.post(url("/backups"), json={}, headers=hdr(1)).json()
    store.update(
        a["task_id"], lambda t: t.update(status="failed", error_code="dump_failed", log_tail="boom")
    )
    client.post(url("/backups"), json={}, headers=hdr(2))
    body = client.get(url("/tasks"), headers=AUTH).json()
    assert body["total"] == 2 and all("log_tail" not in t for t in body["items"])
    assert client.get(url("/tasks?status=failed"), headers=AUTH).json()["total"] == 1
    assert client.get(url("/tasks?type=delete"), headers=AUTH).json()["total"] == 0
    assert client.get(url("/tasks?limit=1&offset=1"), headers=AUTH).json()["items"].__len__() == 1
    assert client.get(url("/tasks?status=bogus"), headers=AUTH).status_code == 422
    detail = client.get(url(f"/tasks/{a['task_id']}"), headers=AUTH).json()
    assert detail["log_tail"] == "boom" and detail["error_code"] == "dump_failed"
    assert client.get(url("/tasks/not-a-task"), headers=AUTH).status_code == 404


def test_cancel_endpoint(client, root, store):
    heartbeat(root)
    t = client.post(url("/backups"), json={}, headers=hdr(1)).json()
    r = client.post(url(f"/tasks/{t['task_id']}/cancel"), headers=AUTH)
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    assert _events(root, 5, "task.cancel")[0]["task_id"] == t["task_id"]
    assert client.post(url(f"/tasks/{t['task_id']}/cancel"), headers=AUTH).status_code == 409
    assert client.post(url("/tasks/zzz/cancel"), headers=AUTH).status_code == 404
    running = client.post(url("/backups"), json={}, headers=hdr(2)).json()
    store.claim_next("w")
    r = client.post(url(f"/tasks/{running['task_id']}/cancel"), headers=AUTH)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "not_cancellable"


# ---- delete ----------------------------------------------------------------------------------------------
def test_delete_requires_key_confirmation_and_an_existing_backup(client, root):
    heartbeat(root)
    make_backup_files(root, "b1")
    assert client.delete(url("/backups/b1?confirm=b1"), headers=AUTH).status_code == 400  # no key
    r = client.delete(url("/backups/b1"), headers=hdr())
    assert r.status_code == 400 and r.json()["detail"]["code"] == "confirmation_mismatch"
    assert client.delete(url("/backups/b1?confirm=other"), headers=hdr()).status_code == 400
    assert client.delete(url("/backups/nope?confirm=nope"), headers=hdr()).status_code == 404
    assert client.delete(url("/backups/..%2Fx?confirm=..%2Fx"), headers=hdr()).status_code == 404
    assert (root / "b1.dump").exists() and TaskStore(root).all() == []


def test_delete_queues_a_task_without_touching_files(client, root):
    heartbeat(root)
    make_backup_files(root, "b1")
    r = client.delete(url("/backups/b1?confirm=b1"), headers=hdr())
    assert r.status_code == 202 and r.json()["type"] == "delete" and r.json()["backup_id"] == "b1"
    assert (root / "b1.dump").exists() and (root / "b1.dump.manifest").exists()
    assert _events(root, 5, "backup.delete.request")[0]["object"] == "b1"


def test_delete_needs_a_worker(client, root):
    make_backup_files(root, "b1")
    r = client.delete(url("/backups/b1?confirm=b1"), headers=hdr())
    assert r.status_code == 503


# ---- audit events -----------------------------------------------------------------------------------------
def test_audit_events_newest_first_with_filter(client, root):
    for i in range(5):
        audit.record(root, action="a.one" if i % 2 else "a.two", result=str(i))
    items = client.get(url("/audit-events?limit=3"), headers=AUTH).json()["items"]
    assert [e["result"] for e in items] == ["4", "3", "2"]
    only = client.get(url("/audit-events?action=a.one"), headers=AUTH).json()["items"]
    assert {e["action"] for e in only} == {"a.one"} and len(only) == 2
    assert client.get(url("/audit-events?limit=501"), headers=AUTH).status_code == 422


def test_audit_read_skips_damaged_lines_and_handles_missing_file(root):
    assert _events(root) == []
    audit.record(root, action="ok", result="1")
    with open(audit.audit_path(root), "a") as fh:
        fh.write("{not json\n[]\n")
    audit.record(root, action="ok", result="2")
    assert [e["result"] for e in _events(root)] == ["2", "1"]


def test_audit_read_spans_a_rotation(root, monkeypatch):
    monkeypatch.setattr(audit, "MAX_BYTES", 300)
    for i in range(12):
        audit.record(root, action="r", result=str(i))
    got = [e["result"] for e in _events(root, 100)]
    assert got[0] == "11" and len(got) > 3 and got == sorted(got, key=int, reverse=True)


# ---- overview additions -----------------------------------------------------------------------------------
def test_overview_reports_the_worker_and_the_last_failed_task(client, root, store):
    codes = lambda: {
        w["code"] for w in client.get(url("/overview"), headers=AUTH).json()["warnings"]
    }
    assert "worker_unavailable" in codes()
    heartbeat(root)
    assert "worker_unavailable" not in codes()
    t = new_task(store)
    store.update(
        t["task_id"],
        lambda x: x.update(
            status="failed", error_code="timeout", finished_at="2026-10-17T01:00:00Z"
        ),
    )
    body = client.get(url("/overview"), headers=AUTH).json()
    assert body["worker"]["alive"] is True
    assert body["last_failed_task"] == {
        "task_id": t["task_id"],
        "type": "backup",
        "backup_id": None,
        "finished_at": "2026-10-17T01:00:00Z",
        "error_code": "timeout",
    }
