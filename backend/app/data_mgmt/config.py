"""Data-management settings, read through EnvProvider (never os.environ directly)."""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from app.core.env_provider import EnvProvider, get_env_provider
from app.core.logger import get_logger

log = get_logger(__name__)

MIN_TOKEN_LENGTH = 32  # API tokens shorter than this are treated as not configured
DEFAULT_BACKUP_DIR = "/backups"
DEFAULT_STALE_DAYS = 7


@dataclass(frozen=True)
class DataMgmtConfig:
    admin_token: str
    backup_dir: Path
    trusted_proxy: bool
    environment: str
    stale_days: int
    allow_restore: bool = False
    require_admin_for_destructive: bool = False

    @property
    def enabled(self) -> bool:
        return bool(self.admin_token)

    @property
    def restore_confirm_phrase(self) -> str:
        """Phrase the operator must type to start a restore (UI + API)."""
        env = (self.environment or "").strip()
        return f"RESTORE {env}" if env else "RESTORE"


def load_config(env: EnvProvider | None = None) -> DataMgmtConfig:
    env = env or get_env_provider()
    token = str(env.get("API_AUTH_TOKEN") or env.get("DATA_MGMT_ADMIN_TOKEN") or "").strip()
    if token and len(token) < MIN_TOKEN_LENGTH:
        log.error(
            "API_AUTH_TOKEN is shorter than %d characters: API authentication stays DISABLED",
            MIN_TOKEN_LENGTH,
        )
        token = ""
    return DataMgmtConfig(
        admin_token=token,
        backup_dir=Path(str(env.get("DATA_MGMT_BACKUP_DIR") or DEFAULT_BACKUP_DIR)),
        trusted_proxy=env.get_bool("DATA_MGMT_TRUSTED_PROXY", False),
        environment=str(env.get("PRODUCTION_MODE") or "").strip(),
        stale_days=max(1, env.get_int("DATA_MGMT_STALE_DAYS", DEFAULT_STALE_DAYS)),
        allow_restore=env.get_bool("DATA_MGMT_ALLOW_RESTORE", False),
        require_admin_for_destructive=env.get_bool("API_REQUIRE_ADMIN_FOR_DESTRUCTIVE", False),
    )


DEFAULT_SCHEDULE_MIN_INTERVAL_MINUTES = 60
MAX_SCHEDULE_MIN_INTERVAL_MINUTES = 10080


@lru_cache(maxsize=1)
def schedule_min_interval_minutes() -> int:
    """DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES (default 60, range 1-10080): the shortest allowed gap between two
    triggers of a scheduled backup or cleanup. Every backup reads the whole schema, so this is a load guard: choose
    it carefully (see the note next to the variable in the environment templates).

    Out of range raises ValueError; the API and the worker call this at start-up so a wrong value fails fast.
    Tests call ``schedule_min_interval_minutes.cache_clear()`` after changing the environment.
    """
    return get_env_provider().get_int_range(
        "DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES",
        DEFAULT_SCHEDULE_MIN_INTERVAL_MINUTES,
        minimum=1,
        maximum=MAX_SCHEDULE_MIN_INTERVAL_MINUTES,
    )


def get_config() -> DataMgmtConfig:
    """FastAPI dependency (override in tests with app.dependency_overrides)."""
    return load_config()
