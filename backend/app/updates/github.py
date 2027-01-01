"""Fetch the latest GitHub release for this project."""

from __future__ import annotations

import os
from typing import Any

import aiohttp

from app.core.logger import get_logger

log = get_logger(__name__)

DEFAULT_REPO = "sakura-osa/Uptime-Guard"
USER_AGENT = "Uptime-Guard-UpdateCheck/1.0"


def repo_slug() -> str:
    return (os.environ.get("UG_UPDATE_GITHUB_REPO") or DEFAULT_REPO).strip() or DEFAULT_REPO


async def fetch_latest_release(timeout_seconds: float = 15.0) -> dict[str, Any]:
    """Return {tag, name, html_url} for the latest non-draft release.

    Raises RuntimeError with a short message on failure.
    """
    slug = repo_slug()
    url = f"https://api.github.com/repos/{slug}/releases/latest"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": USER_AGENT,
    }
    token = (os.environ.get("UG_UPDATE_GITHUB_TOKEN") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"

    timeout = aiohttp.ClientTimeout(total=timeout_seconds)
    try:
        async with aiohttp.ClientSession(timeout=timeout, headers=headers) as session:
            async with session.get(url) as resp:
                if resp.status == 404:
                    raise RuntimeError(f"GitHub repo or releases not found ({slug})")
                if resp.status == 403:
                    raise RuntimeError("GitHub API rate limited or forbidden")
                if resp.status >= 400:
                    raise RuntimeError(f"GitHub returned HTTP {resp.status}")
                data = await resp.json()
    except aiohttp.ClientError as exc:
        raise RuntimeError(f"GitHub request failed: {exc}") from exc

    if not isinstance(data, dict):
        raise RuntimeError("GitHub returned an unexpected payload")

    tag = str(data.get("tag_name") or "").strip()
    if not tag:
        raise RuntimeError("GitHub latest release has no tag_name")

    return {
        "tag": tag.lstrip("vV"),
        "name": str(data.get("name") or tag).strip(),
        "html_url": str(data.get("html_url") or f"https://github.com/{slug}/releases/tag/{tag}").strip(),
    }
