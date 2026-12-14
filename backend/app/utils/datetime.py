# datetime.py

from datetime import datetime
from zoneinfo import ZoneInfo

from app.core.env_provider import get_env_provider

TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))

# TZ = ZoneInfo("Asia/Shanghai")


def normalize_time(dt):
    """Unified timezone handling."""
    if not dt:
        return None
    # Handle strings
    if isinstance(dt, str):
        dt = dt.replace("Z", "+00:00")
        dt = datetime.fromisoformat(dt)
    # Handle naive datetimes (no timezone)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZ)
    else:
        dt = dt.astimezone(TZ)
    return dt


def extract_timestamp(x):
    if not x:
        return None
    exact_keys = {"last_updated", "last_update", "updated_at", "timestamp", "lastupdate"}
    fuzzy_keys = {"updated", "timestamp", "modified", "change_time", "update_time"}

    #
    # Round 1:
    # Exact match
    #
    if isinstance(x, dict):
        for k, v in x.items():
            k_lower = k.lower()
            if k_lower in exact_keys and isinstance(v, (str, int, float)):
                return v
        #
        # Round 2:
        # Recursive search
        #
        for v in x.values():
            result = extract_timestamp(v)
            if result is not None:
                return result
        #
        # Round 3:
        # Fuzzy field match
        #
        for k, v in x.items():
            k_lower = k.lower()
            if any(kw in k_lower for kw in fuzzy_keys):
                if isinstance(v, (str, int, float)):
                    return v
    elif isinstance(x, list):
        for item in x:
            result = extract_timestamp(item)
            if result is not None:
                return result
    return None
