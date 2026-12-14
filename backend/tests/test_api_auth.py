import asyncio
import logging

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.responses import Response

from app.api.v1 import system_info
from app.core import api_auth
from app.checks.base import BaseChecker
from app.data_mgmt import tickets

TOKEN = "a" * 64


def make_client() -> TestClient:
    app = FastAPI()
    app.middleware("http")(api_auth.protect_api)

    @app.get("/api/v1/entities")
    async def entities():
        return {"ok": True}

    @app.get("/api/v1/config/public")
    async def public_config():
        return {"ok": True}

    @app.get("/api/v1/data-mgmt/overview")
    async def data_management():
        return {"ok": True}

    @app.get("/api/v1/data-mgmt/backups/{backup_id}/download")
    async def backup_download(backup_id: str):
        return {"ok": True, "id": backup_id}

    @app.get("/api/v1/data-mgmt/seeds/{seed_id}/download")
    async def seed_download(seed_id: str):
        return {"ok": True, "id": seed_id}

    @app.get("/api/v1/data-mgmt/backups/{backup_id}/seed/download")
    async def backup_seed_download(backup_id: str):
        return {"ok": True, "id": backup_id}

    @app.get("/api/v1/system/logs")
    async def system_logs():
        return {"ok": True}

    @app.get("/api/v1/system/logs/archive")
    async def system_logs_archive():
        return {"ok": True}

    @app.get("/healthz")
    async def health():
        return {"ok": True}

    return TestClient(app)


def test_protected_api_requires_bearer_token(monkeypatch):
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: TOKEN)
    client = make_client()

    assert client.get("/api/v1/entities").status_code == 401
    assert client.get("/api/v1/entities", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert client.get("/api/v1/entities", headers={"Authorization": f"Bearer {TOKEN}"}).json() == {
        "ok": True
    }
    assert client.get("/api/v1/data-mgmt/overview").status_code == 401
    assert client.get(
        "/api/v1/data-mgmt/overview",
        headers={"Authorization": f"Bearer {TOKEN}"},
    ).status_code == 200


def test_protected_api_fails_closed_without_configured_token(monkeypatch):
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: "")
    response = make_client().get("/api/v1/entities")

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "api_auth_not_configured"


def test_log_download_tickets_are_limited_to_download_routes(monkeypatch):
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: TOKEN)
    client = make_client()
    filtered_ticket, _ = tickets.mint(
        TOKEN,
        tickets.KIND_SYSTEM_LOG_DOWNLOAD,
        "filtered",
    )
    archive_ticket, _ = tickets.mint(
        TOKEN,
        tickets.KIND_SYSTEM_LOG_DOWNLOAD,
        "archive",
    )

    assert client.get(
        f"/api/v1/system/logs?download=true&ticket={filtered_ticket}"
    ).status_code == 200
    assert client.get(
        f"/api/v1/system/logs?ticket={filtered_ticket}"
    ).status_code == 401
    assert client.get(
        f"/api/v1/system/logs/archive?ticket={archive_ticket}"
    ).status_code == 200
    assert client.get(
        f"/api/v1/system/logs/archive?extra=1&ticket={archive_ticket}"
    ).status_code == 401
    assert client.get(
        f"/api/v1/entities?download=true&ticket={filtered_ticket}"
    ).status_code == 401


def test_data_mgmt_download_tickets_are_resource_and_route_scoped(monkeypatch):
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: TOKEN)
    client = make_client()
    backup_ticket, _ = tickets.mint(TOKEN, tickets.KIND_BACKUP_DUMP, "backup-1")
    seed_ticket, _ = tickets.mint(TOKEN, tickets.KIND_SEED, "seed-1")
    companion_ticket, _ = tickets.mint(TOKEN, tickets.KIND_SEED, "backup-2")

    assert client.get(
        f"/api/v1/data-mgmt/backups/backup-1/download?ticket={backup_ticket}"
    ).status_code == 200
    assert client.get(
        f"/api/v1/data-mgmt/seeds/seed-1/download?ticket={seed_ticket}"
    ).status_code == 200
    assert client.get(
        f"/api/v1/data-mgmt/backups/backup-2/seed/download?ticket={companion_ticket}"
    ).status_code == 200

    # A valid ticket cannot authorize another resource, route, method, or query shape.
    assert client.get(
        f"/api/v1/data-mgmt/backups/backup-2/download?ticket={backup_ticket}"
    ).status_code == 401
    assert client.get(
        f"/api/v1/data-mgmt/backups/backup-1/download?ticket={seed_ticket}"
    ).status_code == 401
    assert client.get(
        f"/api/v1/data-mgmt/backups/backup-1/download?ticket={backup_ticket}&extra=1"
    ).status_code == 401
    assert client.get(
        f"/api/v1/data-mgmt/backups/backup-1/download/other?ticket={backup_ticket}"
    ).status_code == 401
    assert client.post(
        f"/api/v1/data-mgmt/backups/backup-1/download?ticket={backup_ticket}"
    ).status_code == 401


def test_system_log_ticket_minting_is_mode_scoped(monkeypatch):
    monkeypatch.setattr(system_info, "get_api_auth_token", lambda: TOKEN)

    filtered = asyncio.run(system_info.create_system_log_download_ticket(Response()))
    archive = asyncio.run(system_info.create_system_log_download_ticket(Response(), archive=True))

    assert tickets.verify(TOKEN, filtered["ticket"], tickets.KIND_SYSTEM_LOG_DOWNLOAD, "filtered")
    assert not tickets.verify(TOKEN, filtered["ticket"], tickets.KIND_SYSTEM_LOG_DOWNLOAD, "archive")
    assert tickets.verify(TOKEN, archive["ticket"], tickets.KIND_SYSTEM_LOG_DOWNLOAD, "archive")
    assert not tickets.verify(TOKEN, archive["ticket"], tickets.KIND_SYSTEM_LOG_DOWNLOAD, "filtered")


def test_health_and_public_bootstrap_do_not_require_token(monkeypatch):
    monkeypatch.setattr(api_auth, "get_api_auth_token", lambda: "")
    client = make_client()

    assert client.get("/healthz").status_code == 200
    assert client.get("/api/v1/config/public").status_code == 200


def test_cors_rejects_wildcard_origins():
    assert api_auth.parse_cors_allowed_origins("https://one.example, https://two.example") == [
        "https://one.example",
        "https://two.example",
    ]
    try:
        api_auth.parse_cors_allowed_origins("*")
    except ValueError as exc:
        assert "explicit origins" in str(exc)
    else:
        raise AssertionError("wildcard CORS origin must be rejected")


def test_checker_status_post_uses_configured_api_token(monkeypatch):
    monkeypatch.setattr("app.checks.base.get_api_auth_token", lambda: TOKEN)
    checker = BaseChecker.__new__(BaseChecker)
    checker.log = logging.getLogger(__name__)
    captured = {}

    class Response:
        status = 200

        async def json(self, content_type=None):
            return {}

    class RequestContext:
        async def __aenter__(self):
            return Response()

        async def __aexit__(self, *_):
            return False

    class Session:
        def post(self, url, *, json, headers):
            captured.update(url=url, payload=json, headers=headers)
            return RequestContext()

    asyncio.run(
        checker.post_status(
            Session(),
            {"entity_id": 12},
            status=1,
            message="ok",
            start_time=0,
            response_time_ms=12,
        )
    )

    assert captured["headers"] == {"Authorization": f"Bearer {TOKEN}"}
