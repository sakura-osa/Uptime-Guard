"""Data management (read-only): catalog rules, admin-token gate, verify, download, audit."""

from __future__ import annotations

import hashlib
import json
import os
import stat
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core import api_auth
from app.core.env_provider import EnvProvider
from app.data_mgmt import audit, auth, catalog
from app.data_mgmt.config import DataMgmtConfig, get_config, load_config
from app.data_mgmt.router import parse_range, router

TOKEN = "t" * 32
AUTH = {"Authorization": f"Bearer {TOKEN}"}


# ---- helpers -------------------------------------------------------------------------------------------
def make_backup(root: Path, stem: str, payload: bytes = b"PGDMP-test-archive", **manifest) -> Path:
    """A published backup: dump + manifest (manifest last, like db-migrate.sh)."""
    dump = root / f"{stem}.dump"
    dump.write_bytes(payload)
    values = {
        "format": "1",
        "created": "20261016T120000Z",
        "source_db": "stats_db",
        "server_version_num": "160015",
        "quiesced": "0",
        "sha256": hashlib.sha256(payload).hexdigest(),
        "cron_jobs": "0",
        "alembic": "d3f8a1c92e57",
        "schema": "uptime_monitor",
        "size_bytes": str(len(payload)),
        "trigger": "manual",
    }
    values.update({k: v for k, v in manifest.items() if v is not None})
    lines = [f"{k}={v}" for k, v in values.items()]
    lines += ["table.entity=-", "table.history=-", "seq.entity_id_seq=-", "cronjob=ignored"]
    (root / f"{stem}.dump.manifest").write_text("\n".join(lines) + "\n")
    return dump


@pytest.fixture()
def root(tmp_path):
    (tmp_path / ".dm").mkdir()
    catalog.clear_cache()
    return tmp_path


@pytest.fixture()
def cfg(root):
    return DataMgmtConfig(
        admin_token=TOKEN,
        backup_dir=root,
        trusted_proxy=False,
        environment="Production",
        stale_days=7,
    )


@pytest.fixture()
def client(cfg, monkeypatch):
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: cfg
    return TestClient(app)


def url(path: str) -> str:
    return f"/api/v1/data-mgmt{path}"


def audit_events(root: Path) -> list[dict]:
    path = audit.audit_path(root)
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


# ---- config --------------------------------------------------------------------------------------------
def test_module_is_off_without_a_token():
    assert not load_config(EnvProvider({})).enabled


def test_a_short_token_keeps_the_module_off():
    assert not load_config(EnvProvider({"DATA_MGMT_ADMIN_TOKEN": "short"})).enabled


def test_config_reads_environment():
    cfg = load_config(
        EnvProvider(
            {
                "DATA_MGMT_ADMIN_TOKEN": TOKEN,
                "DATA_MGMT_BACKUP_DIR": "/data/b",
                "DATA_MGMT_TRUSTED_PROXY": "1",
                "DATA_MGMT_STALE_DAYS": "3",
            }
        )
    )
    assert cfg.enabled and cfg.backup_dir == Path("/data/b") and cfg.trusted_proxy
    assert cfg.stale_days == 3


def test_global_api_token_takes_precedence_over_legacy_data_token():
    cfg = load_config(
        EnvProvider(
            {
                "API_AUTH_TOKEN": TOKEN,
                "DATA_MGMT_ADMIN_TOKEN": "l" * 32,
            }
        )
    )

    assert cfg.admin_token == TOKEN


# ---- catalog -------------------------------------------------------------------------------------------
def test_ids_are_restricted():
    for ok in ("20261016T120000Z-stats_db", "a", "x.y-z_1"):
        assert catalog.is_valid_id(ok)
    for bad in ("", ".hidden", "../etc/passwd", "a/b", "a b", "a\\b", "x" * 129, "a\x00b", "é"):
        assert not catalog.is_valid_id(bad)


def test_completed_backup_fields(root):
    make_backup(
        root, "b1", app_version="1.0.1", app_commit="abc", note="before upgrade", quiesced="1"
    )
    b = catalog.load_backup(root, "b1")
    assert b.status == "completed" and b.problems == []
    assert (b.source_db, b.alembic, b.trigger, b.quiesced) == (
        "stats_db",
        "d3f8a1c92e57",
        "manual",
        True,
    )
    assert (b.app_version, b.app_commit, b.note) == ("1.0.1", "abc", "before upgrade")
    assert b.created_at == "2026-10-16T12:00:00Z"
    assert b.size_bytes == len(b"PGDMP-test-archive")
    assert "table.entity" not in b.to_dict() and "/" not in b.filename


def test_pre_v12_manifest_is_still_readable(root):
    make_backup(
        root, "old", schema=None, size_bytes=None, trigger=None, pg_dump_version=None, quiesced="0"
    )
    text = (root / "old.dump.manifest").read_text()
    (root / "old.dump.manifest").write_text(
        "\n".join(
            ln
            for ln in text.splitlines()
            if not ln.startswith(("schema=", "size_bytes=", "trigger="))
        )
    )
    b = catalog.load_backup(root, "old")
    assert b.status == "completed" and b.trigger == "unknown" and b.schema is None


def test_pre_restore_copies_are_recognised_by_name(root):
    make_backup(root, "20261016T000000Z-stats_db-target-before-replace", trigger=None)
    text = (root / "20261016T000000Z-stats_db-target-before-replace.dump.manifest").read_text()
    (root / "20261016T000000Z-stats_db-target-before-replace.dump.manifest").write_text(
        "\n".join(ln for ln in text.splitlines() if not ln.startswith("trigger="))
    )
    assert (
        catalog.load_backup(root, "20261016T000000Z-stats_db-target-before-replace").trigger
        == "pre-restore"
    )


def test_a_dump_without_manifest_is_incomplete(root):
    (root / "half.dump").write_bytes(b"PGDMP-par")
    b = catalog.load_backup(root, "half")
    assert b.status == "incomplete" and b.problems == ["manifest_missing"]


def test_size_mismatch_is_corrupt_without_hashing(root):
    make_backup(root, "b", size_bytes="999")
    b = catalog.load_backup(root, "b")
    assert b.status == "corrupt" and "size_mismatch" in b.problems


def test_manifest_without_checksum_is_corrupt(root):
    make_backup(root, "b")
    p = root / "b.dump.manifest"
    p.write_text("\n".join(ln for ln in p.read_text().splitlines() if not ln.startswith("sha256=")))
    assert catalog.load_backup(root, "b").status == "corrupt"


def test_verify_ok_and_mismatch_are_cached_per_file_state(root):
    make_backup(root, "b")
    assert catalog.verify_checksum(root, "b")["result"] == "ok"
    assert catalog.load_backup(root, "b").checksum == "ok"
    dump = root / "b.dump"
    dump.write_bytes(b"PGDMP-test-archiX")  # same size, different content
    os.utime(dump, ns=(1, 2))  # force a distinct mtime so the cached "ok" cannot apply
    assert catalog.load_backup(root, "b").checksum == "unverified"
    res = catalog.verify_checksum(root, "b")
    assert res["result"] == "mismatch" and res["expected"] != res["actual"]
    b = catalog.load_backup(root, "b")
    assert b.status == "corrupt" and "checksum_mismatch" in b.problems


def test_list_ignores_hidden_partial_symlinks_and_directories(root, tmp_path_factory):
    make_backup(root, "good")
    (root / ".partial").mkdir()
    (root / ".partial" / "x.dump").write_bytes(b"x")
    (root / ".hidden.dump").write_bytes(b"x")
    (root / "adir.dump").mkdir()
    outside = tmp_path_factory.mktemp("outside") / "secret.dump"
    outside.write_bytes(b"secret")
    (root / "link.dump").symlink_to(outside)
    (root / "notes.txt").write_text("hi")
    assert [b.backup_id for b in catalog.list_backups(root)] == ["good"]


def test_symlinked_manifest_is_not_followed(root, tmp_path_factory):
    make_backup(root, "b")
    outside = tmp_path_factory.mktemp("o") / "m"
    outside.write_text("sha256=" + "0" * 64)
    (root / "b.dump.manifest").unlink()
    (root / "b.dump.manifest").symlink_to(outside)
    assert catalog.load_backup(root, "b").status == "incomplete"


def test_oversized_manifest_is_rejected(root):
    make_backup(root, "b")
    (root / "b.dump.manifest").write_text("note=" + "x" * (catalog.MAX_MANIFEST_BYTES + 1))
    assert catalog.parse_manifest(root / "b.dump.manifest") is None


def test_list_is_newest_first(root):
    make_backup(root, "a", created="20261001T000000Z")
    make_backup(root, "c", created="20261003T000000Z")
    make_backup(root, "b", created="20261002T000000Z")
    assert [b.backup_id for b in catalog.list_backups(root)] == ["c", "b", "a"]


# ---- the admin-token gate -------------------------------------------------------------------------------
PROTECTED = [
    ("GET", "/overview"),
    ("GET", "/backups"),
    ("GET", "/backups/b1"),
    ("POST", "/backups/b1/verify"),
    ("GET", "/backups/b1/download"),
]


@pytest.mark.parametrize(("method", "path"), PROTECTED)
def test_module_answers_404_when_no_token_is_configured(root, monkeypatch, method, path):
    make_backup(root, "b1")
    off = DataMgmtConfig("", root, False, "", 7)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: off
    resp = TestClient(app).request(method, url(path), headers=AUTH)
    assert resp.status_code == 404 and resp.json() == {"detail": "Not Found"}


@pytest.mark.parametrize(("method", "path"), PROTECTED)
def test_missing_or_wrong_token_is_401(client, root, method, path):
    make_backup(root, "b1")
    for headers in (
        {},
        {"Authorization": "Bearer nope"},
        {"Authorization": f"Basic {TOKEN}"},
        {"Authorization": TOKEN},
    ):
        resp = client.request(method, url(path), headers=headers)
        assert resp.status_code == 401, headers
        assert resp.json()["detail"]["code"] == "unauthorized"
        assert resp.headers["www-authenticate"] == "Bearer"


def test_correct_token_is_accepted(client):
    assert client.get(url("/overview"), headers=AUTH).status_code == 200


def test_failures_are_limited_per_address(client):
    for _ in range(auth.MAX_FAILURES):
        assert (
            client.get(url("/overview"), headers={"Authorization": "Bearer x"}).status_code == 401
        )
    blocked = client.get(
        url("/overview"), headers=AUTH
    )  # even the right token waits out the window
    assert blocked.status_code == 429 and int(blocked.headers["retry-after"]) >= 1


def test_failed_logins_are_audited_without_the_token(client, root):
    client.get(url("/overview"), headers={"Authorization": "Bearer super-secret-guess"})
    events = audit_events(root)
    assert events[-1]["action"] == "auth.failed" and events[-1]["result"] == "denied"
    assert "super-secret-guess" not in audit.audit_path(root).read_text()


def test_forwarded_for_is_only_trusted_when_configured(root, monkeypatch):
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()

    def run(trusted: bool) -> str:
        cfg = DataMgmtConfig(TOKEN, root, trusted, "", 7)
        app = FastAPI()
        app.include_router(router, prefix="/api/v1/data-mgmt")
        app.dependency_overrides[get_config] = lambda: cfg
        TestClient(app).get(
            url("/overview"), headers={"X-Forwarded-For": "203.0.113.9", "Authorization": "x"}
        )
        return audit_events(root)[-1]["src_ip"]

    assert run(False) != "203.0.113.9"
    assert run(True) == "203.0.113.9"


# ---- list / detail / overview ------------------------------------------------------------------------
def test_list_filters_and_pages(client, root):
    make_backup(root, "m1", created="20261001T000000Z", trigger="manual", note="Alpha")
    make_backup(root, "s1", created="20261002T000000Z", trigger="scheduled")
    make_backup(root, "s2", created="20261003T000000Z", trigger="scheduled")
    (root / "inc.dump").write_bytes(b"x")
    body = client.get(url("/backups"), headers=AUTH).json()
    assert body["total"] == 4 and body["items"][0]["backup_id"] in {"s2", "inc"}
    assert client.get(url("/backups?status=incomplete"), headers=AUTH).json()["total"] == 1
    assert client.get(url("/backups?trigger=scheduled"), headers=AUTH).json()["total"] == 2
    assert client.get(url("/backups?q=alpha"), headers=AUTH).json()["items"][0]["backup_id"] == "m1"
    page = client.get(url("/backups?limit=1&offset=1"), headers=AUTH).json()
    assert page["total"] == 4 and len(page["items"]) == 1
    assert client.get(url("/backups?status=bogus"), headers=AUTH).status_code == 422
    assert client.get(url("/backups?limit=0"), headers=AUTH).status_code == 422


def test_detail_and_unknown_ids(client, root):
    make_backup(root, "b1")
    assert client.get(url("/backups/b1"), headers=AUTH).json()["backup_id"] == "b1"
    assert client.get(url("/backups/missing"), headers=AUTH).status_code == 404
    for bad in ("..%2Fetc%2Fpasswd", "%2e%2e", ".hidden", "a%20b"):
        assert client.get(url(f"/backups/{bad}"), headers=AUTH).status_code == 404, bad


def test_responses_never_contain_host_paths(client, root):
    make_backup(root, "b1")
    text = json.dumps(
        [client.get(url(p), headers=AUTH).json() for p in ("/overview", "/backups", "/backups/b1")]
    )
    assert str(root) not in text


def test_overview_counts_and_warnings(client, root):
    codes = lambda: {
        w["code"] for w in client.get(url("/overview"), headers=AUTH).json()["warnings"]
    }
    assert "no_backup" in codes()
    stale = (datetime.now(UTC) - timedelta(days=30)).strftime("%Y%m%dT%H%M%SZ")
    make_backup(root, "old", created=stale)
    assert {"stale_backup"} <= codes() and "no_backup" not in codes()
    fresh = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    make_backup(root, "new", created=fresh)
    (root / "half.dump").write_bytes(b"x")
    make_backup(root, "bad", size_bytes="1")
    body = client.get(url("/overview"), headers=AUTH).json()
    assert body["counts"] == {"completed": 2, "incomplete": 1, "corrupt": 1}
    assert body["latest_completed"]["backup_id"] == "new"
    assert "stale_backup" not in {w["code"] for w in body["warnings"]}
    assert {"incomplete_present", "corrupt_present", "env_not_included"} <= {
        w["code"] for w in body["warnings"]
    }
    assert body["disk"]["free_bytes"] > 0 and body["environment"] == "Production"


def test_overview_flags_a_missing_directory_and_unwritable_audit(cfg, tmp_path, monkeypatch):
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    gone = DataMgmtConfig(TOKEN, tmp_path / "nope", False, "", 7)
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: gone
    codes = {
        w["code"] for w in TestClient(app).get(url("/overview"), headers=AUTH).json()["warnings"]
    }
    assert {"backup_dir_missing", "audit_unwritable"} <= codes


# ---- verify ---------------------------------------------------------------------------------------------
def test_verify_endpoint_and_audit(client, root):
    make_backup(root, "b1")
    body = client.post(url("/backups/b1/verify"), headers=AUTH).json()
    assert body["result"] == "ok" and body["checks"] == ["sha256"]
    (root / "b1.dump").write_bytes(b"PGDMP-test-archiX")
    body = client.post(url("/backups/b1/verify"), headers=AUTH).json()
    assert body["result"] == "mismatch"
    assert [e["result"] for e in audit_events(root) if e["action"] == "backup.verify"] == [
        "ok",
        "mismatch",
    ]
    assert client.post(url("/backups/none/verify"), headers=AUTH).status_code == 404


# ---- range parsing -----------------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("header", "size", "expected"),
    [
        (None, 10, None),
        ("bytes=0-3", 10, (0, 3)),
        ("bytes=4-", 10, (4, 9)),
        ("bytes=-3", 10, (7, 9)),
        ("bytes=-50", 10, (0, 9)),
        ("bytes=2-999", 10, (2, 9)),
        ("bytes=10-", 10, "invalid"),
        ("bytes=5-2", 10, "invalid"),
        ("bytes=-0", 10, "invalid"),
        ("bytes=0-1,4-5", 10, None),
        ("items=0-1", 10, None),
        ("bytes=a-b", 10, None),
        ("bytes=0-0", 0, "invalid"),
    ],
)
def test_parse_range(header, size, expected):
    assert parse_range(header, size) == expected


# ---- download -------------------------------------------------------------------------------------------
PAYLOAD = bytes(range(256)) * 40  # 10240 bytes


def test_full_download_is_byte_identical_and_audited(client, root):
    make_backup(root, "b1", PAYLOAD)
    resp = client.get(url("/backups/b1/download"), headers=AUTH)
    assert resp.status_code == 200 and resp.content == PAYLOAD
    assert resp.headers["content-length"] == str(len(PAYLOAD))
    assert resp.headers["content-disposition"] == 'attachment; filename="b1.dump"'
    assert resp.headers["cache-control"] == "no-store" and resp.headers["accept-ranges"] == "bytes"
    ev = audit_events(root)[-1]
    assert (ev["action"], ev["object"], ev["result"]) == ("backup.download", "b1", "started")
    assert ev["detail"]["size"] == len(PAYLOAD)


def test_range_downloads(client, root):
    make_backup(root, "b1", PAYLOAD)
    part = client.get(url("/backups/b1/download"), headers={**AUTH, "Range": "bytes=100-199"})
    assert part.status_code == 206 and part.content == PAYLOAD[100:200]
    assert part.headers["content-range"] == f"bytes 100-199/{len(PAYLOAD)}"
    tail = client.get(url("/backups/b1/download"), headers={**AUTH, "Range": "bytes=-16"})
    assert tail.status_code == 206 and tail.content == PAYLOAD[-16:]
    bad = client.get(
        url("/backups/b1/download"), headers={**AUTH, "Range": f"bytes={len(PAYLOAD)}-"}
    )
    assert bad.status_code == 416 and bad.headers["content-range"] == f"bytes */{len(PAYLOAD)}"


def test_large_download_streams_in_chunks(client, root, monkeypatch):
    from app.data_mgmt import router as r

    monkeypatch.setattr(r, "STREAM_CHUNK", 1000)
    make_backup(root, "b1", PAYLOAD)
    assert client.get(url("/backups/b1/download"), headers=AUTH).content == PAYLOAD


def test_only_completed_backups_download(client, root):
    (root / "half.dump").write_bytes(b"x")
    make_backup(root, "bad", size_bytes="1")
    for bid in ("half", "bad"):
        resp = client.get(url(f"/backups/{bid}/download"), headers=AUTH)
        assert (
            resp.status_code == 409 and resp.json()["detail"]["code"] == "backup_not_downloadable"
        )
    assert not [e for e in audit_events(root) if e["action"] == "backup.download"]


def test_download_refuses_a_symlink(client, root, tmp_path_factory):
    outside = tmp_path_factory.mktemp("o") / "secret.dump"
    outside.write_bytes(b"top secret")
    (root / "evil.dump").symlink_to(outside)
    (root / "evil.dump.manifest").write_text(
        f"sha256={hashlib.sha256(b'top secret').hexdigest()}\n"
    )
    resp = client.get(url("/backups/evil/download"), headers=AUTH)
    assert resp.status_code == 404 and b"top secret" not in resp.content


def test_download_is_refused_when_the_audit_log_cannot_be_written(client, root):
    make_backup(root, "b1", PAYLOAD)
    (root / ".dm").rmdir()
    (root / ".dm").write_text("a file where the directory should be")
    resp = client.get(url("/backups/b1/download"), headers=AUTH)
    assert resp.status_code == 503 and resp.json()["detail"]["code"] == "audit_unavailable"
    assert PAYLOAD[:64] not in resp.content


def test_download_requires_the_token(client, root):
    make_backup(root, "b1", PAYLOAD)
    resp = client.get(url("/backups/b1/download"))
    assert resp.status_code == 401 and PAYLOAD[:64] not in resp.content
    assert not [e for e in audit_events(root) if e["action"] == "backup.download"]


# ---- audit log -------------------------------------------------------------------------------------------
def test_audit_lines_are_json_and_private(root):
    assert audit.record(root, action="x.y", result="ok", obj="o", src_ip="1.2.3.4", detail={"n": 1})
    ev = audit_events(root)[0]
    assert ev["actor"] == "admin-token" and ev["detail"] == {"n": 1} and ev["ts"].endswith("Z")
    assert stat.S_IMODE(audit.audit_path(root).stat().st_mode) == 0o600


def test_audit_sanitises_control_characters_and_length(root):
    audit.record(root, action="a\nb", result="ok", obj="x" * 1000)
    ev = audit_events(root)[0]
    assert "\n" not in ev["action"] and len(ev["object"]) == audit.MAX_FIELD
    assert len(audit.audit_path(root).read_text().splitlines()) == 1


def test_audit_rotates(root, monkeypatch):
    monkeypatch.setattr(audit, "MAX_BYTES", 200)
    for i in range(30):
        audit.record(root, action="a", result=str(i))
    assert (root / ".dm" / "audit.jsonl.1").exists()
    assert len(audit_events(root)) >= 1  # the live file keeps receiving events after a rotation


def test_audit_reports_failure_instead_of_raising(tmp_path):
    assert (
        audit.record(tmp_path / "missing" / "deeper", action="a", result="ok") is True
    )  # creates .dm
    (tmp_path / "f").write_text("x")
    assert audit.record(tmp_path / "f", action="a", result="ok") is False


# ---- wiring ---------------------------------------------------------------------------------------------
def test_router_is_mounted_in_the_application_api(cfg, monkeypatch):
    from app.api.v1.router import api_router

    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()
    app = FastAPI()
    app.include_router(api_router)
    app.dependency_overrides[get_config] = lambda: cfg
    c = TestClient(app)
    assert c.get(url("/overview"), headers=AUTH).status_code == 200
    assert c.get(url("/overview")).status_code == 401



def test_download_tickets_pass_through_global_and_data_mgmt_auth(root, cfg, monkeypatch):
    """Native downloads carry a scoped ticket, not the API bearer header."""
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: TOKEN)
    monkeypatch.setattr(auth, "FAIL_DELAY_SECONDS", 0)
    auth.limiter.reset()

    backup_id = "ticket-backup"
    make_backup(root, backup_id)
    (root / f"{backup_id}.seed.json").write_text('{"meta":{}}', encoding="utf-8")

    app = FastAPI()
    app.middleware("http")(api_auth.protect_api)
    app.include_router(router, prefix="/api/v1/data-mgmt")
    app.dependency_overrides[get_config] = lambda: cfg
    client = TestClient(app)

    backup_ticket_response = client.post(
        url(f"/backups/{backup_id}/download-ticket"), headers=AUTH
    )
    assert backup_ticket_response.status_code == 200
    backup_ticket = backup_ticket_response.json()["ticket"]
    backup_download = client.get(
        url(f"/backups/{backup_id}/download"), params={"ticket": backup_ticket}
    )
    assert backup_download.status_code == 200
    assert backup_download.content == b"PGDMP-test-archive"

    seed_ticket_response = client.post(
        url(f"/seeds/{backup_id}/download-ticket"), headers=AUTH
    )
    assert seed_ticket_response.status_code == 200
    seed_ticket = seed_ticket_response.json()["ticket"]
    seed_download = client.get(
        url(f"/seeds/{backup_id}/download"), params={"ticket": seed_ticket}
    )
    assert seed_download.status_code == 200
    assert seed_download.content == b'{"meta":{}}'
