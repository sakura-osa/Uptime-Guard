"""Interactive API documentation (/docs, /redoc, /openapi.json) is a development aid.

Those routes sit outside /api/, so the bearer-token middleware does not cover them and they would publish the
whole API schema to anyone who can reach the port. They are served only when PRODUCTION_MODE is "Development"
(`make build-dev`); every other value, and an unset PRODUCTION_MODE, turns them off.
"""

from __future__ import annotations


def api_docs_enabled(production_mode: object) -> bool:
    return str(production_mode or "").strip().lower() == "development"


def api_docs_kwargs(production_mode: object) -> dict[str, str | None]:
    """FastAPI constructor arguments for the documentation routes."""
    if api_docs_enabled(production_mode):
        return {"docs_url": "/docs", "redoc_url": "/redoc", "openapi_url": "/openapi.json"}
    return {"docs_url": None, "redoc_url": None, "openapi_url": None}
