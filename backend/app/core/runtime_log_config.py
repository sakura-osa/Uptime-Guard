"""
UI/DB-backed logging configuration (hot-reloadable).

Values here are sourced from runtime_settings (backed by ConfigCache, which
already does its own hot-reload from the DB), with safe fallbacks to the
static defaults in logging_config.py.

IMPORTANT: this module never imports `runtime_settings` at module scope --
only inside a function body, and wrapped in try/except. That means even if
runtime_settings.py (or something it imports) calls `get_logger()` at ITS
module scope, loading this module never re-enters runtime_settings during
import, so the cycle described in logging_config.py cannot occur here.
"""

from __future__ import annotations

import logging as _logging

from .logging_config import (
    DEFAULT_LOG_CONSOLE_LEVEL,
    DEFAULT_LOG_FILE_LEVEL,
    DEFAULT_LOG_LEVEL,
    DEFAULT_LOG_MODULE_LEVELS,
)

# Keys for these settings inside runtime_settings' key/value store.
# Must match the actual "checkers.log.*" tree written by the settings
# PATCH endpoint / patch_settings_namespace -- these are leaf paths under
# checkers.log, so they don't collide with each other as long as writes
# deep-merge at every level rather than replacing the whole "log" node.
KEY_LEVEL = "checkers.log.level"
KEY_CONSOLE_LEVEL = "checkers.log.console.level"
KEY_FILE_LEVEL = "checkers.log.file.level"
KEY_MODULE_LEVELS = "checkers.log.module_levels"


def _flatten_module_levels(value, prefix: str = "") -> dict:
    """Flatten a possibly-nested module_levels dict into {logger.name: level}.

    The generic settings storage (deep_merge / flatten_settings) treats
    every "." as a nesting separator -- correct for structured config, but
    module_levels is a free-form dict whose KEYS are logger names that
    legitimately contain dots (e.g. "app.services.ingest",
    "sqlalchemy.engine"). Round-tripping through that storage can turn
    {"sqlalchemy.engine": "ERROR"} into the nested form
    {"sqlalchemy": {"engine": "ERROR"}}. This recursively flattens either
    shape back into a single logger_name -> level mapping, so a level
    value is never silently a dict that fails _normalize() and gets
    swallowed into a wrong fallback level.
    """
    flat: dict = {}
    if not isinstance(value, dict):
        return flat
    for key, val in value.items():
        full_key = f"{prefix}.{key}" if prefix else str(key)
        if isinstance(val, dict):
            flat.update(_flatten_module_levels(val, full_key))
        else:
            flat[full_key] = val
    return flat


def _cfg():
    """Lazily fetch the runtime settings accessor.

    Deferred import is deliberate -- see module docstring. Returns None
    (instead of raising) if runtime_settings isn't ready yet, so callers
    can fall back to static defaults during early bootstrap.
    """
    try:
        from .runtime_settings import get_runtime_settings

        return get_runtime_settings()
    except Exception:
        return None


def get_runtime_log_levels() -> dict:
    """Read the current, possibly UI-overridden, log level settings.

    Always returns a complete, valid dict -- callers never need to
    special-case a missing key or an unavailable cfg backend.
    """
    cfg = _cfg()

    if cfg is None:
        root = DEFAULT_LOG_LEVEL
        console = DEFAULT_LOG_CONSOLE_LEVEL
        file_level = DEFAULT_LOG_FILE_LEVEL
        module_overrides: dict = {}
    else:
        root = cfg.get(KEY_LEVEL, DEFAULT_LOG_LEVEL)
        console = cfg.get(KEY_CONSOLE_LEVEL, DEFAULT_LOG_CONSOLE_LEVEL)
        file_level = cfg.get(KEY_FILE_LEVEL, DEFAULT_LOG_FILE_LEVEL)
        module_overrides = cfg.get(KEY_MODULE_LEVELS, {}) or {}

    # Flatten first -- module_overrides may come back nested (see
    # _flatten_module_levels docstring) regardless of what shape was
    # originally written.
    module_overrides = _flatten_module_levels(module_overrides)

    # Merge UI overrides on top of the fixed defaults, so a partial
    # override (e.g. only "app.services") doesn't wipe out the rest of
    # the baseline module levels.
    modules = {**DEFAULT_LOG_MODULE_LEVELS, **module_overrides}

    return {
        "root": _normalize(root, DEFAULT_LOG_LEVEL),
        "console": _normalize(console, DEFAULT_LOG_CONSOLE_LEVEL),
        "file": _normalize(file_level, DEFAULT_LOG_FILE_LEVEL),
        "modules": {k: _normalize(v, "INFO") for k, v in modules.items()},
    }


def _normalize(level, fallback: str) -> str:
    """Validate a level name coming from the DB/UI; fall back safely if bad."""
    name = str(level).upper().strip()
    if name in _logging._nameToLevel:  # stdlib has no public API for this
        return name
    return fallback
