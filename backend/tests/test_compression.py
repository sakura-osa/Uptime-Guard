"""ScopedGZipMiddleware: dashboard JSON reads are gzipped, downloads and writes are left alone."""

from __future__ import annotations

from starlette.applications import Starlette
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from app.core.compression import ScopedGZipMiddleware

BIG = {"rows": [{"status": 1, "count": 4} for _ in range(400)]}


async def stats(_request):
    return JSONResponse(BIG)


async def small(_request):
    return JSONResponse({"ok": True})


async def download(_request):
    body = b"x" * 5000
    return StreamingResponse(iter([body]), media_type="application/octet-stream", headers={"Content-Length": str(len(body))})


def make_client() -> TestClient:
    app = Starlette(
        routes=[
            Route("/api/v1/stats/batch/timespan", stats),
            Route("/api/v1/config/public", small),
            Route("/api/v1/data-management/backups/x/download", download),
        ]
    )
    app.add_middleware(ScopedGZipMiddleware)
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"])
    return TestClient(app)


def test_stats_json_is_gzipped_and_decodes_to_the_same_payload():
    r = make_client().get("/api/v1/stats/batch/timespan", headers={"Accept-Encoding": "gzip"})
    assert r.headers["content-encoding"] == "gzip"
    assert "accept-encoding" in r.headers["vary"].lower()
    assert r.json() == BIG  # the client library inflates it transparently


def test_no_gzip_without_accept_encoding():
    r = make_client().get("/api/v1/stats/batch/timespan", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in r.headers
    assert r.json() == BIG


def test_tiny_responses_are_not_compressed():
    r = make_client().get("/api/v1/config/public", headers={"Accept-Encoding": "gzip"})
    assert "content-encoding" not in r.headers


def test_downloads_keep_their_content_length_and_are_not_compressed():
    r = make_client().get("/api/v1/data-management/backups/x/download", headers={"Accept-Encoding": "gzip"})
    assert "content-encoding" not in r.headers
    assert r.headers["content-length"] == "5000"


def test_cors_headers_survive_compression():
    r = make_client().get(
        "/api/v1/stats/batch/timespan", headers={"Accept-Encoding": "gzip", "Origin": "http://dash.example"}
    )
    assert r.headers["access-control-allow-origin"] == "*"
    assert r.headers["content-encoding"] == "gzip"
