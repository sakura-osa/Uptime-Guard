import asyncio
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import delete

from app.core import ops_state
from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.db.models import History

log = get_logger(__name__)
env = get_env_provider()

TZ = ZoneInfo(env.get("TZ", "Asia/Shanghai"))

TARGET_HISTORY_RETAIN_HOURS = env.get_int_range(
    "TARGET_HISTORY_RETAIN_HOURS",
    168,
    minimum=168,
    maximum=720,
)


async def history_cleanup_task(
    session_factory,
    interval_seconds: int = 3600,
) -> None:
    while True:
        if ops_state.write_lock_active():
            log.warning("Write lock active - history cleanup skipped")
            await asyncio.sleep(min(interval_seconds, 60))
            continue
        try:
            async with session_factory() as db:
                # retain_hours = int(
                #     get_runtime_settings().get(
                #         "history_retention_hours",
                #         72,
                #     )
                # )
                log.debug(f"TARGET_HISTORY_RETAIN_HOURS = {TARGET_HISTORY_RETAIN_HOURS}")
                now = datetime.now(TZ)
                cutoff = now - timedelta(hours=TARGET_HISTORY_RETAIN_HOURS)

                result = await db.execute(delete(History).where(History.check_time < cutoff))

                await db.commit()

                deleted = result.rowcount or 0

                log.info(
                    "History cleanup completed: deleted=%d retain_hours=%d cutoff=%s",
                    deleted,
                    TARGET_HISTORY_RETAIN_HOURS,
                    cutoff,
                )

        except asyncio.CancelledError:
            log.info("History cleanup task cancelled")
            raise

        except Exception:
            log.exception("History cleanup failed")

        await asyncio.sleep(interval_seconds)
