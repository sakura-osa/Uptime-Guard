from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import delete

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.core.runtime_settings import get_runtime_settings
from app.db.database import AsyncSession
from app.db.models import History

TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))


log = get_logger(__name__)

cfg = get_runtime_settings()


def get():
    pass


def get_by_id(entity_id: int, db: AsyncSession):
    pass


async def cleanup_history(db: AsyncSession) -> int:
    retain_hours = int(cfg.get("history_retention_hours", 72))
    log.debug(f"retain_hours = {retain_hours}")
    now = datetime.now(TZ)
    cutoff = now - timedelta(hours=retain_hours)

    result = await db.execute(delete(History).where(History.check_time < cutoff))

    await db.commit()

    return result.rowcount or 0
