from __future__ import annotations

import json
import threading
import time
from copy import deepcopy
from typing import Any

from sqlalchemy import select

from app.core.logger import get_logger
from app.core.settings_defaults import (
    apply_db_settings,
    default_settings,
    flatten_settings,
)
from app.db.models import ConfigMeta, SystemSetting

log = get_logger(__name__)


class SettingsProvider:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._snapshot: dict[str, Any] = default_settings()
        self._generation: int = 0
        self._generation_updated_at = None
        self._loaded_from_db: bool = False

    @property
    def generation(self) -> int:
        with self._lock:
            return self._generation

    @property
    def generation_updated_at(self):
        """Wall-clock time at which the loaded config generation changed."""
        with self._lock:
            return self._generation_updated_at

    def get_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return deepcopy(self._snapshot)

    def get(self, key: str, default: Any = None) -> Any:
        """Dotted key, e.g. ``scheduler.interval`` or ``ui.latency.show_sparkline``."""
        with self._lock:
            if not key:
                return default

            parts = str(key).split(".")
            cur: Any = self._snapshot

            for part in parts:
                if not isinstance(cur, dict) or part not in cur:
                    return default
                cur = cur[part]

            return deepcopy(cur) if isinstance(cur, (dict, list)) else cur

    def get_namespace(self, name: str) -> dict[str, Any]:
        val = self.get(name, {})
        return val if isinstance(val, dict) else {}

    def is_db_backed(self) -> bool:
        """True after a successful reload_from_db that found the settings schema."""
        with self._lock:
            return self._loaded_from_db

    def use_defaults_only(self) -> None:
        with self._lock:
            self._snapshot = default_settings()
            self._generation = 0
            self._generation_updated_at = None
            self._loaded_from_db = False

    async def reload_from_db(self, session) -> bool:
        """
        Load system settings from DB.

        Failure behavior:
        - SystemSetting load failure: reload fails and previous snapshot is kept.
        - ConfigMeta load failure: generation falls back to 0.
        """

        t0 = time.perf_counter()

        try:
            flat = await self._load_settings(session)
            t1 = time.perf_counter()
            generation, generation_updated_at = await self._load_generation(session)
            t2 = time.perf_counter()

            merged = apply_db_settings(
                default_settings(),
                flat,
            )
            t3 = time.perf_counter()
            self._check_stored_rules(merged)
            t4 = time.perf_counter()

            self._update_snapshot(
                merged=merged,
                generation=generation,
                generation_updated_at=generation_updated_at,
            )
            t5 = time.perf_counter()

            log.debug(
                "[PERF] SettingsProvider reload: "
                "settings=%.1fms "
                "generation=%.1fms "
                "merge=%.1fms "
                "snapshot=%.1fms "
                "total=%.1fms "
                "keys=%d "
                "generation=%s",
                (t1 - t0) * 1000,
                (t2 - t1) * 1000,
                (t3 - t2) * 1000,
                (t5 - t4) * 1000,
                (t5 - t0) * 1000,
                len(flat),
                generation,
            )

            log.debug(
                "SettingsProvider reloaded from DB (keys=%s generation=%s)",
                len(flat),
                generation,
            )

            return True

        except Exception as exc:
            log.warning(
                "SettingsProvider: DB load failed, using in-memory defaults/snapshot: %s",
                exc,
            )

            with self._lock:
                if not self._loaded_from_db and not self._snapshot:
                    self._snapshot = default_settings()

            return False

    async def _load_settings(self, session) -> dict[str, Any]:
        """Load system_settings into a flat key/value mapping."""
        result = await session.execute(select(SystemSetting))

        rows = result.scalars().all()

        return {row.key: row.value for row in rows}

    async def _load_generation(self, session):
        """
        Load ConfigMeta generation.

        Failure is intentionally non-fatal and returns 0.
        """
        try:
            meta_row = await session.get(ConfigMeta, 1)

            if meta_row is None:
                return 0, None

            return int(meta_row.generation or 0), meta_row.updated_at

        except Exception:
            return 0, None

    @staticmethod
    def _check_stored_rules(settings: dict[str, Any]) -> None:
        """Self-check after every load: log stored Maintenance/DND rules that can not be evaluated.

        Never raises: a broken stored rule must not stop the watcher (design 5.2); it is skipped at evaluation time.
        """
        from app.core.schedule_rules import normalize_schedule_block

        for kind in ("maintenance", "dnd"):
            block = (settings.get("time_windows") or {}).get(kind)
            if not isinstance(block, dict):
                continue
            try:
                result = normalize_schedule_block(block, strict=False)
            except Exception as exc:
                log.error("time_windows.%s: stored rules could not be read: %s", kind, exc)
                continue
            for warning in getattr(result, "warnings", ()) or ():
                log.warning("time_windows.%s: stored rule skipped: %s", kind, warning)

    def _update_snapshot(
        self,
        *,
        merged: dict[str, Any],
        generation: int,
        generation_updated_at=None,
    ) -> None:
        """Atomically replace the runtime settings snapshot."""
        with self._lock:
            self._snapshot = merged
            self._generation = generation
            self._generation_updated_at = generation_updated_at
            self._loaded_from_db = True

    async def materialize_defaults_if_empty(self, session) -> bool:
        """
        If no system_settings rows exist, insert code defaults and generation=1.
        Safe no-op if tables missing or already populated.
        """
        try:
            result = await session.execute(select(SystemSetting).limit(1))

            if result.scalars().first() is not None:
                return False

            flat = flatten_settings(default_settings())

            for key, value in flat.items():
                category = key.split(".", 1)[0] if "." in key else "system"

                session.add(
                    SystemSetting(
                        key=key,
                        value=value,
                        category=category,
                        description=None,
                    )
                )

            meta = await session.get(ConfigMeta, 1)

            if meta is None:
                session.add(
                    ConfigMeta(
                        id=1,
                        generation=1,
                    )
                )
            else:
                meta.generation = max(
                    int(meta.generation or 0),
                    1,
                )

            await session.commit()

            log.info(
                "SettingsProvider: materialized code defaults (%s keys)",
                len(flat),
            )

            await self.reload_from_db(session)

            return True

        except Exception as exc:
            log.warning(
                "SettingsProvider: materialize_defaults skipped: %s",
                exc,
            )

            try:
                await session.rollback()
            except Exception:
                pass

            self.use_defaults_only()
            return False


_provider: SettingsProvider | None = None
_provider_lock = threading.Lock()


def get_settings_provider() -> SettingsProvider:
    global _provider

    with _provider_lock:
        if _provider is None:
            _provider = SettingsProvider()

        return _provider


def set_settings_provider(provider: SettingsProvider) -> None:
    global _provider

    with _provider_lock:
        _provider = provider
