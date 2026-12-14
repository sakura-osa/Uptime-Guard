import asyncio
import time
from datetime import datetime
from logging import Logger
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

from app.core.api_auth import get_api_auth_token
from app.core.env_provider import get_env_provider
from app.core.logger import get_logger
from app.core.models.check_result import CheckResult
from app.core.runtime_settings import get_runtime_settings
from app.db.database import AsyncSessionLocal
from app.db.repository import (
    get_paused_targets_query,
    get_watch_targets_by_group_ids,
    get_watch_targets_by_ids,
    get_watch_targets_query,
)
from app.checks.alert_state import (
    parse_alert_intervals,
    register_failure,
    register_recovery,
)
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status
from app.services.notify_gate import should_notify_item
from app.services.notify_rate_gate import get_rate_bucket

# Global registry
CHECKER_REGISTRY: dict[str, type["BaseChecker"]] = {}

# Sentinel for post_status()'s response_time_ms parameter. A plain
# `= None` default can't tell "caller didn't pass this" apart from "caller
# explicitly determined there's no valid response time" (e.g. every retry
# failed to connect at all) -- both would look like `is None` to the
# function body. This sentinel makes that distinction possible: omitted
# means "fall back to the old start_time-based computation"; explicitly
# passed as None means "record no response time at all", not 0 and not a
# recomputed guess.
_UNSET = object()


def register_checker(check_type: str):
    """Register a checker class."""

    def decorator(cls: type["BaseChecker"]) -> type["BaseChecker"]:
        normalized = str(check_type).strip().upper()
        if normalized in CHECKER_REGISTRY:
            print(f"⚠️  Checker for '{normalized}' already registered.")
        CHECKER_REGISTRY[normalized] = cls
        cls.CHECK_TYPE = normalized
        return cls

    return decorator


BASE_HEADERS = {
    "User-Agent": "uptime-guard/1.0",
    "Accept": "*/*",
}

API_HEADERS = {
    **BASE_HEADERS,
    "Accept": "application/json",
}

GITHUB_HEADERS = {
    **BASE_HEADERS,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
}


def is_github_url(url: str) -> bool:
    if not url:
        return False

    hostname = urlparse(url).hostname
    return (
        hostname == "github.com"
        or hostname.endswith(".github.com")
        or hostname.endswith(".githubusercontent.com")
    )


def get_github_headers():
    headers = GITHUB_HEADERS.copy()

    token = get_env_provider().get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"

    return headers


def _as_bool(value, default=True):
    """Normalize DB/yaml flag to strict bool. None → default."""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def _row_to_watch_target(row, *, force_check_enabled: bool | None = None):
    """
    Unpack one watch-target row (same column order for all three source
    queries: get_watch_targets_query / get_watch_targets_by_ids /
    get_paused_targets_query) into (id, url, target_dict).

    force_check_enabled: pass False for the "paused" query so the dict
    always reports check_enabled=False regardless of the row's raw value
    (matches previous get_paused_targets behavior); None means "derive
    from the row" (matches previous get_watch_targets* behavior).
    """
    (
        id,
        url,
        name,
        description,
        max_age_minutes,
        check_type,
        last_change_time,
        last_change_method,
        last_change_key,
        criteria_type,
        criteria,
        group_id,
        icon_url,
        tags,
        enabled,
        check_enabled,
        notify_enabled,
        dnd_exempt,
        interval,
        proxy_mode,
        proxy_id,
        group_enabled,
        group_check_enabled,
        group_notify_enabled,
        group_dnd_exempt,
    ) = row

    ce = (
        force_check_enabled
        if force_check_enabled is not None
        else _as_bool(check_enabled, default=True)
    )
    ne = _as_bool(notify_enabled, default=True)

    target = {
        "url": url,
        "name": name,
        "description": description,
        "entity_id": id,
        "id": id,
        "max_age_minutes": max_age_minutes,
        "check_type": check_type,
        "last_change_time": last_change_time,
        "last_change_method": last_change_method,
        "last_change_key": last_change_key,
        "criteria_type": criteria_type,
        "criteria": criteria,
        "group_id": group_id,
        "icon_url": icon_url,
        "tags": tags,
        "enabled": _as_bool(enabled, default=True),
        "check_enabled": ce,
        "notify_enabled": ne,
        "dnd_exempt": _as_bool(dnd_exempt, default=False),
        "interval": interval,
        "proxy_mode": (proxy_mode or "off").strip().lower(),
        "proxy_id": proxy_id,
        "group_enabled": _as_bool(group_enabled, default=True),
        "group_check_enabled": _as_bool(group_check_enabled, default=True),
        "group_notify_enabled": _as_bool(group_notify_enabled, default=True),
        "group_dnd_exempt": _as_bool(group_dnd_exempt, default=False),
    }
    return id, url, target


class BaseChecker:
    log: Logger

    cfg = get_runtime_settings()

    # Mapped by compose to other ports, this is used for container internal
    API = "http://127.0.0.1:8000/api/v1/ingest"
    TZ = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))

    MSG_TITLE = "Uptime Guard - Status Changed"
    MSG_GROUP = "Group: Uptime Status"

    # Set by @register_checker. Key for per-checker settings such as
    # checkers.recovery_notify.<CHECK_TYPE>.
    CHECK_TYPE: str | None = None

    # Whether this checker announces "Recovered" when the setting
    # checkers.recovery_notify has no entry for its type. That setting
    # ({CHECK_TYPE: bool}, edited on Settings > Checkers > Recovery notify) only
    # holds the types the admin overrode, and wins over this default.
    SEND_RECOVERY: bool = True

    # Set by post_status() when the ingest API discarded the result because the
    # entity was paused meanwhile ("entity_paused"). The Watcher reads it to
    # drop the notification that belongs to the discarded result.
    ingest_skipped: str | None = None

    def __init__(self):
        self.log = get_logger(__name__)

        # retry_count is the total number of attempts, including the first probe.
        # Clamp legacy/invalid stored values so a bad setting cannot disable probes.
        try:
            self.RETRY_COUNT = max(1, int(self.cfg.get("checkers.retry_count", 3)))
        except (TypeError, ValueError):
            self.RETRY_COUNT = 3
        try:
            self.RETRY_DELAY = max(1, int(self.cfg.get("checkers.retry_delay", 3)))
        except (TypeError, ValueError):
            self.RETRY_DELAY = 3
        self.ALERT_INTERVALS = parse_alert_intervals(
            self.cfg.get("checkers.alert_intervals"),
        )
        # Default matches settings_defaults ("7") and len(default intervals).
        try:
            self.MAX_ALERT_COUNT = max(0, int(self.cfg.get("checkers.max_alert_count", 7)))
        except (TypeError, ValueError):
            self.MAX_ALERT_COUNT = 7
        # A new incident starting this soon after the previous alert is
        # treated as the same flapping episode and held back. Defaults to the
        # second alert_intervals entry, i.e. "the gap you already accept
        # between two alerts"; checkers.alert_reopen_interval overrides.
        default_reopen = (
            self.ALERT_INTERVALS[1] if len(self.ALERT_INTERVALS) > 1 else self.ALERT_INTERVALS[0]
        )
        try:
            self.REOPEN_INTERVAL = max(
                0, int(self.cfg.get("checkers.alert_reopen_interval", default_reopen))
            )
        except (TypeError, ValueError):
            self.REOPEN_INTERVAL = default_reopen

        try:
            self.MIN_CONSECUTIVE_FAILURES = max(
                1, int(self.cfg.get("checkers.min_consecutive_failures", 1))
            )
        except (TypeError, ValueError):
            self.MIN_CONSECUTIVE_FAILURES = 1

        try:
            self.TIMEOUT = max(1, int(self.cfg.get("checkers.timeout", 50)))
        except (TypeError, ValueError):
            self.TIMEOUT = 50

    async def check(self, session, item: dict, in_dnd: bool, in_maintenance: bool):
        raise NotImplementedError("Subclasses must implement check()")

    def is_check_enabled(self, item: dict) -> bool:
        """Entity-level probe switch (group cascade already applied upstream / stored on row)."""
        return _as_bool(item.get("check_enabled"), default=True)

    def can_notify(
        self,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> bool:
        """
        Whether this target may emit an alert / recovery notification.

        Delegates to notify_gate.should_notify_item:
        - maintenance / global notifications off → no
        - notify_enabled false → no
        - in_dnd → no UNLESS dnd_exempt (entity or group)
        """

        self.log.debug(
            "can_notify: entity_id=%s in_dnd=%s in_maintenance=%s",
            item.get("entity_id"),
            in_dnd,
            in_maintenance,
        )

        ok = should_notify_item(
            item,
            in_dnd=in_dnd,
            in_maintenance=in_maintenance,
        )

        self.log.debug(
            "can_notify result: entity_id=%s ok=%s",
            item.get("entity_id"),
            ok,
        )

        if in_dnd and ok:
            self.log.debug(
                "DND active; notify allowed (dnd_exempt) entity_id=%s",
                item.get("entity_id"),
            )

        return ok

    # ==================== Incident / flood control ====================
    #
    # Every checker keeps per-entity state (fail_count / alert_count /
    # last_alert, see alert_state.py) and calls on_failure() / on_success()
    # once per probe. These two methods are the single place where
    # alert_intervals, max_alert_count and the Recovered policy are applied.

    def recovery_enabled(self) -> bool:
        """Should this checker send "Recovered" messages?"""
        override = self.cfg.get("checkers.recovery_notify")
        if isinstance(override, dict) and self.CHECK_TYPE:
            for key, value in override.items():
                if str(key).strip().upper() == self.CHECK_TYPE:
                    return _as_bool(value, default=self.SEND_RECOVERY)
        return self.SEND_RECOVERY

    def on_failure(
        self,
        state: dict,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> bool:
        """
        Count one failed probe; True -> emit a failure alert now.

        The notify gate (DND / notify_enabled / ...) is evaluated BEFORE the
        alert budget is spent, so suppressed alerts do not use it up.
        """
        send = register_failure(
            state,
            max_alert=self.MAX_ALERT_COUNT,
            intervals=self.ALERT_INTERVALS,
            reopen_interval=self.REOPEN_INTERVAL,
            min_consecutive=self.MIN_CONSECUTIVE_FAILURES,
            may_send=self.can_notify(item, in_dnd, in_maintenance),
            rate_limit_check=get_rate_bucket().take_if_available,
        )
        if not send:
            self.log.info(
                "Failure alert suppressed entity_id=%s fail_count=%s alert_count=%s",
                item.get("entity_id"),
                state.get("fail_count"),
                state.get("alert_count"),
            )
        return send

    def on_success(
        self,
        state: dict,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> bool:
        """
        Close the incident; True -> emit a "Recovered" message now.

        Always resets fail_count / alert_count (some checkers used to leave
        alert_count behind, so later incidents inherited a used-up budget).
        """
        return register_recovery(
            state,
            send_recovery=self.recovery_enabled(),
            may_send=self.can_notify(item, in_dnd, in_maintenance),
            rate_limit_check=get_rate_bucket().take_if_available,
        )

    def resolve_proxy(self, item: dict) -> str | None:
        """
        Resolve the outbound proxy URL (if any) a target's probe should use.

        item["proxy_mode"] (set on every watch-target dict by
        _row_to_watch_target, from Entity.proxy_mode):
            "off"     -> None, always (default: unchanged pre-existing behavior)
            "default" -> the checkers.proxies entry with is_default=true and
                         enabled=true; None (with a warning) if there isn't one
            "custom"  -> the checkers.proxies entry whose id == item["proxy_id"];
                         None (with a warning) if it's missing/disabled

        Proxies themselves come from settings (checkers.proxies — a list
        maintained on the Settings > Checkers page), not a DB table, so this
        only ever reads self.cfg (already hot-reloaded) — no DB access here.

        Only checkers that make their own outbound aiohttp request (HTTP,
        HTTP_STATUS, HTTP_LATENCY, HTTP_HEADER, HTTP_TIMESTAMP, CONTENT_MATCH)
        call this. TCP_PORT / DNS / TLS_CERT probe via raw sockets/DNS, which
        have no proxy concept in this codebase, so their items may carry a
        proxy_mode but nothing reads it.
        """
        mode = str(item.get("proxy_mode") or "off").strip().lower()
        if mode == "off" or not mode:
            return None

        proxies = self.cfg.get_checkers().get("proxies") or []
        if not isinstance(proxies, list):
            return None

        name = item.get("name") or item.get("url") or item.get("entity_id")

        if mode == "default":
            for p in proxies:
                if isinstance(p, dict) and p.get("is_default") and _as_bool(
                    p.get("enabled"), default=True
                ):
                    url = p.get("url")
                    if url:
                        return str(url)
            self.log.warning(
                "resolve_proxy: proxy_mode=default but no enabled default proxy "
                "is configured (entity=%s)",
                name,
            )
            return None

        if mode == "custom":
            proxy_id = item.get("proxy_id")
            if not proxy_id:
                self.log.warning(
                    "resolve_proxy: proxy_mode=custom but no proxy_id set (entity=%s)",
                    name,
                )
                return None
            for p in proxies:
                if isinstance(p, dict) and str(p.get("id")) == str(proxy_id):
                    if not _as_bool(p.get("enabled"), default=True):
                        self.log.warning(
                            "resolve_proxy: proxy_id=%s is disabled (entity=%s)",
                            proxy_id,
                            name,
                        )
                        return None
                    url = p.get("url")
                    return str(url) if url else None
            self.log.warning(
                "resolve_proxy: proxy_id=%s not found in checkers.proxies (entity=%s)",
                proxy_id,
                name,
            )
            return None

        self.log.warning(
            "resolve_proxy: unknown proxy_mode=%r (entity=%s)",
            mode,
            name,
        )
        return None

    # ==================== Shared helpers for checker subclasses ====================
    #
    # These are pure additions used to de-duplicate logic that was previously
    # copy-pasted (with minor drift) across individual checker modules:
    #   - the "for attempt in range(1, RETRY_COUNT+1): ... sleep(RETRY_DELAY)" loop
    #   - the recovery / alert notify_lite payload construction
    #
    # Existing checkers were refactored to call these where the logic is a
    # drop-in equivalent of what they used to do inline. Nothing here changes
    # retry counts, sleep timing, or notification content/timing semantics.

    async def run_with_retry(self, probe_fn):
        """
        Generic replacement for the repeated::

            for attempt in range(1, self.RETRY_COUNT + 1):
                success, payload = await ...
                if success:
                    break
                if attempt < self.RETRY_COUNT:
                    await asyncio.sleep(self.RETRY_DELAY)

        `probe_fn(attempt)` is an async callable receiving the 1-indexed
        attempt number and returning a tuple whose first element is the
        success flag (matches every existing checker's `_test_*` signature).

        Returns (last_result, attempts_used) so callers can unpack exactly
        like they did with the inline loop's final `success, resp_code`.
        """
        result = (False, None)
        attempt = 0
        for attempt in range(1, self.RETRY_COUNT + 1):
            result = await probe_fn(attempt)
            success = result[0] if isinstance(result, tuple) else result
            if success:
                break
            if attempt < self.RETRY_COUNT:
                await asyncio.sleep(self.RETRY_DELAY)
        return result, attempt

    async def short_circuit_if_needed(
        self,
        session,
        item: dict,
        in_dnd: bool,
        in_maintenance: bool,
    ) -> CheckResult | None:
        """
        Business skip rules shared by all checkers (same idea as per-checker maintenance):

        - check_enabled=false → write PAUSED history, do not probe
        - global in_maintenance → write MAINTENANCE history, do not probe

        Returns CheckResult when the probe was skipped; None to continue with real check().
        """
        start = time.time()
        name = item.get("name") or item.get("url") or item.get("entity_id")

        # --- pause (entity / effective check_enabled) ---
        if not self.is_check_enabled(item):
            self.log.info(
                "PAUSED — skip probe entity_id=%s name=%s",
                item.get("entity_id"),
                name,
            )
            msg = f"{mp.MSG_PAUSED}Check paused"
            try:
                await self.post_status(
                    session,
                    item,
                    Status.PAUSED.value,
                    msg,
                    start,
                    # No probe ever runs for a paused check — there is no
                    # response time to report. Omitting this (as the code
                    # did before) falls back to post_status() recomputing
                    # time.time() - start itself, which is ~0-2ms here
                    # since nothing happens between them — a fake "instant
                    # response" reading that then drags latency_min_ms
                    # toward 0 for every bucket this entity was ever
                    # paused during, permanently, regardless of checker
                    # type. This is exactly the same class of bug fixed in
                    # each checker's check() — it just lived in the one
                    # shared short-circuit path instead.
                    response_time_ms=None,
                )
            except Exception:
                self.log.exception("Failed to post PAUSED for %s", name)
            return CheckResult(
                triggered=False,
                status=Status.PAUSED,
                event="paused",
                message=msg,
                data={"response_time_ms": None},
            )

        # --- global maintenance ---
        if in_maintenance:
            self.log.debug("MAINTENANCE — skip probe name=%s", name)
            msg = f"{mp.MSG_MAINTENANCE}Maintenance Mode"
            try:
                await self.post_status(
                    session,
                    item,
                    Status.MAINTENANCE.value,
                    msg,
                    start,
                    # See the matching comment in the PAUSED branch above —
                    # same bug, same fix: no probe runs during maintenance,
                    # so there is no response time to report.
                    response_time_ms=None,
                )
            except Exception:
                self.log.exception("Failed to post MAINTENANCE for %s", name)
            return CheckResult(
                triggered=False,
                status=Status.MAINTENANCE,
                event="maintenance",
                message=f"{mp.MSG_MAINTENANCE}Check skipped",
                data={"response_time_ms": None},
            )

        return None

    async def run(
        self,
        session,
        item: dict,
        in_dnd: bool,
        in_maintenance: bool,
    ) -> CheckResult | None:
        """
        Entry used by Watcher: apply skip rules then delegate to check().
        Subclasses only implement check() (probe + domain logic).
        """
        early = await self.short_circuit_if_needed(session, item, in_dnd, in_maintenance)
        if early is not None:
            return early
        return await self.check(session, item, in_dnd, in_maintenance)

    async def post_status(
        self,
        session,
        item,
        status,
        message,
        start_time,
        change_method=None,
        change_key=None,
        last_change_time=None,
        response_time_ms: int | None = _UNSET,
    ):
        """
        POST this check's result to the ingest API.

        `response_time_ms`: the probe's OWN measured duration in ms —
        captured by the caller immediately after the probe (the actual
        HTTP/DNS/TCP/TLS attempt that determined the final result, not
        earlier failed retries or the sleep between them) finishes.

        Three ways a caller can use this:
          - omit it entirely -> falls back to time.time() - start_time,
            computed HERE. Only correct if nothing slow (a notification
            send, a DB lookup) happens between start_time and this call --
            kept only for callers not yet updated to pass this explicitly.
          - pass a number -> used as-is. This is the normal case: the
            successful attempt's own duration, isolated from retries,
            sleeps, and any notify_recovery/notify_alert/notify_lite call
            that happens after the probe but before post_status().
          - pass None explicitly -> records NO response time (persisted as
            SQL NULL, not 0), for the case where every retry failed to get
            any response at all. 0ms would claim "instantly reachable",
            which is the opposite of what happened; NULL is what "we never
            got an answer" actually means, and matches how a
            maintenance/paused check already carries no latency.

        See each checker's check() for where the real interval is captured
        and which of these three cases applies to its failure modes.
        """
        if response_time_ms is _UNSET:
            resolved_response_time_ms = int((time.time() - start_time) * 1000)
        else:
            resolved_response_time_ms = response_time_ms  # may legitimately be None

        scheduled_at = item.get("_scheduled_at")
        if isinstance(scheduled_at, datetime):
            scheduled_at = scheduled_at.isoformat()

        payload = {
            "entity_id": item["entity_id"],
            "status": status,
            "message": message,
            "response_time_ms": resolved_response_time_ms,
            "change_method": change_method,
            "change_key": change_key,
            "last_change_time": (
                last_change_time.isoformat()
                if isinstance(last_change_time, datetime)
                else last_change_time
            ),
            # Scheduler-owned wall-clock timestamp. Raw History keeps the
            # actual ingest/check time, while status/stat segments use this
            # timestamp so a delayed dispatch still belongs to its scheduled
            # Maintenance/DND boundary.
            "scheduled_at": scheduled_at,
        }

        try:
            token = get_api_auth_token()
            headers = {"Authorization": f"Bearer {token}"} if token else None
            async with session.post(self.API, json=payload, headers=headers) as resp:
                if resp.status >= 400:
                    body = await resp.text()
                    self.log.error(
                        "Post status rejected [%s] status=%s entity_id=%s body=%s",
                        resp.status,
                        status,
                        item.get("entity_id"),
                        body[:500],  # avoid flooding logs with huge bodies
                    )
                else:
                    await self._note_ingest_skip(resp)
        except Exception as e:
            self.log.error(f"Post status failed: {e}")

    async def _note_ingest_skip(self, resp) -> None:
        """Remember an ingest-side "entity_paused" discard (best effort)."""
        try:
            body = await resp.json(content_type=None)
        except Exception:
            return
        if isinstance(body, dict) and body.get("skipped") == "entity_paused":
            self.ingest_skipped = "entity_paused"

    async def _load_watch_targets(
        self,
        query,
        *,
        dedupe: bool,
        warn_on_empty_url: bool,
        force_check_enabled: bool | None = None,
    ) -> list[dict]:
        """
        Shared loader behind get_watch_targets_by_ids / get_watch_targets /
        get_paused_targets (previously three near-identical copies of this
        query-run + row-unpack + skip-rule loop). Behavior per call site is
        preserved exactly via the dedupe/warn_on_empty_url/force_check_enabled
        flags — see each public method below for the flags it used to encode
        inline.
        """
        async with AsyncSessionLocal() as db:
            result = await db.execute(query)
            rows = result.all()

        targets = []
        seen = set()
        for row in rows:
            id, url, target = _row_to_watch_target(row, force_check_enabled=force_check_enabled)

            # Identity is entity_id (url may repeat across check types)
            if id is None:
                continue
            if dedupe and id in seen:
                continue
            if not url:
                if warn_on_empty_url:
                    self.log.warning("Watch target id=%s has empty url, skip", id)
                continue
            if dedupe:
                seen.add(id)

            targets.append(target)

        return targets

    async def get_watch_targets_by_ids(self, entity_ids: list[int], cfg=None):
        """
        Load targets from DB (source of truth for check_enabled / notify_enabled).
        Only entities with check_enabled=True (see get_watch_targets_query).
        Targets come only from DB (entity_id). YAML url lists are not used.
        """
        targets = await self._load_watch_targets(
            get_watch_targets_by_ids(entity_ids),
            dedupe=True,
            warn_on_empty_url=True,
        )
        self.log.info("Watch targets (to probe): %s", len(targets))
        return targets

    async def get_watch_targets_by_group_ids(self, group_ids: list[int], cfg=None):
        """
        Load watchable targets that belong to any of the given groups.
        Same probe gates as get_watch_targets_by_ids.
        """
        targets = await self._load_watch_targets(
            get_watch_targets_by_group_ids(group_ids),
            dedupe=True,
            warn_on_empty_url=True,
        )
        self.log.info(
            "Watch targets (by groups %s): %s", group_ids, len(targets)
        )
        return targets

    async def get_watch_targets(self, cfg=None):
        """
        Load targets from DB (source of truth for check_enabled / notify_enabled).
        Only entities with check_enabled=True (see get_watch_targets_query).
        Targets come only from DB (entity_id). YAML url lists are not used.
        """
        targets = await self._load_watch_targets(
            get_watch_targets_query(),
            dedupe=True,
            warn_on_empty_url=True,
        )
        self.log.info("Watch targets (to probe): %s", len(targets))
        return targets

    async def get_paused_targets(self, cfg=None):
        """Entities with check_enabled=false — not probed; PAUSED history only."""
        targets = await self._load_watch_targets(
            get_paused_targets_query(),
            dedupe=False,
            warn_on_empty_url=False,
            force_check_enabled=False,
        )
        self.log.info("Paused targets (check_enabled=false): %s", len(targets))
        return targets


# Default registration
if "HTTP" not in CHECKER_REGISTRY:
    pass
