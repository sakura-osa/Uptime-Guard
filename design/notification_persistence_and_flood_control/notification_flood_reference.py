"""Reference implementation of the pure pieces of the notification design (v2).

No imports from the application, so it can be tested on its own. Implementers copy these into:
  AlertDecision / decide_failure / decide_recovery  -> app/checks/alert_state.py
  TokenBucket                                       -> app/services/notify_rate_gate.py
  SuppressionCoalescer                              -> app/services/notification_events.py
  redact_text / redact_url                          -> app/services/notification_redact.py
"""
from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit, urlunsplit

# --------------------------------------------------------------------------------------------------
# 1. Structured alert decision (replaces the bare bool of register_failure; register_failure stays as a wrapper)
# --------------------------------------------------------------------------------------------------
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
    reason: str                 # SENT | BELOW_THRESHOLD | ... | "gate:<notify_gate reason>"
    fail_count: int             # consecutive failed probes including this one
    alert_count: int            # alerts sent in this incident, including this one if send
    alert_no: int | None        # 1-based number of THIS alert when send, else None
    next_alert_in_s: int | None # seconds until the ladder allows the next alert (None = never / unknown)


def decide_failure(
    state: dict,
    *,
    max_alert: int,
    intervals: list[int],
    reopen_interval: int = 0,
    gate_reason: str | None = None,
    min_consecutive: int = 1,
    now: int | None = None,
) -> AlertDecision:
    """One failed probe. Order: gates -> consecutive threshold -> max cap -> reopen damping -> ladder.

    With min_consecutive=1 and gate_reason None/non-None mapped from may_send, `.send` is identical to the
    old register_failure() for every input (see tests): the same counters are touched in the same cases.
    """
    state["fail_count"] = int(state.get("fail_count", 0)) + 1
    fails = state["fail_count"]
    count = int(state.get("alert_count", 0))

    def no(reason: str, wait: int | None = None) -> AlertDecision:
        return AlertDecision(False, reason, fails, count, None, wait)

    if gate_reason:                                  # gates never spend budget (existing rule)
        return no(f"gate:{gate_reason}")
    if fails < max(1, int(min_consecutive)):         # new: incident may not open yet; no budget spent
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

    state["alert_count"] = count + 1
    state["last_alert"] = now
    nxt = intervals[min(count + 1, len(intervals) - 1)] * 60 if count + 1 < max_alert else None
    return AlertDecision(True, SENT, fails, count + 1, count + 1, nxt)


def register_failure_compat(state, *, max_alert, intervals, reopen_interval=0, may_send=True, now=None) -> bool:
    """Drop-in for the old signature."""
    return decide_failure(
        state, max_alert=max_alert, intervals=intervals, reopen_interval=reopen_interval,
        gate_reason=None if may_send else "blocked", now=now,
    ).send


@dataclass(frozen=True)
class RecoveryDecision:
    announce: bool
    reason: str          # "announced" | "not_announced" | "recovery_disabled" | "gate:<reason>" | "no_failures"
    failures: int


def decide_recovery(state: dict, *, send_recovery: bool = True, gate_reason: str | None = None) -> RecoveryDecision:
    """Same rule as register_recovery(), but says why a recovery is not announced."""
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
    else:
        out = RecoveryDecision(True, "announced", failures)
    state["recovered_after"] = failures
    state["fail_count"] = 0
    state["alert_count"] = 0
    return out


# --------------------------------------------------------------------------------------------------
# 2. Global rate limit as a GATE (evaluated before the per-entity budget), not as a drop after it
# --------------------------------------------------------------------------------------------------
class TokenBucket:
    """rate_per_min <= 0 disables the limiter. `available()` is a pure check; `take()` is called only when a
    send really goes out, so a message that was not sent never costs a token (and never costs the entity budget)."""

    def __init__(self, rate_per_min: float, burst: int | None = None, clock=time.monotonic):
        self.rate = float(rate_per_min) / 60.0
        self.capacity = float(burst if burst is not None else max(1, int(rate_per_min)))
        self.tokens = self.capacity
        self.clock = clock
        self.last = clock()

    def _refill(self) -> None:
        now = self.clock()
        if self.rate > 0:
            self.tokens = min(self.capacity, self.tokens + (now - self.last) * self.rate)
        self.last = now

    def available(self) -> bool:
        if self.rate <= 0:
            return True
        self._refill()
        return self.tokens >= 1.0

    def take(self) -> None:
        if self.rate > 0:
            self._refill()
            self.tokens = max(0.0, self.tokens - 1.0)


# --------------------------------------------------------------------------------------------------
# 3. Suppression coalescing: one row per (incident, event type, reason) instead of one per probe
# --------------------------------------------------------------------------------------------------
@dataclass
class _Run:
    first: float
    last: float
    count: int = 0
    flushed_at: float = 0.0
    row_id: int | None = None      # set by the writer after the INSERT so later flushes UPDATE the same row


@dataclass(frozen=True)
class WriteOp:
    op: str                        # "insert" | "update"
    key: tuple                     # (entity_id, incident_id, event_type, reason)
    occurrences: int
    first_seen: float
    last_seen: float


class SuppressionCoalescer:
    """In-memory aggregation in front of the writer. Emits:
      * an INSERT the first time a (entity, incident, type, reason) is seen;
      * an UPDATE of its counters when the reason changes, the incident ends, or `flush_interval` passed;
    so a 72 h outage costs ~13 rows and a handful of updates instead of ~2,000 rows."""

    def __init__(self, flush_interval: float = 3600.0):
        self.flush_interval = flush_interval
        self._runs: dict[tuple, _Run] = {}
        self._current: dict[tuple, tuple] = {}     # (entity, incident, type) -> key of the reason in progress

    def observe(self, entity_id, incident_id, event_type, reason, now: float) -> list[WriteOp]:
        ops: list[WriteOp] = []
        slot = (entity_id, incident_id, event_type)
        key = slot + (reason,)
        prev_key = self._current.get(slot)
        if prev_key is not None and prev_key != key:
            ops += self._flush(prev_key, now, force=True)
        run = self._runs.get(key)
        if run is None:
            run = self._runs[key] = _Run(first=now, last=now, count=0, flushed_at=now)
            ops.append(WriteOp("insert", key, 1, now, now))
            run.count = 1
        else:
            run.count += 1
            run.last = now
            if now - run.flushed_at >= self.flush_interval:
                ops += self._flush(key, now, force=True)
        self._current[slot] = key
        return ops

    def close_incident(self, entity_id, incident_id, now: float) -> list[WriteOp]:
        ops: list[WriteOp] = []
        for key in [k for k in self._runs if k[0] == entity_id and k[1] == incident_id]:
            ops += self._flush(key, now, force=True)
            self._runs.pop(key, None)
        for slot in [s for s in self._current if s[0] == entity_id and s[1] == incident_id]:
            self._current.pop(slot, None)
        return ops

    def _flush(self, key, now, force=False) -> list[WriteOp]:
        """UPDATE only when there is something beyond the first INSERT to report (count > 1)."""
        run = self._runs.get(key)
        if run is None or run.count <= 1:
            return []
        run.flushed_at = now
        return [WriteOp("update", key, run.count, run.first, run.last)]


# --------------------------------------------------------------------------------------------------
# 4. Redaction for anything stored in notification_event (title / body / payload)
# --------------------------------------------------------------------------------------------------
_URL_RE = re.compile(r"\b([a-zA-Z][a-zA-Z0-9+.-]*://[^\s<>\"']+)")
_SECRET_KV_RE = re.compile(r"(?i)\b(token|key|apikey|api_key|secret|password|passwd|pwd|auth|signature|sig)=([^&\s]+)")
_BEARER_RE = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}")


def redact_url(url: str) -> str:
    """Drop userinfo and every query value; keep scheme://host[:port]/path?name=*."""
    try:
        p = urlsplit(url)
    except ValueError:
        return "<url>"
    host = p.hostname or ""
    if p.port:
        host = f"{host}:{p.port}"
    if ":" in host and not host.startswith("["):
        pass
    query = "&".join(f"{k.split('=')[0]}=*" for k in p.query.split("&") if k) if p.query else ""
    return urlunsplit((p.scheme, host, p.path, query, ""))


def redact_text(text: str, limit: int = 4000) -> str:
    if not text:
        return text
    text = _URL_RE.sub(lambda m: redact_url(m.group(1)), text)
    text = _SECRET_KV_RE.sub(lambda m: f"{m.group(1)}=*", text)
    text = _BEARER_RE.sub(lambda m: f"{m.group(1)} ***", text)
    return text if len(text) <= limit else text[: limit - 1] + "…"
