"""Response compression for the JSON endpoints the dashboard loads on every refresh.

The history call for ~150 targets is about 600 KB of repetitive JSON (about 10x smaller gzipped), and the
dashboard fetches it, the latency series and the groups tree on every refresh. Compression is limited to
those read endpoints on purpose: the backup / seed downloads set their own Content-Length and honour Range
requests, which a blanket GZipMiddleware would break.
"""

from __future__ import annotations

from starlette.middleware.gzip import GZipMiddleware
from starlette.types import ASGIApp, Receive, Scope, Send

# Read-only JSON endpoints used by the dashboard.
COMPRESSED_PATH_PREFIXES: tuple[str, ...] = (
    "/api/v1/stats/",
    "/api/v1/entities/tree",
    "/api/v1/config/",
)


class ScopedGZipMiddleware:
    """GZipMiddleware that only handles requests whose path starts with one of `prefixes`."""

    def __init__(
        self,
        app: ASGIApp,
        prefixes: tuple[str, ...] = COMPRESSED_PATH_PREFIXES,
        minimum_size: int = 1024,
        compresslevel: int = 5,
    ) -> None:
        self.app = app
        self.prefixes = prefixes
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size, compresslevel=compresslevel)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"].startswith(self.prefixes):
            await self.gzip(scope, receive, send)
        else:
            await self.app(scope, receive, send)
