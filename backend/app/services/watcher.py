import asyncio
from datetime import datetime

import aiohttp

from app.checks.alert_state import refund_failure_alert, save_state, state_path
from app.checks.base import CHECKER_REGISTRY, BaseChecker
from app.checks.base_decision_hooks import apply_decision_hooks
from app.checks.http import HttpChecker
from app.core import ops_state
from app.core.check_control import (
    check_control_lock,
    is_entity_blocked,
    register_check_task,
    unregister_check_task,
)
from app.core.logger import get_logger
from app.core.notifications.dependencies import notification_manager
from app.core.runtime_settings import get_runtime_settings
from app.core.scheduler import get_schedule_state_for_check, is_in_period
from app.enums.status_type import Status
from app.services.notification_events import get_event_recorder
from app.services.notify_rate_gate import get_rate_bucket
from app.services.pause_guard import delivery_blocked_by_pause

# Ensure on_failure/on_success stash last_decision for the event recorder.
apply_decision_hooks()

cfg = get_runtime_settings()

log = get_logger(__name__)

# Recorded in notification_event.error when the notifier reports a failed send.
SEND_FAILED_ERROR = "notifier returned False (channel error, timeout or no matching notification config)"


class Watcher:
    def __init__(
        self,
        in_dnd: bool | None = None,
        in_maintenance: bool | None = None,
        *,
        max_concurrency: int | None = None,
    ):
        self.in_dnd = in_dnd
        self.in_maintenance = in_maintenance

        if max_concurrency is None:
            max_concurrency = int(cfg.get("checkers.max_concurrency", 20))
        self.max_concurrency = max(1, max_concurrency)
        self._semaphore = asyncio.Semaphore(self.max_concurrency)

        self._recorder = get_event_recorder()

    async def check_all(self):
        loader = BaseChecker()
        active, paused = await asyncio.gather(
            loader.get_watch_targets(cfg),
            loader.get_paused_targets(cfg),
        )
        targets = [*active, *paused]

        log.info(
            "Dispatching %s targets (%s active, %s paused)",
            len(targets),
            len(active),
            len(paused),
        )

        if not targets:
            return

        await self._check_targets(targets)

    async def check_targets(self, target_ids: list[int]):
        if not target_ids:
            return

        loader = BaseChecker()
        targets = await loader.get_watch_targets_by_ids(target_ids)

        if not targets:
            log.debug("No watch targets found for ids=%s", target_ids)
            return

        log.info("Dispatching %s targets by ids", len(targets))
        await self._check_targets(targets)

    async def check_groups(self, group_ids: list[int]):
        if not group_ids:
            return

        loader = BaseChecker()
        targets = await loader.get_watch_targets_by_group_ids(group_ids)

        if not targets:
            log.debug("No watch targets found for group_ids=%s", group_ids)
            return

        log.info("Dispatching %s targets for group_ids=%s", len(targets), group_ids)
        await self._check_targets(targets)

    async def check_target_items(self, targets: list[dict]):
        if not targets:
            return

        log.info("Dispatching %s pre-loaded targets", len(targets))
        await self._check_targets(targets)

    def _resolve_schedule_state(self, item: dict) -> tuple[bool, bool]:
        in_dnd, in_maintenance = self._schedule_state_from_config(item)
        return in_dnd, in_maintenance or ops_state.forced_maintenance_active()

    def _schedule_state_from_config(self, item: dict) -> tuple[bool, bool]:
        scheduled_at = item.get("_scheduled_at")
        if isinstance(scheduled_at, str):
            try:
                scheduled_at = datetime.fromisoformat(scheduled_at.replace("Z", "+00:00"))
            except ValueError:
                scheduled_at = None

        if isinstance(scheduled_at, datetime):
            state = get_schedule_state_for_check(item.get("id"), scheduled_at)
            return state.dnd, state.maintenance

        return (
            self.in_dnd if self.in_dnd is not None else is_in_period(Status.DND),
            self.in_maintenance
            if self.in_maintenance is not None
            else is_in_period(Status.MAINTENANCE),
        )

    async def _check_targets(self, targets):
        checker_timeout = cfg.get("checkers.timeout", 50)
        log.debug("checker_timeout = %s", checker_timeout)

        connector = aiohttp.TCPConnector(
            limit=self.max_concurrency,
            ttl_dns_cache=300,
            keepalive_timeout=30,
        )
        async with aiohttp.ClientSession(
            trust_env=False,
            timeout=aiohttp.ClientTimeout(total=15, connect=5),
            connector=connector,
        ) as session:
            # A cancelled child must not make gather return early and close the
            # shared ClientSession while other target checks are still running.
            await asyncio.gather(
                *(self._check_target_safe(session, item) for item in targets),
                return_exceptions=True,
            )

    async def _check_target_safe(self, session, item):
        entity_id = item.get("entity_id", item.get("id"))
        task = asyncio.current_task()
        registered = False
        try:
            # Admission and pause updates share one lock. This closes the gap
            # between a stale scheduler snapshot and Pause All cancellation.
            async with check_control_lock():
                if entity_id is not None and is_entity_blocked(int(entity_id)):
                    # A freshly loaded paused target still needs its PAUSED
                    # history write; only stale, probe-enabled snapshots skip.
                    if item.get("check_enabled", True):
                        log.info("Skip stale queued check for paused entity_id=%s", entity_id)
                        return None
                elif entity_id is not None and item.get("check_enabled", True):
                    register_check_task(int(entity_id), task)
                    registered = True

            async with self._semaphore:
                in_dnd, in_maintenance = self._resolve_schedule_state(item)
                return await self.check_target(
                    session,
                    item,
                    in_dnd=in_dnd,
                    in_maintenance=in_maintenance,
                )

        except asyncio.CancelledError:
            raise

        except Exception:
            log.exception(
                "Check failed [%s] %s",
                item.get("id"),
                item.get("name"),
            )
            return None
        finally:
            if registered and entity_id is not None:
                unregister_check_task(int(entity_id), task)

    async def _pause_drop_reason(self, item: dict, checker) -> str | None:
        """Why a triggered result must not notify because of a pause, else None."""
        if getattr(checker, "ingest_skipped", None) == "entity_paused":
            return "entity_paused"
        raw_id = item.get("entity_id", item.get("id"))
        if raw_id is None:
            return None
        # In-memory gate first, then the database (authoritative); see pause_guard.
        if await delivery_blocked_by_pause(int(raw_id)):
            return "entity_paused"
        return None

    @staticmethod
    def _refund_undelivered_alert(checker, item: dict) -> None:
        """Undo the alert budget / rate token a dropped alert had already used."""
        decision = getattr(checker, "last_decision", None)
        recovery = getattr(checker, "last_recovery", None)
        state = getattr(checker, "last_state", None)

        if isinstance(state, dict) and refund_failure_alert(state, decision):
            state_dir = getattr(checker, "STATE_DIR", None)
            if state_dir is not None:
                try:
                    save_state(state_path(state_dir, item), state)
                except Exception:
                    log.exception("Failed to restore alert state after pause")
        if decision is not None and decision.send:
            get_rate_bucket().give_back()
        if recovery is not None and recovery.announce:
            get_rate_bucket().give_back()

    @staticmethod
    def _resolve_notification_name(check_type: str | None, result) -> str:
        """Pick the notification config name for this result.

        Only a real CHANGE_DETECTED result uses the CHANGE_DETECTION
        notification (change template + its channels). Recovery, failure,
        bootstrap, and other non-change events from a CHANGE_DETECTION
        target must not use that config — otherwise ${latest}/${previous}
        render as None and MQTT fires for content_match events.

        Other check types keep their own name. The manager falls back to
        COMMON when the chosen name is missing.
        """
        if getattr(result.status, "name", None) == "CHANGE_DETECTED":
            return "CHANGE_DETECTION"

        # Non-change result from a CHANGE_DETECTION target: prefer the
        # content-style notification so channels/templates stay appropriate.
        if check_type == "CHANGE_DETECTION":
            return "CONTENT_MATCH"

        return check_type or "COMMON"

    def _drop_paused_alert(
        self,
        item: dict,
        checker,
        result,
        check_type,
        reason: str,
        *,
        release_token: bool = False,
    ):
        """Suppress a notification because the entity is paused; keep alert state intact."""
        log.info(
            "Skip notify [%s] reason=%s (paused while the check was in flight)",
            item.get("name"),
            reason,
        )
        if release_token:
            # A token taken by the Watcher itself (change events) was not spent.
            get_rate_bucket().give_back()
        self._refund_undelivered_alert(checker, item)
        data = (result.data or {}) if result else {}
        title = data.get("title")
        last_state = getattr(checker, "last_state", None)
        notification_name = self._resolve_notification_name(check_type, result)
        try:
            self._recorder.record_delivery(
                item=item,
                event_type=self._event_type(result),
                status="suppressed",
                incident_id=last_state.get("incident_id") if isinstance(last_state, dict) else None,
                check_type=check_type,
                notification_name=notification_name,
                resolved_name=None,
                used_common=False,
                channel_count=None,
                title=title,
                body=data.get("content") or data.get("body"),
                suppress_reason=reason,
            )
        except Exception:
            log.exception("notification_event record_delivery(paused) failed")
        result.triggered = False
        return result

    @staticmethod
    def _event_type(result) -> str:
        title = ((result.data or {}) if result else {}).get("title")
        if title and "Recovered" in str(title):
            return "recovery"
        return "change" if getattr(result.status, "name", "") == "CHANGE_DETECTED" else "failure"

    @staticmethod
    def _resolve_checker(item):
        raw_type = item.get("check_type")
        check_type = str(raw_type).strip().upper() if raw_type is not None else None

        checker_class = CHECKER_REGISTRY.get(check_type)
        if checker_class is None:
            checker_class = CHECKER_REGISTRY.get(None)
        if checker_class is None:
            log.warning("Checker not found, using default HttpChecker")
            checker_class = HttpChecker

        return checker_class, check_type

    async def check_target(
        self,
        session,
        item,
        *,
        in_dnd: bool | None = None,
        in_maintenance: bool | None = None,
    ):
        if in_dnd is None or in_maintenance is None:
            resolved_dnd, resolved_maintenance = self._resolve_schedule_state(item)
            if in_dnd is None:
                in_dnd = resolved_dnd
            if in_maintenance is None:
                in_maintenance = resolved_maintenance

        checker_class, check_type = self._resolve_checker(item)

        target_id = item.get("id")
        target_name = item.get("name")
        target_interval = item.get("interval")

        log.info("🚀 [ %ss ] %s", target_interval, target_name)
        log.debug(
            "[%s] CheckerClass=%s for %s | DND=%s Maintenance=%s scheduled_at=%s",
            target_id,
            checker_class.__name__,
            target_name,
            in_dnd,
            in_maintenance,
            item.get("_scheduled_at"),
        )

        checker = checker_class()
        try:
            result = await checker.run(
                session,
                item,
                bool(in_dnd),
                bool(in_maintenance),
            )
        except asyncio.CancelledError:
            # A pause cancelled this probe after an alert may already have been
            # counted. Nothing will be delivered, so give the budget back.
            self._refund_undelivered_alert(checker, item)
            raise

        # Pause choke point #1 (authoritative): a pause that landed while the
        # probe was running, or that made ingest discard this result, drops the
        # alert before anything is recorded as decided or sent.
        if result is not None and result.triggered:
            drop_reason = await self._pause_drop_reason(item, checker)
            if drop_reason:
                return self._drop_paused_alert(item, checker, result, check_type, drop_reason)

        incident_id = None
        last_state = getattr(checker, "last_state", None)
        if isinstance(last_state, dict):
            incident_id = last_state.get("incident_id")

        decision = getattr(checker, "last_decision", None)
        recovery = getattr(checker, "last_recovery", None)
        if decision is not None or recovery is not None:
            try:
                self._recorder.observe(
                    item,
                    result,
                    decision=decision,
                    recovery=recovery,
                    incident_id=incident_id,
                    check_type=check_type,
                )
            except Exception:
                log.exception("notification_event observe failed")

        if not result or not result.triggered:
            return result

        if not checker.can_notify(
            item,
            bool(in_dnd),
            bool(in_maintenance),
        ):
            log.info(
                "Skip notify [%s] notify_enabled=%s in_dnd=%s in_maint=%s",
                target_name,
                item.get("notify_enabled"),
                in_dnd,
                in_maintenance,
            )
            return result

        notification_name = self._resolve_notification_name(check_type, result)
        raw_entity_id = item.get("entity_id", item.get("id"))
        entity_id_for_gate = int(raw_entity_id) if raw_entity_id is not None else None
        log.info(
            "Sending notification [%s] notification=%s",
            target_name,
            notification_name,
        )

        data = (result.data or {}) if result else {}
        title = data.get("title")
        body = data.get("content") or data.get("body")
        event_type = self._event_type(result)

        # Failure alerts reserve a token inside BaseChecker.on_failure, before
        # alert_count is incremented. Recovery/change events are gated here.
        token_reserved = (
            (event_type == "failure" and decision is not None and decision.send)
            or (event_type == "recovery" and recovery is not None and recovery.announce)
        )
        if not token_reserved and not get_rate_bucket().take_if_available():
            log.info("Notification rate limited [%s] event_type=%s", target_name, event_type)
            try:
                self._recorder.record_delivery(
                    item=item,
                    event_type=event_type,
                    status="suppressed",
                    incident_id=incident_id,
                    check_type=check_type,
                    notification_name=notification_name,
                    resolved_name=None,
                    used_common=False,
                    channel_count=None,
                    title=title,
                    body=body,
                    suppress_reason="rate_limited",
                )
            except Exception:
                log.exception("notification_event record_delivery(rate_limited) failed")
            return result

        # Pause choke point #2: nothing below awaits between this in-memory
        # check and the notify() call, so a pause that starts later can only
        # cancel the send itself, never let a fresh one begin.
        if entity_id_for_gate is not None and is_entity_blocked(entity_id_for_gate):
            return self._drop_paused_alert(
                item, checker, result, check_type, "entity_paused", release_token=not token_reserved
            )

        try:
            delivered = await notification_manager.notify(
                entity=item,
                result=result,
                notification_name=notification_name,
                tag="",
            )
            # NotificationManager swallows channel errors and timeouts and reports
            # them as False; only an explicit False is a failed delivery.
            send_ok = delivered is not False
            if not send_ok:
                log.warning(
                    "Notification not delivered [%s] notification=%s",
                    target_name,
                    notification_name,
                )
            try:
                self._recorder.record_delivery(
                    item=item,
                    event_type=event_type,
                    status="sent" if send_ok else "failed",
                    incident_id=incident_id,
                    check_type=check_type,
                    notification_name=notification_name,
                    resolved_name=None,
                    used_common=False,
                    channel_count=None,
                    title=title,
                    body=body,
                    error=None if send_ok else SEND_FAILED_ERROR,
                )
            except Exception:
                log.exception("notification_event record_delivery failed")
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.exception(
                "Notification failed [%s] notification=%s",
                target_name,
                notification_name,
            )
            try:
                self._recorder.record_delivery(
                    item=item,
                    event_type=event_type,
                    status="failed",
                    incident_id=incident_id,
                    check_type=check_type,
                    notification_name=notification_name,
                    resolved_name=None,
                    used_common=False,
                    channel_count=None,
                    title=title,
                    body=body,
                    error=str(e),
                )
            except Exception:
                log.exception("notification_event record_delivery(failed) failed")

        return result
