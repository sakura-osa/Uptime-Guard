"""GitHub latest-release client (mocked HTTP)."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from app.updates.github import fetch_latest_release, repo_slug


def test_repo_slug_default_and_env(monkeypatch):
    monkeypatch.delenv("UG_UPDATE_GITHUB_REPO", raising=False)
    assert repo_slug() == "sakura-osa/Uptime-Guard"
    monkeypatch.setenv("UG_UPDATE_GITHUB_REPO", "org/other")
    assert repo_slug() == "org/other"


@pytest.mark.asyncio
async def test_fetch_latest_release_ok():
    payload = {
        "tag_name": "v0.0.8",
        "name": "Release 0.0.8",
        "html_url": "https://github.com/sakura-osa/Uptime-Guard/releases/tag/v0.0.8",
    }

    class FakeResp:
        status = 200

        async def json(self):
            return payload

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    class FakeSession:
        def get(self, *args, **kwargs):
            return FakeResp()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    with patch("app.updates.github.aiohttp.ClientSession", return_value=FakeSession()):
        rel = await fetch_latest_release()
    assert rel["tag"] == "0.0.8"
    assert "html_url" in rel
    assert rel["name"] == "Release 0.0.8"


@pytest.mark.asyncio
async def test_fetch_latest_release_http_error():
    class FakeResp:
        status = 503

        async def json(self):
            return {}

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    class FakeSession:
        def get(self, *args, **kwargs):
            return FakeResp()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    with patch("app.updates.github.aiohttp.ClientSession", return_value=FakeSession()):
        with pytest.raises(RuntimeError, match="HTTP 503"):
            await fetch_latest_release()
