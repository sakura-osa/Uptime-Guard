"""
Logging setup for Uptime-Guard.

Split of responsibilities:
  - logging_config.py      -> static, env-sourced, restart-required settings
  - runtime_log_config.py  -> UI/DB-backed, hot-reloadable levels
  - this module            -> wires both into stdlib logging, and exposes
                               reload_log_levels() so the UI-editable part
                               can be applied without a process restart.

Kept as logging.py (not renamed) because app/main.py imports
`setup_logging` directly from this module path -- renaming it would be
another call site to change, which breaks the "don't touch call sites"
constraint. The stdlib `logging` package name shadowing inside app.core is
harmless under Python 3's absolute-import default, just something to be
aware of when grepping.
"""

import gzip
import logging
import logging.config
import os
import threading

from .logging_config import (
    LOG_BACKUP_COUNT,
    LOG_COMPRESS,
    LOG_DIR,
    LOG_ENABLE_CONSOLE,
    LOG_ENABLE_FILE,
    LOG_FILE,
    LOG_MAX_BYTES,
)
from .runtime_log_config import get_runtime_log_levels

_lock = threading.RLock()
_initialized = False


# ==================== Gzip Rotation Helpers ====================
def gzip_namer(filename: str) -> str:
    """Append .gz to rotated log files."""
    return filename if filename.endswith(".gz") else f"{filename}.gz"


def gzip_rotator(source: str, dest: str) -> None:
    """Compress the rotated log file with gzip, then drop the plain copy."""
    with open(source, "rb") as f_in, gzip.open(f"{dest}.gz", "wb") as f_out:
        f_out.writelines(f_in)
    os.remove(source)


# ==================== Config Builder ====================
def build_logging_config() -> dict:
    """Build the dictConfig payload.

    Handler wiring (which handlers exist, file path, rotation size/count)
    comes from the static env config -- changing those needs a restart.
    Levels come from runtime_log_config and ARE safe to change later via
    reload_log_levels().
    """
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    levels = get_runtime_log_levels()

    handlers = {}

    if LOG_ENABLE_CONSOLE:
        handlers["console"] = {
            "class": "logging.StreamHandler",
            "level": levels["console"],
            "formatter": "console",
            "stream": "ext://sys.stdout",
        }

    if LOG_ENABLE_FILE:
        handlers["file"] = {
            "class": "logging.handlers.RotatingFileHandler",
            "level": levels["file"],
            "formatter": "file",
            "filename": str(LOG_DIR / LOG_FILE),
            "maxBytes": LOG_MAX_BYTES,
            "backupCount": LOG_BACKUP_COUNT,
            "encoding": "utf-8",
            "delay": True,  # open file only when first log is emitted
        }

    return {
        "version": 1,
        "disable_existing_loggers": False,
        "formatters": {
            "console": {
                "format": "[%(asctime)s.%(msecs)03d] [%(levelname)-5s] [%(name)s] - %(message)s",
                "datefmt": "%Y-%m-%d %H:%M:%S",
            },
            "file": {
                "format": (
                    "[%(asctime)s.%(msecs)03d] [%(levelname)-5s] "
                    "[%(process)d %(name)s.%(funcName)s:%(lineno)d] - "
                    "%(message)s"
                ),
                "datefmt": "%Y-%m-%d %H:%M:%S",
            },
        },
        "handlers": handlers,
        "root": {
            "level": levels["root"],
            "handlers": list(handlers.keys()),
        },
        "loggers": {
            name: {"level": level, "propagate": True, "handlers": []}
            for name, level in levels["modules"].items()
        },
    }


# ==================== Uvicorn Logger Cleanup ====================
def _cleanup_uvicorn_loggers() -> None:
    """Strip uvicorn's own handlers so its records flow through our config.

    Renaming .name is cosmetic only (it affects %(name)s in emitted log
    records) -- it does NOT move the logger in logging's internal
    hierarchy, so the "uvicorn.error" level/module config above still
    applies correctly regardless of this rename.
    """
    for old_name, new_name in [
        ("uvicorn.error", "uvicorn.log"),
        ("uvicorn.access", "uvicorn.access"),
    ]:
        logger = logging.getLogger(old_name)
        if logger.handlers:
            target = logging.getLogger(new_name)
            for h in logger.handlers:
                target.addHandler(h)
            logger.handlers.clear()
        logger.name = new_name


# ==================== Handler-level hot reload ====================
def _apply_handler_levels(console_level: str, file_level: str) -> None:
    """Update existing handler levels in place -- no handler re-creation,
    so file handles / rotation state are never disturbed."""
    root = logging.getLogger()
    for handler in root.handlers:
        if isinstance(handler, logging.handlers.RotatingFileHandler):
            handler.setLevel(file_level)
        elif isinstance(handler, logging.StreamHandler):
            handler.setLevel(console_level)


# ==================== Setup / Reload ====================
def setup_logging() -> None:
    """Initialize logging once. Safe to call repeatedly (no-op after first)."""
    global _initialized

    with _lock:
        if _initialized:
            return

        logging.config.dictConfig(build_logging_config())
        _cleanup_uvicorn_loggers()

        if LOG_COMPRESS and LOG_ENABLE_FILE:
            _enable_gzip_rotation()

        _initialized = True


def reload_log_levels() -> None:
    """Re-apply UI-editable levels (root / console / file / per-module)
    without rebuilding handlers or touching any env-sourced setting.

    Call this:
      - right after the user saves new log levels from the UI, or
      - as a callback wired into runtime_settings' ConfigCache change
        event, so a UI edit takes effect automatically without any
        explicit call site needing to know about logging at all.

    Example (inside the settings-save endpoint, or a ConfigCache
    on-change hook)::

        from app.core.logging_setup import reload_log_levels
        reload_log_levels()
    """
    with _lock:
        if not _initialized:
            setup_logging()
            return

        levels = get_runtime_log_levels()

        logging.getLogger().setLevel(levels["root"])
        _apply_handler_levels(levels["console"], levels["file"])

        for name, level in levels["modules"].items():
            logging.getLogger(name).setLevel(level)


def _enable_gzip_rotation() -> None:
    """Attach gzip rotator/namer to the file handler."""
    root = logging.getLogger()
    for handler in root.handlers:
        if isinstance(handler, logging.handlers.RotatingFileHandler):
            handler.namer = gzip_namer
            handler.rotator = gzip_rotator


# ==================== Logger Factory ====================
def get_logger(name: str = "app") -> logging.Logger:
    """Recommended way to get a logger. Call site unchanged from before."""
    setup_logging()
    return logging.getLogger(name)
