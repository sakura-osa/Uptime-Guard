"""Global notification rate limit as a GATE (before entity budget is spent).

rate_per_min <= 0 disables the limiter. available() is a pure check; take()
is called only when a message is actually handed to the dispatcher.
"""

from __future__ import annotations

import time
import threading


class TokenBucket:
    def __init__(self, rate_per_min: float, burst: int | None = None, clock=time.monotonic):
        self.rate = float(rate_per_min) / 60.0
        self.capacity = float(burst if burst is not None else max(1, int(rate_per_min) if rate_per_min > 0 else 1))
        self.tokens = self.capacity
        self.clock = clock
        self.last = clock()
        self._lock = threading.Lock()

    def _refill(self) -> None:
        now = self.clock()
        if self.rate > 0:
            self.tokens = min(self.capacity, self.tokens + (now - self.last) * self.rate)
        self.last = now

    def available(self) -> bool:
        with self._lock:
            if self.rate <= 0:
                return True
            self._refill()
            return self.tokens >= 1.0

    def take_if_available(self) -> bool:
        """Atomically reserve one dispatch token; disabled limits always pass."""
        with self._lock:
            if self.rate <= 0:
                return True
            self._refill()
            if self.tokens < 1.0:
                return False
            self.tokens -= 1.0
            return True

    def give_back(self) -> None:
        """Return a token reserved by take_if_available() that was never used."""
        with self._lock:
            if self.rate > 0:
                self.tokens = min(self.capacity, self.tokens + 1.0)

    def take(self) -> None:
        # Backwards-compatible unconditional consume for callers outside the gate.
        with self._lock:
            if self.rate > 0:
                self._refill()
                self.tokens = max(0.0, self.tokens - 1.0)


_bucket: TokenBucket | None = None
_configured_rate: float | None = None


def get_rate_bucket(rate_per_min: float | None = None) -> TokenBucket:
    """Return the process-wide bucket, rebuilding when the configured rate changes."""
    global _bucket, _configured_rate
    if rate_per_min is None:
        from app.core.runtime_settings import get_runtime_settings

        try:
            rate_per_min = float(get_runtime_settings().get("checkers.notifications.rate_limit_per_minute", 0) or 0)
        except (TypeError, ValueError):
            rate_per_min = 0.0
    rate_per_min = float(rate_per_min)
    if _bucket is None or _configured_rate != rate_per_min:
        _bucket = TokenBucket(rate_per_min)
        _configured_rate = rate_per_min
    return _bucket
