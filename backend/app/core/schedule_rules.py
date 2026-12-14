"""Schedule rules: normalize, validate, and generate intervals for Time Window + Cron.

Pure module (no DB I/O). Shared by scheduler engine, settings write path,
Seed import, and preview API so all paths use one implementation.

See design/task_scheduler-improve-design.md.
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, time
from functools import lru_cache
from typing import Any, Iterable
from zoneinfo import ZoneInfo

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger

log = get_logger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

_DAY_NAMES = ("MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN")
_MONTH_NAMES = (
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
    "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
)

# Existing Time Window range parser (one segment at a time for normalize).
_RANGE_RE = re.compile(
    r"(?P<start>\d{1,2}:\d{2})\s*-\s*(?P<end>\d{1,2}:\d{2})"
    r"(?P<days>[^0-9]*?)(?=\d{1,2}:\d{2}\s*-|$)"
)

# Five-field cron whitelist. Supports standard fields + L / # (N4 decision).
# Rejects: 6-field (seconds), @macros, W, ?.
# Fields: minute hour day-of-month month day-of-week
_CRON_FIELD = (
    r"(?:"
    r"\*|"                          # *
    r"\*/\d+|"                      # */n
    r"\d+(?:-\d+)?(?:/\d+)?|"       # a, a-b, a/n, a-b/n
    r"(?:\d+,)+\d+|"                # a,b,c
    r"[A-Za-z]{3}(?:-[A-Za-z]{3})?|"  # JAN, MON-FRI
    r"L|"                           # L (last day of month / last weekday)
    r"\d+L|"                        # 5L (last Friday)
    r"\d+#\d+"                      # 5#1 (first Friday)
    r")"
)
_CRON_RE = re.compile(
    r"^\s*"
    + r"\s+".join([_CRON_FIELD] * 5)
    + r"\s*$",
    re.IGNORECASE,
)

_RULE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")

# Rule types (design 4.5). Stored names; the old names are accepted as aliases when reading/validating.
TYPE_TIME_WINDOW = "time_window"
TYPE_CRON_WINDOW = "cron_window"
RULE_TYPES = (TYPE_TIME_WINDOW, TYPE_CRON_WINDOW)
TYPE_ALIASES = {"window": TYPE_TIME_WINDOW, "cron": TYPE_CRON_WINDOW}


def canonical_rule_type(value: Any) -> Any:
    """Map the legacy names (`window`, `cron`) to the stored names; anything else is returned unchanged."""
    return TYPE_ALIASES.get(value, value)


MAX_RULES = 50
MIN_DURATION_MINUTES = 1
MAX_DURATION_MINUTES = 10080  # 7 days
DEFAULT_CRON_MIN_INTERVAL_MINUTES = 1
MAX_CRON_MIN_INTERVAL_MINUTES = 1440

# Generation budget: stop after this many triggers in one query (design §7.3).
GENERATION_BUDGET = 50_000


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class ScheduleRuleError(ValueError):
    """Structured validation error for schedule rules.

    Raised on write/preview paths. Mapped by API to:
      { "detail": { "code": ..., "rule_id": ..., "index": ..., "field": ..., ... } }
    """

    def __init__(
        self,
        code: str,
        *,
        rule_id: str | None = None,
        index: int | None = None,
        field: str | None = None,
        part: int | None = None,
        min_interval_minutes: int | None = None,
        message: str | None = None,
        **extra: Any,
    ) -> None:
        self.code = code
        self.rule_id = rule_id
        self.index = index
        self.field = field
        self.part = part
        self.min_interval_minutes = min_interval_minutes
        self.extra = extra
        parts = [code]
        if rule_id is not None:
            parts.append(f"rule_id={rule_id}")
        if index is not None:
            parts.append(f"index={index}")
        if field is not None:
            parts.append(f"field={field}")
        if message:
            parts.append(message)
        super().__init__("; ".join(parts))

    def to_detail(self) -> dict[str, Any]:
        d: dict[str, Any] = {"code": self.code}
        if self.rule_id is not None:
            d["rule_id"] = self.rule_id
        if self.index is not None:
            d["index"] = self.index
        if self.field is not None:
            d["field"] = self.field
        if self.part is not None:
            d["part"] = self.part
        if self.min_interval_minutes is not None:
            d["min_interval_minutes"] = self.min_interval_minutes
        d.update(self.extra)
        return d


# ---------------------------------------------------------------------------
# Data classes
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ScheduleInterval:
    """Half-open [start, end) interval in UTC-aware datetime."""

    start: datetime
    end: datetime


@dataclass
class NormalizedRule:
    """One normalized schedule rule (window or cron)."""

    id: str
    type: str  # TYPE_TIME_WINDOW | TYPE_CRON_WINDOW
    # window
    schedule: str | None = None
    # cron
    expression: str | None = None
    duration_minutes: int | None = None

    def to_dict(self) -> dict[str, Any]:
        if self.type == TYPE_TIME_WINDOW:
            return {"id": self.id, "type": TYPE_TIME_WINDOW, "schedule": self.schedule}
        return {
            "id": self.id,
            "type": TYPE_CRON_WINDOW,
            "expression": self.expression,
            "duration_minutes": self.duration_minutes,
        }


@dataclass
class NormalizedBlock:
    """Normalized time_windows.<kind> block."""

    enabled: bool
    rules: list[NormalizedRule] = field(default_factory=list)
    schedules: list[str] = field(default_factory=list)  # derived from window rules
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "rules": [r.to_dict() for r in self.rules],
            "schedules": list(self.schedules),
        }


# ---------------------------------------------------------------------------
# Env: min trigger interval
# ---------------------------------------------------------------------------


@lru_cache(maxsize=1)
def cron_min_interval_minutes() -> int:
    """Read SCHEDULE_CRON_MIN_INTERVAL_MINUTES (default 1, range 1–1440).

    Call once at app lifespan so invalid config fails at startup.
    Tests should call cron_min_interval_minutes.cache_clear() when changing env.
    """
    return get_env_provider().get_int_range(
        "SCHEDULE_CRON_MIN_INTERVAL_MINUTES",
        DEFAULT_CRON_MIN_INTERVAL_MINUTES,
        minimum=1,
        maximum=MAX_CRON_MIN_INTERVAL_MINUTES,
    )


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _parse_bool(value: Any, *, default: bool = False) -> bool:
    """Strict bool parse; unrecognized → default + caller may log warning."""
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    s = str(value).strip().lower()
    if s in {"1", "true", "yes", "on"}:
        return True
    if s in {"0", "false", "no", "off", ""}:
        return False
    return default


def _normalize_cron_expression(expr: str) -> str:
    """Collapse multiple spaces; keep semantic content."""
    return re.sub(r"\s+", " ", expr.strip())


def _hash_id(prefix: str, content: str, *, seen: set[str] | None = None) -> str:
    h = hashlib.sha1(content.encode("utf-8")).hexdigest()[:8]
    base = f"{prefix}{h}"
    if seen is None:
        return base
    if base not in seen:
        seen.add(base)
        return base
    n = 1
    while True:
        candidate = f"{base}{n}"
        if candidate not in seen:
            seen.add(candidate)
            return candidate
        n += 1


def _new_id(prefix: str) -> str:
    return f"{prefix}{uuid.uuid4().hex[:8]}"


def _stable_config_key(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, default=str)


# ---------------------------------------------------------------------------
# Window schedule parsing (one segment)
# ---------------------------------------------------------------------------


def parse_window_schedule(schedule: str) -> tuple[time, time, set[int] | None]:
    """Parse a single window segment: ``HH:MM-HH:MM[ DAYS]``.

    Returns (start_time, end_time, allowed_weekdays or None for every day).
    Raises ScheduleRuleError on invalid input or multi-segment strings.
    """
    s = (schedule or "").strip()
    if not s:
        raise ScheduleRuleError(
            "window_schedule_invalid",
            field="schedule",
            message="empty schedule",
        )
    matches = list(_RANGE_RE.finditer(s))
    if not matches:
        raise ScheduleRuleError(
            "window_schedule_invalid",
            field="schedule",
            message=f"no valid time range in {s!r}",
        )
    if len(matches) > 1:
        raise ScheduleRuleError(
            "window_schedule_invalid",
            field="schedule",
            message="window rule must contain exactly one time range",
        )
    m = matches[0]
    # Reject trailing junk after the single match (except whitespace).
    if s[m.end() :].strip():
        raise ScheduleRuleError(
            "window_schedule_invalid",
            field="schedule",
            message="window rule must contain exactly one time range",
        )
    try:
        start = datetime.strptime(m.group("start"), "%H:%M").time()
        end = datetime.strptime(m.group("end"), "%H:%M").time()
    except ValueError as exc:
        raise ScheduleRuleError(
            "window_schedule_invalid",
            field="schedule",
            message=str(exc),
        ) from exc

    day_part = m.group("days").strip()
    allowed: set[int] | None = None
    if day_part:
        allowed = set()
        for token in re.split(r"[\s,]+", day_part):
            token = re.sub(r"[^A-Z]", "", token.upper())
            if token in _DAY_NAMES:
                allowed.add(_DAY_NAMES.index(token))
        if not allowed:
            raise ScheduleRuleError(
                "window_schedule_invalid",
                field="schedule",
                message=f"no valid weekdays in {day_part!r}",
            )
    return start, end, allowed


def format_window_schedule(
    start: time,
    end: time,
    days: set[int] | None,
) -> str:
    """Canonical string for a window rule (used as schedules derived field)."""
    base = f"{start.strftime('%H:%M')}-{end.strftime('%H:%M')}"
    if days is None:
        return base
    ordered = sorted(days)
    names = ", ".join(_DAY_NAMES[d] for d in ordered)
    return f"{base} {names}"


# ---------------------------------------------------------------------------
# Cron validation
# ---------------------------------------------------------------------------


def _validate_cron_syntax(expression: str) -> str:
    """First-pass whitelist: 5 fields, allowed tokens including L/#.

    Returns normalized expression. Raises ScheduleRuleError.
    """
    expr = _normalize_cron_expression(expression)
    if not expr:
        raise ScheduleRuleError(
            "cron_syntax_invalid",
            field="expression",
            message="empty expression",
        )
    # Reject macros and 6+ fields early.
    if expr.startswith("@"):
        raise ScheduleRuleError(
            "cron_syntax_invalid",
            field="expression",
            message="cron macros are not supported",
        )
    parts = expr.split()
    if len(parts) != 5:
        raise ScheduleRuleError(
            "cron_syntax_invalid",
            field="expression",
            part=len(parts),
            message=f"expected 5 fields, got {len(parts)}",
        )
    # Reject W and ?
    for i, part in enumerate(parts):
        if "W" in part.upper() or "?" in part:
            raise ScheduleRuleError(
                "cron_syntax_invalid",
                field="expression",
                part=i + 1,
                message=f"unsupported token in field {i + 1}",
            )
    if not _CRON_RE.match(expr):
        raise ScheduleRuleError(
            "cron_syntax_invalid",
            field="expression",
            message="expression does not match allowed 5-field pattern",
        )
    return expr


def _validate_cron_with_library(expression: str) -> None:
    """Second-pass: value ranges and unreachable dates via cronsim."""
    try:
        from cronsim import CronSim, CronSimError  # type: ignore
    except ImportError as exc:  # pragma: no cover
        raise ScheduleRuleError(
            "cron_value_invalid",
            field="expression",
            message="cronsim is not installed",
        ) from exc

    # Use a fixed UTC base; we only care that parsing succeeds / never fires.
    base = datetime(2026, 1, 1, 0, 0, tzinfo=ZoneInfo("UTC"))
    try:
        it = CronSim(expression, base)
        # Force one iteration to surface Bad day-of-month etc. at parse/iter time.
        next(it)
    except StopIteration:
        # Never fires within library's search window → treat as never_fires.
        raise ScheduleRuleError(
            "cron_never_fires",
            field="expression",
            message=f"expression never fires: {expression!r}",
        ) from None
    except Exception as exc:
        # cronsim reports "Bad minute|hour|month|day-of-week" for out-of-range values and "Bad day-of-month" both for
        # an out-of-range day (32) and for a day that never exists in that month (31 in February).
        msg = str(exc).lower()
        never = "never" in msg
        if "day-of-month" in msg:
            fields = expression.split()
            numbers = [int(n) for n in re.findall(r"\d+", fields[2])] if len(fields) > 2 else []
            never = not any(n < 1 or n > 31 for n in numbers)
        raise ScheduleRuleError(
            "cron_never_fires" if never else "cron_value_invalid",
            field="expression",
            message=str(exc),
        ) from exc


def _check_cron_min_interval(expression: str, min_interval: int) -> None:
    """Reject expressions whose consecutive triggers are closer than min_interval minutes."""
    if min_interval <= 1:
        return  # no cost when default
    try:
        from cronsim import CronSim  # type: ignore
    except ImportError:  # pragma: no cover
        return

    base = datetime(2026, 1, 1, 0, 0, tzinfo=ZoneInfo("UTC"))
    it = CronSim(expression, base)
    prev: datetime | None = None
    # Up to 60 samples, 366 days, or 2000 iterations (first limit wins).
    limit_dt = base + timedelta(days=366)
    for _ in range(2000):
        try:
            t = next(it)
        except StopIteration:
            break
        if t > limit_dt:
            break
        if prev is not None:
            delta_min = (t - prev).total_seconds() / 60.0
            if delta_min < min_interval:
                raise ScheduleRuleError(
                    "cron_too_frequent",
                    field="expression",
                    min_interval_minutes=min_interval,
                    message=(
                        f"minimum interval between triggers is {delta_min:.0f} min, "
                        f"required >= {min_interval}"
                    ),
                )
        prev = t
        # After enough consecutive samples with large gaps, stop early.
        if prev is not None and _ >= 60:
            break


def validate_cron_expression(
    expression: str,
    *,
    check_interval: bool = True,
    min_interval: int | None = None,
) -> str:
    """Full cron validation. Returns normalized expression.

    ``min_interval`` overrides the Cron Window floor (SCHEDULE_CRON_MIN_INTERVAL_MINUTES); data_mgmt passes its own
    (DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES) because a trigger there is a backup, not a window.
    """
    expr = _validate_cron_syntax(expression)
    _validate_cron_with_library(expr)
    if check_interval:
        _check_cron_min_interval(expr, cron_min_interval_minutes() if min_interval is None else min_interval)
    return expr


# ---------------------------------------------------------------------------
# Normalize block
# ---------------------------------------------------------------------------


def _normalize_rule_dict(
    raw: dict[str, Any],
    *,
    index: int,
    strict: bool,
    seen_ids: set[str],
) -> NormalizedRule | None:
    """Normalize one rule dict. On strict, raise; else return None + log."""
    if not isinstance(raw, dict):
        if strict:
            raise ScheduleRuleError(
                "rule_type_invalid",
                index=index,
                message="rule must be an object",
            )
        log.warning("schedule rule[%s]: not an object, skipped", index)
        return None

    rtype = canonical_rule_type(raw.get("type"))
    if rtype not in RULE_TYPES:
        if strict:
            raise ScheduleRuleError(
                "rule_type_invalid",
                index=index,
                field="type",
                rule_id=raw.get("id"),
                message=f"type must be 'time_window' or 'cron_window', got {raw.get('type')!r}",
            )
        log.warning("schedule rule[%s]: invalid type %r, skipped", index, rtype)
        return None

    # Reject unknown fields.
    allowed = {"id", "type", "schedule"} if rtype == TYPE_TIME_WINDOW else {
        "id", "type", "expression", "duration_minutes",
    }
    unknown = set(raw.keys()) - allowed
    if unknown:
        if strict:
            raise ScheduleRuleError(
                "rule_field_unknown",
                index=index,
                rule_id=raw.get("id"),
                field=sorted(unknown)[0],
                message=f"unknown fields: {sorted(unknown)}",
            )
        log.warning("schedule rule[%s]: unknown fields %s, skipped", index, unknown)
        return None

    rid = raw.get("id")
    if rid is not None:
        rid = str(rid)
        if not _RULE_ID_RE.match(rid):
            if strict:
                raise ScheduleRuleError(
                    "rule_id_invalid",
                    index=index,
                    rule_id=rid,
                    field="id",
                )
            log.warning("schedule rule[%s]: invalid id %r, skipped", index, rid)
            return None
        if rid in seen_ids:
            if strict:
                raise ScheduleRuleError(
                    "rule_id_duplicate",
                    index=index,
                    rule_id=rid,
                    field="id",
                )
            # soft: generate a new id
            rid = None
    if not rid:
        rid = _new_id("w-" if rtype == TYPE_TIME_WINDOW else "c-")
        # ensure unique in this batch
        while rid in seen_ids:
            rid = _new_id("w-" if rtype == TYPE_TIME_WINDOW else "c-")
    seen_ids.add(rid)

    if rtype == TYPE_TIME_WINDOW:
        schedule = raw.get("schedule")
        if not isinstance(schedule, str) or not schedule.strip():
            if strict:
                raise ScheduleRuleError(
                    "window_schedule_invalid",
                    index=index,
                    rule_id=rid,
                    field="schedule",
                    message="missing schedule",
                )
            log.warning("schedule rule[%s]: missing schedule, skipped", index)
            return None
        try:
            parse_window_schedule(schedule)
        except ScheduleRuleError as exc:
            if strict:
                raise ScheduleRuleError(
                    exc.code,
                    index=index,
                    rule_id=rid,
                    field=exc.field,
                    message=str(exc),
                ) from exc
            log.warning("schedule rule[%s]: %s, skipped", index, exc)
            return None
        return NormalizedRule(id=rid, type=TYPE_TIME_WINDOW, schedule=schedule.strip())

    # cron
    expression = raw.get("expression")
    if not isinstance(expression, str) or not expression.strip():
        if strict:
            raise ScheduleRuleError(
                "cron_syntax_invalid",
                index=index,
                rule_id=rid,
                field="expression",
                message="missing expression",
            )
        log.warning("schedule rule[%s]: missing expression, skipped", index)
        return None
    duration = raw.get("duration_minutes")
    try:
        duration_int = int(duration)
    except (TypeError, ValueError):
        if strict:
            raise ScheduleRuleError(
                "duration_invalid",
                index=index,
                rule_id=rid,
                field="duration_minutes",
                message=f"not a positive integer: {duration!r}",
            )
        log.warning("schedule rule[%s]: invalid duration, skipped", index)
        return None
    if duration_int < MIN_DURATION_MINUTES:
        if strict:
            raise ScheduleRuleError(
                "duration_invalid",
                index=index,
                rule_id=rid,
                field="duration_minutes",
                message=f"must be >= {MIN_DURATION_MINUTES}",
            )
        log.warning("schedule rule[%s]: duration too small, skipped", index)
        return None
    if duration_int > MAX_DURATION_MINUTES:
        if strict:
            raise ScheduleRuleError(
                "duration_too_long",
                index=index,
                rule_id=rid,
                field="duration_minutes",
                message=f"must be <= {MAX_DURATION_MINUTES}",
            )
        log.warning("schedule rule[%s]: duration too long, skipped", index)
        return None

    try:
        expr = validate_cron_expression(expression, check_interval=strict)
    except ScheduleRuleError as exc:
        if strict:
            raise ScheduleRuleError(
                exc.code,
                index=index,
                rule_id=rid,
                field=exc.field or "expression",
                part=exc.part,
                min_interval_minutes=exc.min_interval_minutes,
                message=str(exc),
            ) from exc
        log.warning("schedule rule[%s]: cron invalid: %s, skipped", index, exc)
        return None

    return NormalizedRule(
        id=rid,
        type=TYPE_CRON_WINDOW,
        expression=expr,
        duration_minutes=duration_int,
    )


def _schedules_from_string_list(
    schedules: Any,
    *,
    strict: bool,
    seen_ids: set[str],
) -> list[NormalizedRule]:
    """Legacy path: schedules (str or list[str]) → window rules (one segment each)."""
    if schedules is None:
        return []
    if isinstance(schedules, str):
        items = [schedules]
    elif isinstance(schedules, list):
        items = schedules
    else:
        items = [schedules]

    rules: list[NormalizedRule] = []
    for item in items:
        if not item:
            continue
        item_str = str(item).strip()
        if not item_str:
            continue
        # Split multi-segment lines into one rule per segment (fix D3).
        matches = list(_RANGE_RE.finditer(item_str))
        if not matches:
            if strict:
                raise ScheduleRuleError(
                    "window_schedule_invalid",
                    field="schedule",
                    message=f"no valid time range in {item_str!r}",
                )
            log.warning("legacy schedule %r: no valid range, skipped", item_str)
            continue
        for m in matches:
            segment = m.group(0).strip()
            # Attach day tokens that belong to this segment only (already in match).
            try:
                parse_window_schedule(segment)
            except ScheduleRuleError as exc:
                if strict:
                    raise
                log.warning("legacy schedule %r: %s, skipped", segment, exc)
                continue
            rid = _hash_id("w-", segment, seen=seen_ids)
            rules.append(NormalizedRule(id=rid, type=TYPE_TIME_WINDOW, schedule=segment))
    return rules


def normalize_schedule_block(
    block: dict[str, Any] | None,
    *,
    strict: bool = False,
) -> NormalizedBlock:
    """Normalize a time_windows.<kind> block.

    - If ``rules`` key exists and is a list (including empty): authoritative.
    - Else: legacy ``schedules`` → window rules (one segment per rule).
    - ``strict=True``: reject any invalid rule (write path).
    - ``strict=False``: skip bad rules, collect warnings (read path).
    - Does **not** write back; pure function.
    """
    if not block or not isinstance(block, dict):
        return NormalizedBlock(enabled=False, rules=[], schedules=[])

    enabled = _parse_bool(block.get("enabled"), default=False)
    if block.get("enabled") is not None and not isinstance(block.get("enabled"), bool):
        # soft warning for stringly values (D4)
        raw_en = block.get("enabled")
        if str(raw_en).strip().lower() not in {
            "1", "true", "yes", "on", "0", "false", "no", "off", "",
        }:
            log.warning("schedule enabled value %r not recognized, treating as %s", raw_en, enabled)

    warnings: list[str] = []
    seen_ids: set[str] = set()
    rules: list[NormalizedRule] = []

    # Key presence (not truthiness) decides authority so empty rules stay empty.
    if "rules" in block and isinstance(block["rules"], list):
        raw_rules = block["rules"]
        if len(raw_rules) > MAX_RULES:
            if strict:
                raise ScheduleRuleError(
                    "rules_too_many",
                    message=f"at most {MAX_RULES} rules allowed",
                )
            warnings.append(f"rules truncated to {MAX_RULES}")
            raw_rules = raw_rules[:MAX_RULES]
        for i, raw in enumerate(raw_rules):
            try:
                nr = _normalize_rule_dict(raw if isinstance(raw, dict) else {}, index=i, strict=strict, seen_ids=seen_ids)
            except ScheduleRuleError:
                raise
            except Exception as exc:  # pragma: no cover
                if strict:
                    raise ScheduleRuleError(
                        "rule_type_invalid",
                        index=i,
                        message=str(exc),
                    ) from exc
                log.warning("schedule rule[%s]: unexpected error %s, skipped", i, exc)
                nr = None
            if nr is not None:
                rules.append(nr)
            elif not strict:
                warnings.append(f"rule[{i}] skipped")
    else:
        # Legacy schedules path.
        try:
            rules = _schedules_from_string_list(
                block.get("schedules"),
                strict=strict,
                seen_ids=seen_ids,
            )
        except ScheduleRuleError:
            raise
        if len(rules) > MAX_RULES:
            if strict:
                raise ScheduleRuleError(
                    "rules_too_many",
                    message=f"at most {MAX_RULES} rules allowed",
                )
            rules = rules[:MAX_RULES]
            warnings.append(f"rules truncated to {MAX_RULES}")

    # Derived schedules: only window rules, in order.
    schedules = [r.schedule for r in rules if r.type == TYPE_TIME_WINDOW and r.schedule]

    return NormalizedBlock(
        enabled=enabled,
        rules=rules,
        schedules=schedules,
        warnings=warnings,
    )


def derive_schedules(rules: Iterable[NormalizedRule]) -> list[str]:
    return [r.schedule for r in rules if r.type == TYPE_TIME_WINDOW and r.schedule]


# ---------------------------------------------------------------------------
# Interval generation
# ---------------------------------------------------------------------------


def _window_intervals(
    rule: NormalizedRule,
    lo: datetime,
    hi: datetime,
    tz: ZoneInfo,
) -> list[ScheduleInterval]:
    """Generate window intervals overlapping [lo, hi)."""
    assert rule.type == TYPE_TIME_WINDOW and rule.schedule
    start_t, end_t, allowed = parse_window_schedule(rule.schedule)

    # Work in local dates covering lo-1 .. hi (inclusive enough for overnight).
    lo_local = lo.astimezone(tz) if lo.tzinfo else lo.replace(tzinfo=tz)
    hi_local = hi.astimezone(tz) if hi.tzinfo else hi.replace(tzinfo=tz)
    start_date = lo_local.date() - timedelta(days=1)
    end_date = hi_local.date() + timedelta(days=1)

    out: list[ScheduleInterval] = []
    d = start_date
    while d <= end_date:
        if allowed is not None and d.weekday() not in allowed:
            d += timedelta(days=1)
            continue
        start_dt = datetime.combine(d, start_t, tzinfo=tz)
        if start_t == end_t:
            end_dt = start_dt  # zero-length
        elif start_t > end_t:
            end_dt = datetime.combine(d + timedelta(days=1), end_t, tzinfo=tz)
        else:
            end_dt = datetime.combine(d, end_t, tzinfo=tz)
        # Convert to UTC for comparison/storage consistency (D6).
        start_utc = start_dt.astimezone(ZoneInfo("UTC"))
        end_utc = end_dt.astimezone(ZoneInfo("UTC"))
        # Keep if intersects [lo, hi) — compare in UTC.
        lo_u = lo.astimezone(ZoneInfo("UTC")) if lo.tzinfo else lo.replace(tzinfo=ZoneInfo("UTC"))
        hi_u = hi.astimezone(ZoneInfo("UTC")) if hi.tzinfo else hi.replace(tzinfo=ZoneInfo("UTC"))
        if start_utc < hi_u and end_utc > lo_u:
            out.append(ScheduleInterval(start_utc, end_utc))
        d += timedelta(days=1)
    return out


def _cron_intervals(
    rule: NormalizedRule,
    lo: datetime,
    hi: datetime,
    tz: ZoneInfo,
    *,
    budget: int = GENERATION_BUDGET,
) -> list[ScheduleInterval]:
    """Generate cron activity intervals overlapping [lo, hi).

    Cron is evaluated in application TZ; duration is real elapsed time (UTC add).
    """
    assert rule.type == TYPE_CRON_WINDOW and rule.expression and rule.duration_minutes
    try:
        from cronsim import CronSim  # type: ignore
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("cronsim is required for cron schedule evaluation") from exc

    duration = timedelta(minutes=rule.duration_minutes)
    lo_local = lo.astimezone(tz) if lo.tzinfo else lo.replace(tzinfo=tz)
    hi_local = hi.astimezone(tz) if hi.tzinfo else hi.replace(tzinfo=tz)

    # Look back by duration so an open window started before lo is included.
    # CronSim yields times strictly after the given datetime.
    lookback = lo_local - duration - timedelta(seconds=1)
    # Floor to minute for stable iteration.
    lookback = lookback.replace(second=0, microsecond=0)

    out: list[ScheduleInterval] = []
    it = CronSim(rule.expression, lookback)
    count = 0
    while count < budget:
        try:
            t_local = next(it)
        except StopIteration:
            break
        count += 1
        if t_local >= hi_local + duration:
            # Further triggers cannot intersect [lo, hi).
            break
        t_utc = t_local.astimezone(ZoneInfo("UTC"))
        end_utc = t_utc + duration  # real elapsed time
        lo_u = lo.astimezone(ZoneInfo("UTC")) if lo.tzinfo else lo.replace(tzinfo=ZoneInfo("UTC"))
        hi_u = hi.astimezone(ZoneInfo("UTC")) if hi.tzinfo else hi.replace(tzinfo=ZoneInfo("UTC"))
        if t_utc < hi_u and end_utc > lo_u:
            out.append(ScheduleInterval(t_utc, end_utc))
        if t_local >= hi_local:
            # Still may have one more that started just before hi; loop condition covers.
            pass
    if count >= budget:
        log.error(
            "cron interval generation hit budget=%s for expression=%r range=[%s, %s)",
            budget,
            rule.expression,
            lo,
            hi,
        )
    return out


def rule_intervals(
    rule: NormalizedRule,
    lo: datetime,
    hi: datetime,
    *,
    tz: ZoneInfo | None = None,
    budget: int = GENERATION_BUDGET,
) -> list[ScheduleInterval]:
    """Intervals of one rule that intersect [lo, hi)."""
    if tz is None:
        tz = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))
    if rule.type == TYPE_TIME_WINDOW:
        return _window_intervals(rule, lo, hi, tz)
    if rule.type == TYPE_CRON_WINDOW:
        return _cron_intervals(rule, lo, hi, tz, budget=budget)
    return []


def merge_intervals(intervals: list[ScheduleInterval]) -> list[ScheduleInterval]:
    """Merge overlapping or adjacent (a.end >= b.start) intervals."""
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda i: (i.start, i.end))
    merged: list[ScheduleInterval] = [ordered[0]]
    for cur in ordered[1:]:
        last = merged[-1]
        if cur.start <= last.end:
            # overlap or abut → extend
            if cur.end > last.end:
                merged[-1] = ScheduleInterval(last.start, cur.end)
        else:
            merged.append(cur)
    return merged


def block_intervals(
    block: NormalizedBlock,
    lo: datetime,
    hi: datetime,
    *,
    tz: ZoneInfo | None = None,
    budget: int = GENERATION_BUDGET,
) -> list[ScheduleInterval]:
    """All merged intervals for an enabled block over [lo, hi)."""
    if not block.enabled or not block.rules:
        return []
    if tz is None:
        tz = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))
    collected: list[ScheduleInterval] = []
    remaining = budget
    for rule in block.rules:
        parts = rule_intervals(rule, lo, hi, tz=tz, budget=remaining)
        collected.extend(parts)
        remaining = max(0, remaining - len(parts))
        if remaining <= 0:
            log.error("block interval generation exhausted budget for range [%s, %s)", lo, hi)
            break
    return merge_intervals(collected)


# ---------------------------------------------------------------------------
# Preview helper (used by API)
# ---------------------------------------------------------------------------


def preview_triggers(
    expression: str,
    duration_minutes: int,
    *,
    count: int = 5,
    from_dt: datetime | None = None,
    tz: ZoneInfo | None = None,
) -> list[dict[str, str]]:
    """Return next ``count`` trigger windows as ISO strings (local + utc)."""
    expr = validate_cron_expression(expression, check_interval=False)
    if tz is None:
        tz = ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))
    if from_dt is None:
        from_dt = datetime.now(tz)
    else:
        from_dt = from_dt.astimezone(tz) if from_dt.tzinfo else from_dt.replace(tzinfo=tz)

    from cronsim import CronSim  # type: ignore

    it = CronSim(expr, from_dt)
    duration = timedelta(minutes=duration_minutes)
    result: list[dict[str, str]] = []
    for _ in range(count):
        try:
            t = next(it)
        except StopIteration:
            break
        end = t + duration
        result.append(
            {
                "start_local": t.isoformat(),
                "end_local": end.isoformat(),
                "start_utc": t.astimezone(ZoneInfo("UTC")).isoformat(),
                "end_utc": end.astimezone(ZoneInfo("UTC")).isoformat(),
            }
        )
    return result


# ---------------------------------------------------------------------------
# Cron Trigger (design 4.5 / 16): the trigger instants themselves, no duration
# ---------------------------------------------------------------------------


def app_timezone() -> ZoneInfo:
    """The one time zone every schedule is evaluated in (env TZ)."""
    return ZoneInfo(get_env_provider().get("TZ", "Asia/Shanghai"))


def min_gap_minutes(expression: str, *, samples: int = 60, horizon_days: int = 366) -> int | None:
    """Smallest gap in minutes between consecutive triggers (first ``samples`` triggers within ``horizon_days``).

    None when fewer than two triggers are found. Used for the min-interval check, the "high frequency" warning and
    the overrun log of scheduled jobs.
    """
    from cronsim import CronSim  # type: ignore

    base = datetime(2026, 1, 1, 0, 0, tzinfo=ZoneInfo("UTC"))
    limit = base + timedelta(days=horizon_days)
    prev: datetime | None = None
    smallest: float | None = None
    it = CronSim(expression, base)
    for _ in range(max(2, samples) + 1):
        try:
            t = next(it)
        except StopIteration:
            break
        if t > limit:
            break
        if prev is not None:
            gap = (t - prev).total_seconds() / 60.0
            smallest = gap if smallest is None else min(smallest, gap)
        prev = t
    return None if smallest is None else int(smallest)


def triggers_between(
    expression: str,
    after: datetime,
    upto: datetime,
    *,
    tz: ZoneInfo | None = None,
    budget: int = GENERATION_BUDGET,
) -> list[datetime]:
    """Trigger instants (UTC) strictly after ``after`` and not later than ``upto``.

    "Strictly after" is cronsim's own semantics, so a trigger that was already handled (``after`` == that trigger)
    is never returned again. Cron is evaluated in ``tz`` (default: the application time zone).
    """
    from cronsim import CronSim  # type: ignore

    tz = tz or app_timezone()
    utc = ZoneInfo("UTC")
    after_l = after.astimezone(tz) if after.tzinfo else after.replace(tzinfo=utc).astimezone(tz)
    upto_u = upto.astimezone(utc) if upto.tzinfo else upto.replace(tzinfo=utc)
    out: list[datetime] = []
    it = CronSim(expression, after_l)
    for _ in range(budget):
        try:
            t_local = next(it)
        except StopIteration:
            return out
        t_utc = t_local.astimezone(utc)
        if t_utc > upto_u:
            return out
        out.append(t_utc)
    log.error(
        "cron trigger generation hit budget=%s for expression=%r range=(%s, %s]", budget, expression, after, upto
    )
    return out


def next_trigger(expression: str, after: datetime, *, tz: ZoneInfo | None = None) -> datetime | None:
    """The first trigger strictly after ``after`` (UTC), or None when the expression never fires again."""
    from cronsim import CronSim  # type: ignore

    tz = tz or app_timezone()
    utc = ZoneInfo("UTC")
    after_l = after.astimezone(tz) if after.tzinfo else after.replace(tzinfo=utc).astimezone(tz)
    try:
        return next(CronSim(expression, after_l)).astimezone(utc)
    except StopIteration:
        return None


def preview_cron_trigger(
    expression: str,
    *,
    min_interval: int,
    count: int = 5,
    from_dt: datetime | None = None,
    tz: ZoneInfo | None = None,
    recommended_interval: int | None = None,
) -> dict[str, Any]:
    """Validation + the next triggers, shaped like the Cron Window preview (no duration).

    ``warnings`` contains ``high_frequency`` when the expression is allowed (>= ``min_interval``) but still fires
    more often than ``recommended_interval`` minutes.
    """
    tz = tz or app_timezone()
    result: dict[str, Any] = {
        "valid": False,
        "normalized": None,
        "timezone": str(tz),
        "limits": {"min_interval_minutes": min_interval},
        "next": [],
        "warnings": [],
        "errors": [],
    }
    try:
        expr = validate_cron_expression(expression, min_interval=min_interval)
    except ScheduleRuleError as exc:
        result["errors"].append(exc.to_detail())
        return result
    start = from_dt or datetime.now(tz)
    nxt: list[dict[str, str]] = []
    cursor = start
    for _ in range(count):
        t = next_trigger(expr, cursor, tz=tz)
        if t is None:
            break
        nxt.append({"start": t.astimezone(tz).isoformat()})
        cursor = t
    gap = min_gap_minutes(expr)
    result.update(valid=True, normalized=expr, next=nxt, min_gap_minutes=gap)
    if recommended_interval and gap is not None and gap < recommended_interval:
        result["warnings"].append("high_frequency")
    return result


def fingerprint_block(block: NormalizedBlock) -> str:
    """Stable fingerprint for caching."""
    return _stable_config_key(block.to_dict())
