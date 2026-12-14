"""Bearer-token protection for the application API."""

from __future__ import annotations

import hmac
from collections.abc import Awaitable, Callable

from fastapi import Request
from starlette.responses import JSONResponse, Response

from app.core.env_provider import get_env_provider
from app.data_mgmt import tickets

MIN_API_AUTH_TOKEN_LENGTH = 32
PUBLIC_API_PATHS = frozenset({"/api/v1/config/public"})


def parse_cors_allowed_origins(value: object) -> list[str]:
    origins = [origin.strip() for origin in str(value or "").split(",") if origin.strip()]
    if "*" in origins:
        raise ValueError("CORS_ALLOWED_ORIGINS must contain explicit origins, not '*'.")
    return origins or ["http://localhost:8088"]


def get_api_auth_token() -> str:
    env = get_env_provider()
    value = str(env.get("API_AUTH_TOKEN") or env.get("DATA_MGMT_ADMIN_TOKEN") or "").strip()
    return value if len(value) >= MIN_API_AUTH_TOKEN_LENGTH else ""


def _supplied_bearer(request: Request) -> str:
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    return value.strip() if scheme.lower() == "bearer" else ""


def _valid_system_log_download_ticket(request: Request, token: str) -> bool:
    if request.method != "GET":
        return False

    ticket = request.query_params.get("ticket")
    if not ticket:
        return False

    if request.url.path == "/api/v1/system/logs/archive":
        if any(key != "ticket" for key in request.query_params.keys()):
            return False
        resource_id = "archive"
    elif request.url.path == "/api/v1/system/logs":
        if request.query_params.get("download") != "true":
            return False
        resource_id = "filtered"
    else:
        return False

    return tickets.verify(
        token,
        ticket,
        tickets.KIND_SYSTEM_LOG_DOWNLOAD,
        resource_id,
    )


def _valid_data_mgmt_download_ticket(request: Request, token: str) -> bool:
    """Allow a ticket only on the exact native-download routes it was minted for.

    The Data Management router validates the same ticket again before opening the file.
    This check only lets the request pass the application-wide bearer middleware.
    """
    if request.method != "GET":
        return False

    query_items = list(request.query_params.multi_items())
    if len(query_items) != 1 or query_items[0][0] != "ticket":
        return False
    ticket = query_items[0][1]
    if not ticket:
        return False

    parts = request.url.path.split("/")
    if (
        len(parts) == 7
        and parts[:4] == ["", "api", "v1", "data-mgmt"]
        and parts[4] == "backups"
        and parts[6] == "download"
    ):
        kind, resource_id = tickets.KIND_BACKUP_DUMP, parts[5]
    elif (
        len(parts) == 7
        and parts[:4] == ["", "api", "v1", "data-mgmt"]
        and parts[4] == "seeds"
        and parts[6] == "download"
    ):
        kind, resource_id = tickets.KIND_SEED, parts[5]
    elif (
        len(parts) == 8
        and parts[:4] == ["", "api", "v1", "data-mgmt"]
        and parts[4] == "backups"
        and parts[6:] == ["seed", "download"]
    ):
        # A backup's companion seed ticket is bound to the backup/seed ID.
        kind, resource_id = tickets.KIND_SEED, parts[5]
    else:
        return False

    return tickets.verify(token, ticket, kind, resource_id)


async def protect_api(
    request: Request,
    call_next: Callable[[Request], Awaitable[Response]],
) -> Response:
    path = request.url.path
    if (
        request.method == "OPTIONS"
        or path == "/healthz"
        or path in PUBLIC_API_PATHS
        or not path.startswith("/api/")
    ):
        return await call_next(request)

    expected = get_api_auth_token()
    if not expected:
        return JSONResponse(
            status_code=503,
            content={
                "detail": {
                    "code": "api_auth_not_configured",
                    "message": "API_AUTH_TOKEN must be configured with at least 32 characters.",
                }
            },
        )

    if _valid_system_log_download_ticket(request, expected) or _valid_data_mgmt_download_ticket(
        request, expected
    ):
        return await call_next(request)

    supplied = _supplied_bearer(request)
    if not supplied or not hmac.compare_digest(supplied.encode(), expected.encode()):
        return JSONResponse(
            status_code=401,
            headers={"WWW-Authenticate": "Bearer"},
            content={
                "detail": {
                    "code": "unauthorized",
                    "message": "Missing or invalid API access token.",
                }
            },
        )

    return await call_next(request)
