"""FastAPI dependencies — providers shared with services (in-process, not HTTP)."""

from __future__ import annotations

from app.core.env_provider import EnvProvider, get_env_provider
from app.core.settings_provider import SettingsProvider, get_settings_provider


def env_provider() -> EnvProvider:
    return get_env_provider()


def settings_provider() -> SettingsProvider:
    return get_settings_provider()
