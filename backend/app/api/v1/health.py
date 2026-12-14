from fastapi import APIRouter

from app.core.runtime_settings import get_runtime_settings
from app.core.scheduler import is_in_period
from app.enums.status_type import Status

cfg = get_runtime_settings()

router = APIRouter()


# Optional: global dependency injection configuration (recommended)
@router.get("/healthz")
async def health():
    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)
    interval = cfg.get("interval", 120)

    return {
        "status": "ok",
        "config_loaded": True,
        "maintenance": in_maintenance,
        "do_not_disturb": in_dnd,
        "interval": interval,
    }
