"""
L0 deployment identity — not stored as editable app settings.
"""

from __future__ import annotations

from typing import Any

from app.core.build_info import resolve_build_info
from app.core.env_provider import EnvProvider, get_env_provider


def get_meta(env: EnvProvider | None = None) -> dict[str, Any]:
    """
    Resolve version / build_time / production_mode.

    Order: environment override, then the image's build-info.json (app/core/build_info.py), then
    safe placeholders.
    Never read from DB system_settings.
    """
    e = env or get_env_provider()
    info = resolve_build_info(e)
    return {
        "version": info["version"],
        "build_time": info["build_time"],
        "production_mode": e.get("PRODUCTION_MODE") or "production",
    }
