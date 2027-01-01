"""
Code defaults for L1/L2 settings (no seed required to boot).

Nested shape matches SettingsProvider snapshot / dotted keys.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from app.enums.check_type import CheckType


def normalize_recovery_notify(value: Any) -> dict[str, bool]:
    """
    Validate a checkers.recovery_notify payload coming from the admin UI / API.

    - None / empty  -> {} (nothing overridden; defaults apply)
    - keys          -> must be known CheckType values (case-insensitive,
                       normalized to upper case, so "http_latency" can't create
                       a second entry next to "HTTP_LATENCY")
    - values        -> real booleans only
    Raises ValueError with a message the UI can show as-is.
    """
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("checkers.recovery_notify must be a JSON object {CHECK_TYPE: true|false}")

    known = {ct.value for ct in CheckType}
    out: dict[str, bool] = {}
    for raw_key, raw_val in value.items():
        key = str(raw_key).strip().upper()
        if key not in known:
            raise ValueError(
                f"checkers.recovery_notify: unknown check type {raw_key!r}. "
                f"Valid: {', '.join(sorted(known))}"
            )
        if not isinstance(raw_val, bool):
            raise ValueError(
                f"checkers.recovery_notify.{key} must be true or false, got {raw_val!r}"
            )
        out[key] = raw_val
    return out


def _default_time_windows() -> dict[str, Any]:
    """Default Maintenance / DND rules (stored as `rules`, the only stored copy).

    Built without importing app.core.schedule_rules: the logger reads default_settings() while that module is still
    importing, so a dependency here would be circular. The ids are the content-derived ones schedule_rules produces
    (`w-` + sha1 of the window text); tests assert both stay identical.
    """
    import hashlib

    out: dict[str, Any] = {}
    for kind, window in (("dnd", "23:00-06:00"), ("maintenance", "23:50-05:20")):
        rid = "w-" + hashlib.sha1(window.encode("utf-8")).hexdigest()[:8]
        out[kind] = {
            "enabled": "true",
            "rules": [{"id": rid, "type": "time_window", "schedule": window}],
        }
    return out


def default_settings() -> dict[str, Any]:
    return {
        "checkers": {
            "alert_intervals": [0, 5, 10, 15, 30, 60, 120],
            "alert_reopen_interval": "5",
            "min_consecutive_failures": "1",
            "content_checker": {
                "http_ignore_ssl": "true",
            },
            "db": {
                "engine": {
                    "pool_size": "15",
                },
            },
            "log": {
                "console": {
                    "level": "INFO",
                },
                "file": {
                    "level": "DEBUG",
                },
                "level": "INFO",
                "module_levels": {
                    "app": "INFO",
                    "app.db": "INFO",
                    "app.api": "INFO",
                    "uvicorn": "WARNING",
                    "app.core": "INFO",
                    "app.tasks": "INFO",
                    "app.utils": "INFO",
                    "app.checks": "INFO",
                    "app.services": "INFO",
                    "uvicorn.error": "INFO",
                    "uvicorn.access": "WARNING",
                    "sqlalchemy.engine": "WARNING",
                    "app.core.scheduler": "INFO",
                    "app.services.ingest": "ERROR",
                    "app.services.watcher": "INFO",
                    "app.core.settings_provider": "INFO",
                },
            },
            "max_alert_count": "7",
            "max_concurrency": "20",
            "notifications": {"enabled": "true", "rate_limit_per_minute": "0"},
            # Per check type override of "send a Recovered message"
            # (BaseChecker.recovery_enabled): {CHECK_TYPE: bool}. Only types the
            # admin configured are stored; a type that is not listed keeps the
            # checker's own default (send). Removing a row in the UI therefore
            # means "back to default" (see merge_namespace).
            "recovery_notify": {},
            # Named outbound proxies a target can opt into (see Entity.proxy_mode /
            # Entity.proxy_id and BaseChecker.resolve_proxy). Maintained from the
            # Settings → Checkers page as one JSON list, the same pattern already
            # used for checkers.log.module_levels. Each item:
            #   {"id": "<stable string id>", "name": "<display name>",
            #    "url": "<proxy URL, e.g. http://host:port or socks5://host:port>",
            #    "enabled": true, "is_default": false}
            # At most one entry may have is_default=true; this is validated when
            # the settings list is saved.
            "proxies": [],
            # Docker Engine hosts for DOCKER check type (container inspect).
            # connection_type: "socket" (endpoint = unix path) or "tcp"/"http"
            # (endpoint = http://host:2375 or https://...).
            "docker_hosts": [
                {
                    "id": "local",
                    "name": "Local socket",
                    "connection_type": "socket",
                    "endpoint": "/var/run/docker.sock",
                    "enabled": True,
                },
            ],
            "retry_count": "3",
            "retry_delay": "3",
            "timeout": "10",
            "tls": {
                "default_critical_days": "7",
                "default_warn_days": "14",
                "enabled": "true",
            },
        },
        "scheduler": {
            "interval": "120",
            "max_blocks": "144",
            # Write per-minute latency/status buckets only for targets whose
            # check interval is strictly less than this value (seconds).
            # Targets at or above the threshold use hourly buckets instead.
            # Higher values give denser short-window latency charts for
            # medium-frequency monitors (e.g. 5–30 min change-detection) at
            # the cost of more storage. 0 disables minutely statistics.
            # Default 3600 aligns with the query layer's hour boundary.
            "minutely_interval_threshold_seconds": "3600",
            "timespan_hours": "6",
        },
        "time_windows": _default_time_windows(),
        "ui": {
            "dark_theme": "dim",
            "default_max_blocks": "36",
            "default_theme": "system",
            "default_view_mode": "relaxed",
            "drag_click_guard_ms": "300",
            "enable_aggregate_mode": "true",
            "enable_compact_mode": "true",
            "enable_multi_mode": "true",
            "enable_relaxed_mode": "true",
            "group_default_expanded": "false",
            "show_group_icon": "false",
            "show_target_icon": "false",
            "light_theme": "fantasy",
            "filter_mode": "last",
            "report_targetbar_tab": "last",
            "compact_show_statusbar": "false",
            "status_bar_merge_same_status": "false",
            "blocks_compress_enabled": "false",
            "status_bar_density": {
                "min_blocks": "12",
                "max_blocks": "72",
                "footprint_px": "18",
            },
            "latency": {
                "default_expanded": "false",
                "show_label": "false",
                "show_sparkline": "true",
            },
            # Browser-facing policy is stored server-side; the backend task
            # honors interval/clock. toast_enabled only gates the admin toast.
            "update_check": {
                "mode": "cron",
                "cron": "0 2 * * *",
                "interval_value": 6,
                "interval_unit": "hours",
                "clock_time": "10:30",
                "clock_period": "day",
                "toast_enabled": True,
            },
            "update_check_state": {
                "last_attempt_at": 0,
                "last_error": "",
                "latest": {
                    "tag": "",
                    "name": "",
                    "html_url": "",
                    "fetched_at": 0,
                },
            },
        },
    }


JSONB_LEAF_PATHS = {
    "checkers.log.module_levels",
}


def flatten_settings(
    tree: dict[str, Any],
    prefix: str = "",
) -> dict[str, Any]:
    """Flatten nested settings while preserving configured JSONB leaf objects."""

    out: dict[str, Any] = {}

    for k, v in tree.items():
        key = f"{prefix}.{k}" if prefix else str(k)

        # Preserve this dict as a single JSONB value.
        if key in JSONB_LEAF_PATHS:
            out[key] = deepcopy(v)
            continue

        if isinstance(v, dict):
            out.update(flatten_settings(v, key))
        else:
            out[key] = v

    return out


def flatten_settings_old(tree: dict[str, Any], prefix: str = "") -> dict[str, Any]:
    """Flatten nested dict to dotted keys for system_settings rows."""
    out: dict[str, Any] = {}
    for k, v in tree.items():
        key = f"{prefix}.{k}" if prefix else str(k)
        if isinstance(v, dict) and not _is_leaf_object(v):
            out.update(flatten_settings(v, key))
        else:
            out[key] = v
    return out


def _is_leaf_object(d: dict[str, Any]) -> bool:
    """Treat pure value dicts that are config segments as nested, not leaves.
    Always descend into dicts for flatten; leaves are non-dicts.
    """
    return False


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    result = deepcopy(base)
    for k, v in (override or {}).items():
        if k in result and isinstance(result[k], dict) and isinstance(v, dict):
            result[k] = deep_merge(result[k], v)
        else:
            result[k] = deepcopy(v)
    return result


def merge_namespace(namespace: str, current: dict[str, Any], data: dict[str, Any]) -> dict[str, Any]:
    """
    deep_merge(current, data) for one settings namespace, with exceptions for
    values that are edited in the admin UI as a whole list:

    - checkers.recovery_notify   ({CHECK_TYPE: bool})
    - checkers.log.module_levels ({logger name: level})

    These are REPLACED, not merged. Merging would make removing a row a no-op
    (the old key survives the merge); replacing makes the saved list exactly
    what the admin sees. For recovery_notify the rows that are gone are deleted
    by the stale-key step of patch_settings_namespace; module_levels is a single
    JSONB value, so the new dict simply overwrites the old one.
    """
    merged = deep_merge(current or {}, data or {})
    if namespace == "checkers" and isinstance(data, dict):
        if "recovery_notify" in data:
            merged["recovery_notify"] = deepcopy(data["recovery_notify"])
        log = data.get("log")
        if isinstance(log, dict) and isinstance(log.get("module_levels"), dict):
            merged.setdefault("log", {})["module_levels"] = deepcopy(log["module_levels"])
    return merged


def apply_db_settings(defaults: dict[str, Any], flat: dict[str, Any]) -> dict[str, Any]:
    """
    Code defaults overlaid with the rows read from system_settings.

    Same as deep_merge(defaults, unflatten_settings(flat)) except for JSONB leaf
    paths (checkers.log.module_levels): when the database holds a value for one,
    it REPLACES the default dict instead of merging into it. Otherwise a module
    removed in the admin UI would come back from the defaults on the next reload.
    """
    merged = deep_merge(defaults, unflatten_settings(flat))
    for path in JSONB_LEAF_PATHS:
        value = (flat or {}).get(path)
        if not isinstance(value, dict):
            continue
        node = merged
        *parents, leaf = path.split(".")
        for part in parents:
            node = node.setdefault(part, {})
        node[leaf] = deepcopy(value)
    return merged


def _flatten_logger_names(value: Any, prefix: str = "") -> dict[str, Any]:
    """{"sqlalchemy": {"engine": "X"}} -> {"sqlalchemy.engine": "X"} (see runtime_log_config)."""
    flat: dict[str, Any] = {}
    for key, val in (value or {}).items():
        full = f"{prefix}.{key}" if prefix else str(key)
        if isinstance(val, dict):
            flat.update(_flatten_logger_names(val, full))
        else:
            flat[full] = val
    return flat


def normalize_module_levels(value: Any) -> dict[str, str] | None:
    """
    Canonical form of a checkers.log.module_levels payload: flat
    {logger.name: LEVEL}, names stripped, levels upper-cased.

    Deliberately lenient about *values*: the form posts the whole Checkers card on
    every save, so rejecting something already stored (odd level, nested legacy
    shape) would block saving unrelated settings. Unknown levels are handled at
    runtime (runtime_log_config falls back to INFO).

    None -> None ("not provided": the caller keeps the current value).
    Raises ValueError for anything that is not an object.
    """
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError("checkers.log.module_levels must be a JSON object {logger name: level}")

    out: dict[str, str] = {}
    for name, level in _flatten_logger_names(value).items():
        name = str(name).strip()
        if name:
            out[name] = str(level).strip().upper()
    return out


def normalize_proxies(value: Any) -> list[dict[str, Any]] | None:
    """Normalize the checkers.proxies list without changing existing IDs.

    IDs are internal references used by Entity.proxy_id. Existing non-empty IDs are
    therefore preserved verbatim; only entries from legacy/manual clients that omit
    an ID receive a new one. Display names are optional and may be derived from URL
    by the frontend.
    """
    if value is None:
        return None
    if not isinstance(value, list):
        raise ValueError("checkers.proxies must be a JSON array")

    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    default_count = 0
    for index, raw in enumerate(value):
        if not isinstance(raw, dict):
            raise ValueError(f"checkers.proxies[{index}] must be an object")

        proxy = dict(raw)
        raw_id = proxy.get("id")
        proxy_id = str(raw_id).strip() if raw_id is not None else ""
        if not proxy_id:
            proxy_id = f"px_{uuid4().hex}"
        if proxy_id in seen_ids:
            raise ValueError(
                f"checkers.proxies[{index}].id duplicates {proxy_id!r}; "
                "proxy IDs must be unique because entities reference them"
            )
        seen_ids.add(proxy_id)
        proxy["id"] = proxy_id

        name = proxy.get("name")
        proxy["name"] = str(name).strip() if name is not None else ""

        url = str(proxy.get("url") or "").strip()
        if not url:
            raise ValueError(f"checkers.proxies[{index}].url is required")
        try:
            parsed = urlsplit(url)
            # Accessing .port also detects malformed port numbers.
            _ = parsed.port
            valid_url = bool(parsed.scheme and parsed.hostname)
        except ValueError:
            valid_url = False
        if not valid_url:
            raise ValueError(
                f"checkers.proxies[{index}].url must include a valid scheme and host"
            )
        proxy["url"] = url

        enabled = proxy.get("enabled", True)
        if not isinstance(enabled, bool):
            raise ValueError(f"checkers.proxies[{index}].enabled must be true or false")
        proxy["enabled"] = enabled

        is_default = proxy.get("is_default", False)
        if not isinstance(is_default, bool):
            raise ValueError(f"checkers.proxies[{index}].is_default must be true or false")
        proxy["is_default"] = is_default
        if is_default:
            default_count += 1

        out.append(proxy)

    if default_count > 1:
        raise ValueError("checkers.proxies can have only one default proxy")
    return out


def normalize_docker_hosts(value: Any) -> list[dict[str, Any]] | None:
    """Normalize checkers.docker_hosts; preserve existing IDs."""
    if value is None:
        return None
    if not isinstance(value, list):
        raise ValueError("checkers.docker_hosts must be a JSON array")

    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for index, raw in enumerate(value):
        if not isinstance(raw, dict):
            raise ValueError(f"checkers.docker_hosts[{index}] must be an object")
        host = dict(raw)
        raw_id = host.get("id")
        host_id = str(raw_id).strip() if raw_id is not None else ""
        if not host_id:
            host_id = f"dh_{uuid4().hex}"
        if host_id in seen_ids:
            raise ValueError(
                f"checkers.docker_hosts[{index}].id duplicates {host_id!r}"
            )
        seen_ids.add(host_id)
        host["id"] = host_id
        name = host.get("name")
        host["name"] = str(name).strip() if name is not None else ""
        ctype = str(host.get("connection_type") or "socket").strip().lower()
        if ctype not in ("socket", "tcp", "http", "https"):
            raise ValueError(
                f"checkers.docker_hosts[{index}].connection_type must be "
                "socket, tcp, http, or https"
            )
        host["connection_type"] = "socket" if ctype == "socket" else ctype
        endpoint = str(host.get("endpoint") or "").strip()
        if not endpoint:
            raise ValueError(f"checkers.docker_hosts[{index}].endpoint is required")
        host["endpoint"] = endpoint
        en = host.get("enabled")
        if en is None:
            host["enabled"] = True
        elif not isinstance(en, bool):
            raise ValueError(f"checkers.docker_hosts[{index}].enabled must be true or false")
        else:
            host["enabled"] = en
        out.append(host)
    return out


def prepare_checkers_patch(data: dict[str, Any]) -> dict[str, Any]:
    """Validate / normalise the list-valued parts of a PATCH for the checkers namespace."""
    out = dict(data)

    if "proxies" in out:
        proxies = normalize_proxies(out["proxies"])
        if proxies is None:
            del out["proxies"]  # null means not provided; keep the stored list
        else:
            out["proxies"] = proxies
    if "docker_hosts" in out:
        docker_hosts = normalize_docker_hosts(out["docker_hosts"])
        if docker_hosts is None:
            del out["docker_hosts"]
        else:
            out["docker_hosts"] = docker_hosts

    if "recovery_notify" in out:
        out["recovery_notify"] = normalize_recovery_notify(out["recovery_notify"])

    # Validate notification/flood-control settings at the write boundary. Keep
    # the existing dotted keys and string storage convention for compatibility.
    if "alert_intervals" in out:
        raw = out["alert_intervals"]
        items = raw.split(",") if isinstance(raw, str) else raw
        if not isinstance(items, (list, tuple)) or not items:
            raise ValueError("checkers.alert_intervals must be a non-empty comma-separated list of minutes")
        try:
            intervals = [int(str(value).strip()) for value in items]
        except (TypeError, ValueError) as exc:
            raise ValueError("checkers.alert_intervals must contain whole numbers") from exc
        if any(value < 0 for value in intervals):
            raise ValueError("checkers.alert_intervals values must be zero or greater")
        if intervals != sorted(intervals):
            raise ValueError("checkers.alert_intervals must be in ascending order")
        out["alert_intervals"] = intervals

    for key, minimum in (
        ("retry_count", 1),
        ("retry_delay", 1),
        ("max_alert_count", 0),
        ("alert_reopen_interval", 0),
        ("min_consecutive_failures", 1),
    ):
        if key in out:
            try:
                value = int(str(out[key]).strip())
            except (TypeError, ValueError) as exc:
                raise ValueError(f"checkers.{key} must be a whole number") from exc
            if value < minimum:
                raise ValueError(f"checkers.{key} must be at least {minimum}")
            out[key] = str(value) if isinstance(out[key], str) else value

    notifications = out.get("notifications")
    if notifications is not None:
        if not isinstance(notifications, dict):
            raise ValueError("checkers.notifications must be an object")
        notifications = dict(notifications)
        if "enabled" in notifications:
            enabled = notifications["enabled"]
            if isinstance(enabled, str):
                normalized = enabled.strip().lower()
                if normalized not in {"1", "true", "yes", "on", "0", "false", "no", "off"}:
                    raise ValueError("checkers.notifications.enabled must be true or false")
                enabled = normalized in {"1", "true", "yes", "on"}
            if not isinstance(enabled, bool):
                raise ValueError("checkers.notifications.enabled must be true or false")
            notifications["enabled"] = "true" if enabled else "false"
        if "rate_limit_per_minute" in notifications:
            try:
                rate = int(str(notifications["rate_limit_per_minute"]).strip())
            except (TypeError, ValueError) as exc:
                raise ValueError("checkers.notifications.rate_limit_per_minute must be a whole number") from exc
            if rate < 0:
                raise ValueError("checkers.notifications.rate_limit_per_minute must be zero or greater")
            notifications["rate_limit_per_minute"] = str(rate)
        out["notifications"] = notifications

    log = out.get("log")
    if isinstance(log, dict) and "module_levels" in log:
        log = dict(log)
        levels = normalize_module_levels(log["module_levels"])
        if levels is None:
            del log["module_levels"]  # not provided: keep what is stored
        else:
            log["module_levels"] = levels
        out["log"] = log

    return out



def prepare_time_windows_patch(
    data: dict[str, Any],
    current: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate / normalise a PATCH for the time_windows namespace.

    - ``rules`` is the only stored copy; ``schedules`` is never written (it is derived at read time).
    - Old clients that only send ``schedules`` keep existing cron rules (their windows are converted to rules).
    - Rejects enabled=true with zero rules when this PATCH touches enabled/rules.
    Raises ScheduleRuleError (subclass of ValueError) on invalid input.
    """
    from app.core.schedule_rules import (
        TYPE_CRON_WINDOW,
        ScheduleRuleError,
        normalize_schedule_block,
    )

    out = dict(data or {})
    current = current or {}

    for kind in ("maintenance", "dnd"):
        if kind not in out:
            continue
        patch_kind = out[kind]
        if not isinstance(patch_kind, dict):
            continue

        cur_kind = current.get(kind) if isinstance(current.get(kind), dict) else {}
        # Build the candidate block that would result after merge for this kind.
        candidate = dict(cur_kind)
        candidate.update(patch_kind)

        touches_rules = "rules" in patch_kind
        touches_schedules = "schedules" in patch_kind and not touches_rules
        touches_enabled = "enabled" in patch_kind

        if touches_rules:
            # Full replace of rules from the patch.
            block = normalize_schedule_block(
                {
                    "enabled": candidate.get("enabled", False),
                    "rules": patch_kind.get("rules") if isinstance(patch_kind.get("rules"), list) else [],
                },
                strict=True,
            )
        elif touches_schedules:
            # Old client: convert schedules → window rules, preserve existing cron.
            existing = normalize_schedule_block(cur_kind, strict=False)
            existing_cron = [r for r in existing.rules if r.type == TYPE_CRON_WINDOW]
            new_windows = normalize_schedule_block(
                {
                    "enabled": candidate.get("enabled", False),
                    "schedules": patch_kind.get("schedules") or [],
                },
                strict=True,
            )
            combined_rules = [r.to_dict() for r in new_windows.rules] + [
                r.to_dict() for r in existing_cron
            ]
            block = normalize_schedule_block(
                {
                    "enabled": candidate.get("enabled", False),
                    "rules": combined_rules,
                },
                strict=True,
            )
            # info-level log is the caller's responsibility
        else:
            # Only enabled (or other non-rule fields): re-normalize current rules.
            block = normalize_schedule_block(candidate, strict=False)

        # Backend reject: enabled=true and zero rules when this PATCH touches
        # enabled or rules for this kind (N1).
        if (touches_rules or touches_enabled) and block.enabled and not block.rules:
            raise ScheduleRuleError(
                "rules_required_when_enabled",
                message=f"{kind}: at least one rule is required when enabled",
            )

        # Write back the normalized rules (the only stored copy); a `schedules` sent by an old client is dropped.
        kind_out = dict(patch_kind)
        kind_out["rules"] = [r.to_dict() for r in block.rules]
        kind_out.pop("schedules", None)
        if "enabled" in patch_kind or touches_rules or touches_schedules:
            # Ensure enabled is a real bool in the stored tree when we touch rules.
            kind_out["enabled"] = block.enabled if ("enabled" in patch_kind) else candidate.get("enabled", False)
            if isinstance(kind_out["enabled"], str):
                kind_out["enabled"] = kind_out["enabled"].strip().lower() in {
                    "1", "true", "yes", "on",
                }
        out[kind] = kind_out

    return out


def unflatten_settings(flat: dict[str, Any]) -> dict[str, Any]:
    tree: dict[str, Any] = {}
    for dotted, value in flat.items():
        parts = str(dotted).split(".")
        cur = tree
        for p in parts[:-1]:
            cur = cur.setdefault(p, {})
            if not isinstance(cur, dict):
                break
        else:
            cur[parts[-1]] = value
    return tree
