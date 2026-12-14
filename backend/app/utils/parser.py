import re
from datetime import datetime
from zoneinfo import ZoneInfo

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger

TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))

log = get_logger(__name__)


def parse_timestamp(ts_raw):
    if not ts_raw:
        return None
    if isinstance(ts_raw, str):
        lower = ts_raw.lower()
        if any(x in lower for x in ["not set", "never", "unknown", "2d", "3d"]):
            return None
    try:
        #
        # unix timestamp
        #
        if isinstance(ts_raw, (int, float)) or (isinstance(ts_raw, str) and ts_raw.isdigit()):
            val = int(float(ts_raw))
            return val if val < 1e11 else val // 1000
        if isinstance(ts_raw, str):
            ts_raw = ts_raw.strip()
            #
            # ISO8601
            #
            try:
                dt = datetime.fromisoformat(ts_raw)
                #
                # No timezone
                # Default to Asia/Shanghai
                #
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=TZ)
                return int(dt.timestamp())
            except ValueError:
                pass
            #
            # YYYY-MM-DD HH:MM:SS
            #
            if re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", ts_raw):
                dt = datetime.strptime(ts_raw, "%Y-%m-%d %H:%M:%S")
                dt = dt.replace(tzinfo=TZ)
                return int(dt.timestamp())
            #
            # YYYY-MM-DD
            #
            if re.match(r"^\d{4}-\d{2}-\d{2}$", ts_raw):
                dt = datetime.strptime(ts_raw, "%Y-%m-%d")
                dt = dt.replace(hour=23, minute=59, tzinfo=TZ)
                return int(dt.timestamp())
            #
            # legacy formats
            #
            for fmt in ["%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"]:
                try:
                    dt = datetime.strptime(ts_raw, fmt)
                    dt = dt.replace(tzinfo=TZ)
                    return int(dt.timestamp())
                except ValueError:
                    continue
    except Exception as e:
        log.warning(f"parse_timestamp error: {ts_raw} -> {e}")
    log.warning(f"Unable to parse timestamp format: {ts_raw}")
    return None
