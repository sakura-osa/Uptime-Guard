"""
Runtime settings facade for P1.

Primary: SettingsProvider (DB + code defaults).
Fallback: legacy file Config — only when DB-backed settings are not loaded,
or a specific key is absent (avoids breaking deploys mid-migration).

Call sites should use get_runtime_settings() instead of Config().
"""

from __future__ import annotations

import threading
from typing import Any

from app.core.settings_provider import get_settings_provider

_MISSING = object()

# Legacy flat / yaml keys → SettingsProvider dotted paths
_KEY_MAP = {
    "interval": "scheduler.interval",
    "timespan_hours": "scheduler.timespan_hours",
    "max_blocks": "scheduler.max_blocks",
    "history_retention_hours": "scheduler.history_retention_hours",
    "maintenance": "time_windows.maintenance",
    "do_not_disturb": "time_windows.dnd",
    "checkers": "checkers",
    "notifications.enabled": "checkers.notifications.enabled",
}


def _map_key(key: str) -> str:
    if key in _KEY_MAP:
        return _KEY_MAP[key]
    # maintenance.enabled → time_windows.maintenance.enabled
    if key.startswith("maintenance."):
        return "time_windows.maintenance." + key[len("maintenance.") :]
    if key.startswith("do_not_disturb."):
        return "time_windows.dnd." + key[len("do_not_disturb.") :]
    return key


class RuntimeSettings:
    def __init__(self) -> None:
        self._legacy = None
        self._lock = threading.Lock()

    # def _get_legacy(self):
    #     if self._legacy is None:
    #         from app.core.config import Config

    #         self._legacy = Config()
    #     return self._legacy

    def _db_ready(self) -> bool:
        return bool(get_settings_provider().is_db_backed())

    def get(self, key: str, default: Any = None) -> Any:
        sp = get_settings_provider()
        mapped = _map_key(key)

        if self._db_ready():
            val = sp.get(mapped, _MISSING)

            if val is not _MISSING and val is not None:
                return val

            # Try original key as fallback.
            if mapped != key:
                val = sp.get(key, _MISSING)

                if val is not _MISSING and val is not None:
                    return val

        return default
        # try:
        #     return self._get_legacy().get(key, default)
        # except Exception:
        #     return default

    def get_maintenance(self) -> dict:
        """Always return a full normalized block: enabled, rules, schedules."""
        return self._normalized_time_window("time_windows.maintenance")

    def get_do_not_disturb(self) -> dict:
        """Always return a full normalized block: enabled, rules, schedules."""
        return self._normalized_time_window("time_windows.dnd")

    def _normalized_time_window(self, path: str) -> dict:
        from app.core.schedule_rules import normalize_schedule_block

        block: dict = {}
        if self._db_ready():
            raw = get_settings_provider().get(path) or {}
            if isinstance(raw, dict):
                block = raw
        normalized = normalize_schedule_block(block, strict=False)
        return normalized.to_dict()

    def get_checkers(self) -> dict:
        if self._db_ready():
            c = get_settings_provider().get("checkers")
            if isinstance(c, dict):
                return c
        # try:
        #     leg = self._get_legacy()
        #     if hasattr(leg, "get_checkers"):
        #         return leg.get_checkers() or {}
        # except Exception:
        #     pass
        return {}


_instance: RuntimeSettings | None = None
_inst_lock = threading.Lock()


def get_runtime_settings() -> RuntimeSettings:
    global _instance
    with _inst_lock:
        if _instance is None:
            _instance = RuntimeSettings()
        return _instance
