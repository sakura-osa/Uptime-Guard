import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.api_docs import api_docs_enabled, api_docs_kwargs


@pytest.mark.parametrize("value", ["Development", "development", " DEVELOPMENT "])
def test_docs_enabled_only_in_development(value):
    assert api_docs_enabled(value) is True


@pytest.mark.parametrize("value", [None, "", "Production", "production", "staging", "dev"])
def test_docs_disabled_otherwise(value):
    assert api_docs_enabled(value) is False


@pytest.mark.parametrize(
    ("mode", "status"),
    [("Development", 200), ("Production", 404), (None, 404)],
)
def test_docs_routes_follow_production_mode(mode, status):
    client = TestClient(FastAPI(**api_docs_kwargs(mode)))
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == status, path
