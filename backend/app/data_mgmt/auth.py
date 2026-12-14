"""Admin-token gate for the data-management API.

There is no user system in this application, so the module is protected by one shared secret
(API_AUTH_TOKEN), sent as `Authorization: Bearer <token>`:
  * not configured (or too short)  -> every route answers 404, exactly like a route that does not exist;
  * wrong or missing token          -> 401 after a fixed delay, with a per-address failure limit (429);
  * the token is compared in constant time and is never logged, audited or echoed.
"""

from __future__ import annotations

import asyncio
import hmac
import ipaddress
import threading
import time
from collections import deque
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request

from app.core.logger import get_logger

from . import audit, tickets
from .config import DataMgmtConfig, get_config

log = get_logger(__name__)

FAIL_DELAY_SECONDS = 0.3
MAX_FAILURES = 10
FAILURE_WINDOW_SECONDS = 60.0


def api_error(
    status: int, code: str, message: str, headers: dict[str, str] | None = None
) -> HTTPException:
    return HTTPException(
        status_code=status, detail={"code": code, "message": message}, headers=headers
    )


class FailureLimiter:
    """Sliding-window counter of failed attempts per client address (in memory, per process)."""

    def __init__(
        self, max_failures: int = MAX_FAILURES, window: float = FAILURE_WINDOW_SECONDS
    ) -> None:
        self.max_failures = max_failures
        self.window = window
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def _prune(self, key: str, now: float) -> deque[float]:
        hits = self._hits.setdefault(key, deque())
        while hits and now - hits[0] > self.window:
            hits.popleft()
        if not hits:
            self._hits.pop(key, None)
        return hits

    def retry_after(self, key: str) -> int:
        """Seconds until `key` may try again; 0 when it is not blocked."""
        now = time.monotonic()
        with self._lock:
            hits = self._prune(key, now)
            if len(hits) < self.max_failures:
                return 0
            return max(1, int(self.window - (now - hits[0])) + 1)

    def record_failure(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > 4096:  # bound memory under address spraying
                self._hits.clear()
            self._hits.setdefault(key, deque()).append(now)

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


limiter = FailureLimiter()


@dataclass(frozen=True)
class AdminContext:
    src_ip: str


def client_ip(request: Request, cfg: DataMgmtConfig) -> str:
    if cfg.trusted_proxy:
        forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        try:
            return str(ipaddress.ip_address(forwarded))
        except ValueError:
            pass
    return request.client.host if request.client else "unknown"


def _bearer(request: Request) -> str:
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    return value.strip() if scheme.lower() == "bearer" else ""


async def require_admin(
    request: Request, cfg: DataMgmtConfig = Depends(get_config)
) -> AdminContext:
    if not cfg.enabled:
        raise HTTPException(
            status_code=404, detail="Not Found"
        )  # indistinguishable from "no such route"
    ip = client_ip(request, cfg)
    wait = limiter.retry_after(ip)
    if wait:
        raise api_error(
            429,
            "too_many_attempts",
            "Too many failed attempts; try again later.",
            {"Retry-After": str(wait)},
        )
    supplied = _bearer(request)
    if not supplied or not hmac.compare_digest(supplied.encode(), cfg.admin_token.encode()):
        limiter.record_failure(ip)
        audit.record(cfg.backup_dir, action="auth.failed", result="denied", src_ip=ip)
        await asyncio.sleep(FAIL_DELAY_SECONDS)
        raise api_error(
            401, "unauthorized", "Missing or invalid admin token.", {"WWW-Authenticate": "Bearer"}
        )
    return AdminContext(src_ip=ip)


async def authorize_download(
    request: Request,
    cfg: DataMgmtConfig,
    *,
    kind: str,
    resource_id: str,
    ticket: str | None,
) -> AdminContext:
    """Gate for the download routes: a Bearer admin token, or a short-lived ticket minted for exactly this resource.

    Same rules as `require_admin` (module off -> 404 like a missing route; constant-time comparison; failure
    delay, per-address limit and an `auth.failed` audit event), so these routes are not a way around them.
    """
    if not cfg.enabled:
        raise HTTPException(status_code=404, detail="Not Found")
    ip = client_ip(request, cfg)
    wait = limiter.retry_after(ip)
    if wait:
        raise api_error(
            429,
            "too_many_attempts",
            "Too many failed attempts; try again later.",
            {"Retry-After": str(wait)},
        )
    if ticket and tickets.verify(cfg.admin_token, ticket, kind, resource_id):
        return AdminContext(src_ip=ip)
    supplied = _bearer(request)
    if supplied and hmac.compare_digest(supplied.encode(), cfg.admin_token.encode()):
        return AdminContext(src_ip=ip)
    limiter.record_failure(ip)
    audit.record(cfg.backup_dir, action="auth.failed", result="denied", src_ip=ip)
    await asyncio.sleep(FAIL_DELAY_SECONDS)
    raise api_error(
        401, "unauthorized", "Missing or invalid admin token.", {"WWW-Authenticate": "Bearer"}
    )


async def require_admin_if_configured(
    request: Request, cfg: DataMgmtConfig = Depends(get_config)
) -> None:
    """Dependency for the pre-existing destructive routes (API_REQUIRE_ADMIN_FOR_DESTRUCTIVE=1, design 5.4).

    Off by default: the route behaves exactly as before. On: the same admin token as data management is required.
    Switched on without a token there is nothing to check against, so it fails closed instead of opening up.
    """
    if not cfg.require_admin_for_destructive:
        return None
    if not cfg.enabled:
        raise api_error(
            503,
            "admin_token_not_configured",
            "API_REQUIRE_ADMIN_FOR_DESTRUCTIVE is set but API_AUTH_TOKEN is not configured.",
        )
    await require_admin(request, cfg)
    return None
