"""File-based fail/alert flood control shared by checkers.

State is stored as JSON under a configurable root (ALERT_STATE_ROOT).
Legacy three-line "key = value" files are still readable and rewritten as
JSON on the next save. No exec/eval is used.

Pure decision logic (decide_failure / decide_recovery) lives here so the
watcher can observe *why* a notification was or was not sent.
"""

from __future__ import annotations

import json
import os
import re
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from app.core.logger import get_logger

log = get_logger(__name__)

SENT = "sent"
BELOW_THRESHOLD = "below_threshold"
REOPEN_HOLD = "reopen_hold"
INTERVAL_WAIT = "interval_wait"
MAX_ALERT = "max_alert"
NO_INTERVALS = "no_intervals"
RATE_LIMITED = "rate_limited"


@dataclass(frozen=True)
class AlertDecision:
    send: bool
    reason: str
    fail_count: int
    alert_count: int
    alert_no: int | None
    next_alert_in_s: int | None
    # last_alert value before this decision spent the budget (0 = never);
    # lets refund_failure_alert() undo a send that was never delivered.
    prev_last_alert: int = 0


@dataclass(frozen=True)
class RecoveryDecision:
    announce: bool
    reason: str
    failures: int


def decide_failure(
    state: dict,
    *,
    max_alert: int,
    intervals: list[int],
    reopen_interval: int = 0,
    gate_reason: str | None = None,
    min_consecutive: int = 1,
    now: int | None = None,
    rate_limit_check=None,
) -> AlertDecision:
    state["fail_count"] = int(state.get("fail_count", 0)) + 1
    fails = state["fail_count"]
    count = int(state.get("alert_count", 0))
    state["alert_count"] = count

    def no(reason: str, wait: int | None = None) -> AlertDecision:
        return AlertDecision(False, reason, fails, count, None, wait)

    if gate_reason:
        return no(f"gate:{gate_reason}")
    if fails < max(1, int(min_consecutive)):
        return no(BELOW_THRESHOLD)
    if count >= max_alert:
        return no(MAX_ALERT)
    if not intervals:
        return no(NO_INTERVALS)

    last = int(state.get("last_alert", 0))
    now = int(time.time()) if now is None else int(now)
    if last:
        ladder = intervals[min(count, len(intervals) - 1)]
        required = max(ladder, reopen_interval) if count == 0 else ladder
        elapsed = now - last
        if elapsed // 60 < required:
            reason = REOPEN_HOLD if (count == 0 and reopen_interval > ladder) else INTERVAL_WAIT
            return no(reason, max(0, required * 60 - elapsed))

    # Reserve the global token only after this incident is otherwise eligible.
    # A rate-limited notification must not consume the per-incident alert budget.
    if rate_limit_check is not None and not rate_limit_check():
        return no(RATE_LIMITED)

    state["alert_count"] = count + 1
    state["last_alert"] = now
    nxt = intervals[min(count + 1, len(intervals) - 1)] * 60 if count + 1 < max_alert else None
    return AlertDecision(True, SENT, fails, count + 1, count + 1, nxt, prev_last_alert=last)


def decide_recovery(
    state: dict,
    *,
    send_recovery: bool = True,
    gate_reason: str | None = None,
    rate_limit_check=None,
) -> RecoveryDecision:
    failures = int(state.get("fail_count", 0))
    announced_incident = int(state.get("alert_count", 0)) > 0
    if failures <= 0:
        out = RecoveryDecision(False, "no_failures", 0)
    elif not send_recovery:
        out = RecoveryDecision(False, "recovery_disabled", failures)
    elif gate_reason:
        out = RecoveryDecision(False, f"gate:{gate_reason}", failures)
    elif not announced_incident:
        out = RecoveryDecision(False, "not_announced", failures)
    elif rate_limit_check is not None and not rate_limit_check():
        out = RecoveryDecision(False, f"gate:{RATE_LIMITED}", failures)
    else:
        out = RecoveryDecision(True, "announced", failures)
    state["recovered_after"] = failures
    state["fail_count"] = 0
    state["alert_count"] = 0
    state.pop("incident_id", None)
    state.pop("incident_started_at", None)
    return out


def refund_failure_alert(state: dict, decision: AlertDecision | None) -> bool:
    """Undo the alert budget spent by a failure decision that was never delivered.

    Used when a pause drops an alert after decide_failure() already counted it.
    Only fail_count (an observed fact) is kept. Nothing is changed when the
    state moved on since the decision, so a later decision is never clobbered.
    """
    if decision is None or not decision.send:
        return False
    if int(state.get("alert_count", 0)) != decision.alert_count:
        return False
    state["alert_count"] = max(0, decision.alert_count - 1)
    state["last_alert"] = decision.prev_last_alert
    return True


def ensure_incident(state: dict, decision: AlertDecision | None = None) -> None:
    if int(state.get("fail_count", 0)) == 1 and not state.get("incident_id"):
        state["incident_id"] = str(uuid.uuid4())
        state["incident_started_at"] = int(time.time())


def register_failure(
    state: dict,
    *,
    max_alert: int,
    intervals: list[int],
    reopen_interval: int = 0,
    may_send: bool = True,
    now: int | None = None,
    min_consecutive: int = 1,
    gate_reason: str | None = None,
    rate_limit_check=None,
) -> bool:
    reason = gate_reason
    if reason is None and not may_send:
        reason = "blocked"
    d = decide_failure(
        state,
        max_alert=max_alert,
        intervals=intervals,
        reopen_interval=reopen_interval,
        gate_reason=reason,
        min_consecutive=min_consecutive,
        now=now,
        rate_limit_check=rate_limit_check,
    )
    ensure_incident(state, d)
    # Ephemeral: not persisted by save_state; used by BaseChecker / watcher.
    state["_last_decision"] = d
    return d.send


def register_recovery(
    state: dict,
    *,
    send_recovery: bool = True,
    may_send: bool = True,
    gate_reason: str | None = None,
    rate_limit_check=None,
) -> bool:
    reason = gate_reason
    if reason is None and not may_send:
        reason = "blocked"
    r = decide_recovery(
        state,
        send_recovery=send_recovery,
        gate_reason=reason,
        rate_limit_check=rate_limit_check,
    )
    state["_last_recovery"] = r
    return r.announce


_LEGACY_LINE = re.compile(
    r"^(fail_count|alert_count|last_alert)\s*=\s*(\d+)\s*$",
    re.MULTILINE,
)

_DEFAULT_STATE = {"fail_count": 0, "alert_count": 0, "last_alert": 0}


def alert_state_root() -> Path:
    return Path(os.environ.get("ALERT_STATE_ROOT", "/var/tmp"))


def load_state(path: Path) -> dict:
    state = dict(_DEFAULT_STATE)
    if not path.exists():
        return state
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as e:
        log.warning("Cannot read alert state %s: %s", path, e)
        return state

    text = text.strip()
    if not text:
        return state

    if text.startswith("{"):
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                for key in ("fail_count", "alert_count", "last_alert", "incident_started_at"):
                    if key in data:
                        try:
                            state[key] = int(data[key])
                        except (TypeError, ValueError):
                            pass
                if data.get("incident_id"):
                    state["incident_id"] = str(data["incident_id"])
                return state
        except (json.JSONDecodeError, TypeError) as e:
            log.warning("Corrupt JSON alert state %s, resetting: %r", path, e)
            return dict(_DEFAULT_STATE)

    found = False
    for m in _LEGACY_LINE.finditer(text):
        found = True
        try:
            state[m.group(1)] = int(m.group(2))
        except ValueError:
            pass
    if not found and text:
        log.warning("Unrecognized alert state format %s, resetting", path)
        return dict(_DEFAULT_STATE)
    return state


def save_state(path: Path, state: dict) -> None:
    payload = {
        "v": 1,
        "fail_count": int(state.get("fail_count", 0)),
        "alert_count": int(state.get("alert_count", 0)),
        "last_alert": int(state.get("last_alert", 0)),
    }
    if state.get("incident_id"):
        payload["incident_id"] = str(state["incident_id"])
    if state.get("incident_started_at"):
        payload["incident_started_at"] = int(state["incident_started_at"])

    existing = load_state(path) if path.exists() else dict(_DEFAULT_STATE)
    if (
        existing.get("fail_count") == payload["fail_count"]
        and existing.get("alert_count") == payload["alert_count"]
        and existing.get("last_alert") == payload["last_alert"]
        and existing.get("incident_id") == payload.get("incident_id")
        and existing.get("incident_started_at") == payload.get("incident_started_at")
    ):
        return

    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)
    except OSError as e:
        log.error("Error saving state to %s: %s", path, e)


def should_alert(state: dict, max_alert: int, intervals: list[int]) -> bool:
    if state.get("alert_count", 0) >= max_alert:
        return False
    idx = min(state.get("alert_count", 0), len(intervals) - 1)
    interval = intervals[idx]
    last = state.get("last_alert", 0)
    now = int(time.time())
    if last == 0 or (now - last) // 60 >= interval:
        state["alert_count"] = state.get("alert_count", 0) + 1
        state["last_alert"] = now
        return True
    return False


DEFAULT_ALERT_INTERVALS = [0, 5, 10, 15, 30, 60, 120]


def parse_alert_intervals(raw, default=None) -> list[int]:
    fallback = list(default if default is not None else DEFAULT_ALERT_INTERVALS)
    if raw is None:
        return fallback
    items = raw.split(",") if isinstance(raw, str) else raw
    if not isinstance(items, (list, tuple)):
        return fallback

    out: list[int] = []
    for x in items:
        try:
            n = int(str(x).strip())
        except (TypeError, ValueError):
            continue
        if n < 0:
            continue
        out.append(n)
    # Invalid legacy values must not create a non-monotonic alert ladder.
    if not out or out != sorted(out):
        return fallback
    return out


def safe_name(name: str) -> str:
    return re.sub(r"[^a-zA-Z0-9]", "_", name or "unknown")


def state_path(
    state_dir: Path,
    item: dict | None = None,
    *,
    entity_id: int | str | None = None,
    name: str | None = None,
) -> Path:
    state_dir = Path(state_dir)
    eid = entity_id
    if eid is None and item:
        eid = item.get("entity_id") if item.get("entity_id") is not None else item.get("id")
    if eid is not None and str(eid).strip() != "":
        return state_dir / f"entity_{eid}.state"
    label = name
    if label is None and item:
        label = item.get("name") or item.get("url") or "unknown"
    return state_dir / f"{safe_name(str(label))}.state"
