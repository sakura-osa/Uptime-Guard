import email.utils
import hashlib
import json
from datetime import datetime
from zoneinfo import ZoneInfo

from app.core.env_provider import get_env_provider
from app.enums.change_type import ChangeType
from app.utils.datetime import extract_timestamp
from app.utils.parser import parse_timestamp

TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))
# TZ = ZoneInfo("Asia/Shanghai")


def calc_json_hash(data):
    """
    JSON hash fallback
    """

    text = json.dumps(data, sort_keys=True, ensure_ascii=False)

    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def get_change_info(response, data):
    """
    Priority:

    ETag
    Last-Modified
    JSON timestamp
    JSON hash
    """

    #
    # 1. ETag
    #
    etag = response.headers.get("ETag")
    if etag:
        return {"method": ChangeType.ETAG, "key": etag, "last_change_time": None}
    #
    # 2. Last-Modified
    #
    last_modified = response.headers.get("Last-Modified")
    if last_modified:
        try:
            dt = email.utils.parsedate_to_datetime(last_modified)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=ZoneInfo("UTC"))
            dt = dt.astimezone(TZ)
            return {
                "method": ChangeType.LAST_MODIFIED,
                "key": last_modified,
                "last_change_time": dt,
            }
        except Exception:
            pass
    #
    # 3. JSON timestamp
    #
    ts_raw = extract_timestamp(data)
    if ts_raw:
        ts = parse_timestamp(ts_raw)
        if ts:
            dt = datetime.fromtimestamp(ts, tz=TZ)
            return {"method": ChangeType.TIMESTAMP, "key": str(ts_raw), "last_change_time": dt}
    #
    # 4. Hash fallback
    #
    return {"method": ChangeType.HASH, "key": calc_json_hash(data), "last_change_time": None}
