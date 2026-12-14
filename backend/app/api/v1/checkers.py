from fastapi import APIRouter

from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.core.scheduler import is_in_period
from app.enums.status_type import Status
from app.services.watcher import Watcher

cfg = get_runtime_settings()


router = APIRouter()

log = get_logger(__name__)


# Optional: global dependency injection configuration (recommended)
@router.get("/all")
async def check_all():
    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)

    log.debug("About to kick manual checkall")
    await Watcher(in_dnd, in_maintenance).check_all()


@router.get("/{group_ids}/group")
async def check_groups(group_ids: str):
    """Manually recheck every watchable target that belongs to the given group(s)."""
    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)

    ids = [int(x) for x in group_ids.split(",") if str(x).strip()]
    log.debug("About to kick manual check of groups ids=%s", ids)
    await Watcher(in_dnd, in_maintenance).check_groups(ids)


@router.get("/{target_ids}")
async def check_targets(target_ids: str):
    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)

    log.debug("About to kick manual check of selected targets")
    await Watcher(in_dnd, in_maintenance).check_targets([int(x) for x in target_ids.split(",")])
