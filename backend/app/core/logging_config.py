"""
Static, env-sourced logging configuration.

Design notes
------------
- Only settings that require a process restart to take effect (handler
  wiring, log file path, rotation size/backup count, compression) live
  here. These are intentionally NOT hot-reloadable and NOT UI-editable:
  changing them means recreating file handles / rotating handlers, which
  is unsafe to do implicitly from a background config-reload event.
- This module must NOT import `runtime_settings` (the DB-backed / UI
  config layer). runtime_settings (and things it depends on, e.g. DB
  session setup) use `get_logger()` for their own logging, so importing
  runtime_settings here at module scope would create a circular import:
      logging_config -> runtime_settings -> ... -> logger -> logging_config
  Keeping this module dependency-free (env only) breaks that cycle.
"""

from pathlib import Path

from .env_provider import get_env_provider

env = get_env_provider()

# ---- Fixed at process start, restart required to change -----------------
LOG_DIR = Path(env.get("LOG_DIR", "./logs"))
LOG_FILE = env.get("LOG_FILE", "uptime.log")

LOG_MAX_BYTES = int(env.get("LOG_MAX_BYTES", 20 * 1024 * 1024))
LOG_BACKUP_COUNT = int(env.get("LOG_BACKUP_COUNT", 10))

LOG_ENABLE_CONSOLE = env.get("LOG_ENABLE_CONSOLE", "true").lower() == "true"
LOG_ENABLE_FILE = env.get("LOG_ENABLE_FILE", "true").lower() == "true"
LOG_COMPRESS = env.get("LOG_COMPRESS", "false").lower() == "true"

# ---- Defaults for the UI/DB-configurable values (see runtime_log_config) -
# Used as fallback when runtime_settings is unavailable (e.g. during early
# bootstrap, before the DB/config cache is ready) or when the user hasn't
# overridden a value from the UI yet.
# Root default can be set via env LOG_LEVEL (restart required); UI/DB may still override at runtime.
LOG_LEVEL = str(env.get("LOG_LEVEL", "INFO") or "INFO").strip().upper() or "INFO"
DEFAULT_LOG_LEVEL = LOG_LEVEL
DEFAULT_LOG_CONSOLE_LEVEL = "INFO"
DEFAULT_LOG_FILE_LEVEL = "DEBUG"

DEFAULT_LOG_MODULE_LEVELS = {
    # application
    "app": "INFO",
    "app.api": "INFO",
    "app.checks": "INFO",
    "app.core": "INFO",
    "app.core.scheduler": "INFO",
    "app.db": "INFO",
    "app.services": "INFO",
    "app.utils": "INFO",
    "app.tasks": "INFO",
    "app.services.ingest": "ERROR",
    # framework
    "uvicorn": "WARNING",
    "uvicorn.error": "INFO",
    "uvicorn.access": "WARNING",
    # database
    "sqlalchemy.engine": "ERROR",
}
