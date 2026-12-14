"""
EnvProvider — sole gateway to process environment variables (L0-S).

Business code must not call os.getenv / os.environ directly.
"""

from __future__ import annotations

import os
import re
import threading
from collections.abc import Mapping, MutableMapping
from typing import Any

_ENV_PLACEHOLDER = re.compile(r"\{\{\s*env:([A-Za-z_][A-Za-z0-9_]*)\s*\}\}")


class EnvProvider:
    """Thin, testable wrapper over a mapping of environment variables."""

    def __init__(self, environ: Mapping[str, str] | None = None) -> None:
        self._env: MutableMapping[str, str] = (
            dict(environ) if environ is not None else dict(os.environ)
        )
        self._lock = threading.RLock()

    def get(self, name: str, default: Any = None) -> Any:
        with self._lock:
            if name in self._env:
                return self._env[name]

            target = str(name).upper()
            for key, value in self._env.items():
                if str(key).upper() == target:
                    return value
            return default

    def require(self, name: str) -> str:
        value = self.get(name)
        if value is None or str(value) == "":
            raise RuntimeError(f"Required environment variable missing: {name}")
        return str(value)

    def get_bool(self, name: str, default: bool = False) -> bool:
        raw = self.get(name)
        if raw is None:
            return default
        return str(raw).strip().lower() in {"1", "true", "yes", "on"}

    def get_int(self, name: str, default: int) -> int:
        raw = self.get(name)
        if raw is None or str(raw).strip() == "":
            return default
        try:
            return int(raw)
        except (TypeError, ValueError):
            return default

    def get_float(self, name: str, default: float) -> float:
        raw = self.get(name)
        if raw is None or str(raw).strip() == "":
            return default
        try:
            return float(raw)
        except (TypeError, ValueError):
            return default

    def get_int_min(
        self,
        name: str,
        default: int,
        *,
        minimum: int = 1,
    ) -> int:
        raw = self.get_int(name, default)

        if raw < minimum:
            raise ValueError(f"Environment variable {name}={raw} must be >= {minimum}")
        return raw

    def get_int_range(
        self,
        name: str,
        default: int,
        *,
        minimum: int | None = None,
        maximum: int | None = None,
    ) -> int:
        value = self.get_int(name, default)

        if minimum is not None and value < minimum:
            raise ValueError(f"Environment variable {name}={value} must be >= {minimum}")

        if maximum is not None and value > maximum:
            raise ValueError(f"Environment variable {name}={value} must be <= {maximum}")

        return value

    def render(self, template: str, *, missing: str = "empty") -> str:
        """
        Replace ``{{env:NAME}}`` placeholders.

        missing:
          - ``empty``: replace with ""
          - ``keep``: leave placeholder unchanged
          - ``error``: raise RuntimeError (logs should use placeholder name only)
        """
        if not template:
            return template

        def repl(match: re.Match[str]) -> str:
            key = match.group(1)
            val = self.get(key)
            if val is not None and str(val) != "":
                return str(val)
            if missing == "keep":
                return match.group(0)
            if missing == "error":
                raise RuntimeError(f"Environment placeholder not set: {{{{env:{key}}}}}")
            return ""

        return _ENV_PLACEHOLDER.sub(repl, template)

    def has_placeholder(self, template: str) -> bool:
        return bool(template and _ENV_PLACEHOLDER.search(template))


# Process-wide default instance (tests may replace)
_default: EnvProvider | None = None
_default_lock = threading.Lock()


def get_env_provider() -> EnvProvider:
    global _default
    with _default_lock:
        if _default is None:
            _default = EnvProvider()
        return _default


def set_env_provider(provider: EnvProvider) -> None:
    """Override for tests or explicit bootstrap."""
    global _default
    with _default_lock:
        _default = provider
