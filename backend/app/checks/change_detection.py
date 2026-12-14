import asyncio
import time
from datetime import datetime
from pathlib import Path

import aiohttp

from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
from app.checks.base import register_checker
from app.checks.content_checker import ContentChecker
from app.checks.criteria_util import normalize_content_criteria
from app.core.models.check_result import CheckResult
from app.enums.change_type import ChangeType
from app.enums.check_type import CheckType
from app.enums.status_type import MessagePrefix as mp
from app.enums.status_type import Status


def _valid_change_key(value) -> bool:
    """A change key must be a non-empty string after strip; None/empty is never a change."""
    return isinstance(value, str) and bool(value.strip())


@register_checker(CheckType.CHANGE_DETECTION.value)
class ChangeDetection(ContentChecker):
    """
    Change detection checker
    Supports:
    - Keyword containment checks (supports multiple values)
    - Regular expression matching
    - XPath content extraction checks
    Useful for monitoring scenarios such as whether a data center page is online
    """

    def __init__(self):
        super().__init__()

    STATE_DIR = alert_state_root() / "change_detection"

    async def check(
        self,
        session: aiohttp.ClientSession,
        item: dict,
        in_dnd: bool = False,
        in_maintenance: bool = False,
    ) -> CheckResult | None:
        try:
            last_change_time = None

            url = item.get("url")
            name = item.get("name") or item.get("proxy_name") or url or "unknown"
            last_change_key = item.get("last_change_key") or ""

            if not url:
                return CheckResult(triggered=False, status=Status.ABNORMAL)

            display_name = f"{name} : {url}"

            criteria_type, criteria, crit_err = normalize_content_criteria(item)
            if crit_err or not criteria_type or not criteria:
                self.log.error(
                    "Invalid criteria settings for %s: %s (type=%s rules=%s)",
                    name,
                    crit_err,
                    criteria_type,
                    criteria,
                )
                return CheckResult(triggered=False, status=Status.ABNORMAL)
            self.log.debug(
                "criteria normalized type=%s rules=%s",
                criteria_type,
                criteria,
            )

            state_file = state_path(self.STATE_DIR, item)
            state = load_state(state_file)
            self.log.debug(f"State loaded: {state}")

            start = time.time()

            success = False
            content = None
            check_result_msg = ""
            change_key = ""
            elapsed_ms = None

            for attempt in range(1, self.RETRY_COUNT + 1):
                t0 = time.time()
                try:
                    self.log.debug(
                        f"Attempt {attempt} for {display_name} with criteria_type={criteria_type}"
                    )
                    content, check_result_msg, candidate_key = await self._fetch_and_check(
                        session, url, item, criteria_type, criteria
                    )

                    if candidate_key is not None and not isinstance(candidate_key, str):
                        candidate_key = str(candidate_key)
                    if isinstance(candidate_key, str):
                        candidate_key = candidate_key.strip()
                    if not candidate_key:
                        candidate_key = None

                    if content is not None and candidate_key is not None:
                        change_key = candidate_key
                        success = True
                        elapsed_ms = int((time.time() - t0) * 1000)
                        break

                    change_key = None
                    if content is not None and candidate_key is None:
                        check_result_msg = (
                            f"{check_result_msg}; no valid change key extracted"
                            if check_result_msg
                            else "No valid change key extracted"
                        )
                except Exception as e:
                    check_result_msg = str(e) or e.__class__.__name__
                    self.log.warning(f"Attempt {attempt} failed for {display_name}: {e}")

                if attempt < self.RETRY_COUNT:
                    await asyncio.sleep(self.RETRY_DELAY)

            previous_change_key = (last_change_key or "").strip() if last_change_key else ""
            has_previous_change_key = _valid_change_key(previous_change_key)

            extracted = change_key if success else None
            if extracted is None:
                key_change_result = "[No valid key — previous key retained]"
                change_key = None
                key_changed = False
            else:
                if has_previous_change_key:
                    key_changed = previous_change_key != extracted
                    key_change_result = (
                        "[Not Changed]"
                        if not key_changed
                        else f"[{previous_change_key} -> {extracted}]"
                    )
                else:
                    key_changed = False
                    key_change_result = f"[Bootstrap: {extracted}]"
            self.log.debug(f"changeDetection Key: [ {name} ] {key_change_result}")

            triggered = False
            title = None
            content = None

            if success:
                status = Status.NORMAL
                msg = f"{mp.MSG_NORMAL}No changes detected ({check_result_msg}, {elapsed_ms / 1000:.2f}s) {key_change_result}"

                if self.on_success(state, item, in_dnd, in_maintenance):
                    triggered = True
                    title = "Content Check Recovered"
                    content = (
                        f"[{display_name}] has recovered successfully.\n"
                        f"Recovered after {state['recovered_after']} consecutive failures."
                    )

            else:
                status = Status.ABNORMAL
                msg = f"{mp.MSG_ABNORMAL}Check failed: {check_result_msg or 'Unable to fetch content or criteria not satisfied'}"

                if self.on_failure(state, item, in_dnd, in_maintenance):
                    triggered = True
                    title = "Content Check Failed"
                    content = (
                        f"[{display_name}] content check failed.\n"
                        f"Failure count: {state['fail_count']}\n"
                        f"Alert count: {state['alert_count']}\n"
                        f"Reason: {check_result_msg}"
                    )
                else:
                    self.log.info(f"Failed but alert suppressed - {display_name}")

            # Single atomic decision: both keys must be valid non-empty strings
            # and actually differ. Defense in depth: a key that only *looks*
            # valid (the text "None" from a JSON null) is stopped at extraction,
            # see ContentChecker._json_value_text; this gate stops None/empty.
            is_real_change = (
                success
                and key_changed
                and has_previous_change_key
                and _valid_change_key(extracted)
                and _valid_change_key(previous_change_key)
            )

            if is_real_change:
                status = Status.CHANGE_DETECTED
                msg = f"{mp.MSG_CHANGE_DETECTED}{previous_change_key}->{extracted}"
                last_change_time = datetime.now(self.TZ).isoformat()
                change_key = extracted

            save_state(state_file, state)

            await self.post_status(
                session,
                item,
                getattr(status, "value", status),
                msg,
                start,
                change_method=ChangeType.CHANGE_DETECTION,
                change_key=change_key,
                last_change_time=last_change_time,
                response_time_ms=elapsed_ms,
            )

            if is_real_change:
                return CheckResult(
                    triggered=True,
                    status=Status.CHANGE_DETECTED,
                    event=ChangeType.CHANGE_DETECTION,
                    message=f"{mp.MSG_CHANGE_DETECTED}Change Detected",
                    data={
                        "last_change_key": previous_change_key,
                        "current_change_key": extracted,
                        "title": f"{mp.MSG_CHANGE_DETECTED}Change Detected",
                        "last_change_time": last_change_time,
                        "content": f"{display_name}\n{previous_change_key} → {extracted}",
                    },
                )
            return CheckResult(
                triggered=triggered,
                status=status,
                event="content_match",
                message=msg,
                data={"title": title, "content": content},
            )
        except Exception as e:
            self.log.error(
                f"ContentChecker.check unexpected error for item={item}: {e}", exc_info=True
            )
            return CheckResult(triggered=False, status=Status.ABNORMAL)
