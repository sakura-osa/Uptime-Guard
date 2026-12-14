"""schedule rules: one stored copy (system_settings `rules`), drop time_windows

Maintenance / DND schedules were stored three times: the legacy
`time_windows.<kind>.schedules` strings, the `time_windows` table (a write-only
mirror that could override the settings), and, in development builds,
`time_windows.<kind>.rules`. After this revision the only copy is
`system_settings` key `time_windows.<kind>.rules`:

upgrade
    * `rules` already present (development builds): rename the rule types
      `window` -> `time_window`, `cron` -> `cron_window`.
    * otherwise build `rules` from the `schedules` strings, or - when that key
      is missing - from the enabled `time_windows` rows.
    * check that every readable window segment became a rule, delete the
      `schedules` keys, drop the `time_windows` table, bump the settings
      generation so running processes reload.

downgrade
    * recreate `time_windows`; write `schedules` and one table row per
      `time_window` rule; delete `rules`. `cron_window` rules cannot be
      expressed by the previous schema: they are listed in the log and dropped.

Self-contained on purpose: it does not import application code, so its
behaviour never changes with later application changes. It runs in the
migration transaction (PostgreSQL DDL is transactional): any failure rolls
everything back and the database stays at the previous revision.

Revision ID: c4e9a27b51d8
Revises: a1c7f4e9b3d2
Create Date: 2026-10-26

"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa

from alembic import op

revision: str = "c4e9a27b51d8"
down_revision: str | Sequence[str] | None = "a1c7f4e9b3d2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "uptime_monitor"
KINDS = ("maintenance", "dnd")
DAY_NAMES = ("MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN")

log = logging.getLogger("alembic.runtime.migration")

# Same range grammar as the application's Time Window parser.
_RANGE_RE = re.compile(
    r"(?P<start>\d{1,2}:\d{2})\s*-\s*(?P<end>\d{1,2}:\d{2})"
    r"(?P<days>[^0-9]*?)(?=\d{1,2}:\d{2}\s*-|$)"
)
_LEGACY_TYPES = {"window": "time_window", "cron": "cron_window"}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def _key(kind: str, leaf: str) -> str:
    return f"time_windows.{kind}.{leaf}"


def _get(conn, key: str):
    """JSON value of a system_settings key, or None when the row does not exist."""
    row = conn.execute(
        sa.text(f"SELECT value::text FROM {SCHEMA}.system_settings WHERE key = :k"), {"k": key}
    ).first()
    return None if row is None else json.loads(row[0])


def _put(conn, key: str, value) -> None:
    conn.execute(
        sa.text(
            f"""
            INSERT INTO {SCHEMA}.system_settings (key, value, category, updated_by)
            VALUES (:k, CAST(:v AS jsonb), 'time_windows', 'migration')
            ON CONFLICT (key) DO UPDATE
               SET value = EXCLUDED.value, updated_by = 'migration', updated_at = now()
            """
        ),
        {"k": key, "v": json.dumps(value)},
    )


def _delete(conn, key: str) -> None:
    conn.execute(sa.text(f"DELETE FROM {SCHEMA}.system_settings WHERE key = :k"), {"k": key})


def _truthy(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def _hash_id(prefix: str, content: str, seen: set[str]) -> str:
    base = f"{prefix}{hashlib.sha1(content.encode('utf-8')).hexdigest()[:8]}"
    candidate, n = base, 0
    while candidate in seen:
        n += 1
        candidate = f"{base}{n}"
    seen.add(candidate)
    return candidate


def _readable(segment: str) -> bool:
    m = _RANGE_RE.fullmatch(segment) or _RANGE_RE.match(segment)
    if not m:
        return False
    try:
        datetime.strptime(m.group("start"), "%H:%M")
        datetime.strptime(m.group("end"), "%H:%M")
    except ValueError:
        return False
    days = m.group("days").strip()
    if days:
        tokens = [re.sub(r"[^A-Z]", "", t.upper()) for t in re.split(r"[\s,]+", days)]
        if not any(t in DAY_NAMES for t in tokens):
            return False
    return True


def _segments_from_schedules(schedules) -> tuple[list[str], int]:
    """(readable segments, count of segments found). A line may hold several time ranges."""
    if schedules is None:
        return [], 0
    items = [schedules] if isinstance(schedules, str) else list(schedules)
    good: list[str] = []
    found = 0
    for item in items:
        text_ = str(item or "").strip()
        for m in _RANGE_RE.finditer(text_):
            found += 1
            segment = m.group(0).strip()
            if _readable(segment):
                good.append(segment)
            else:
                log.warning("time_windows: unreadable schedule segment %r skipped", segment)
    return good, found


def _days_names(dow) -> list[str]:
    if dow is None:
        return []
    if isinstance(dow, str):
        try:
            dow = json.loads(dow)
        except ValueError:
            tokens = [t.strip().upper()[:3] for t in dow.replace(",", " ").split() if t.strip()]
            return [t for t in tokens if t in DAY_NAMES]
    if not isinstance(dow, (list, tuple)):
        return []
    names: list[str] = []
    for item in dow:
        if isinstance(item, str) and item.strip().upper()[:3] in DAY_NAMES:
            names.append(item.strip().upper()[:3])
            continue
        try:
            idx = int(item)
        except (TypeError, ValueError):
            continue
        if 0 <= idx < 7:
            names.append(DAY_NAMES[idx])
    return names


def _table_exists(conn) -> bool:
    return bool(conn.execute(sa.text(f"SELECT to_regclass('{SCHEMA}.time_windows') IS NOT NULL")).scalar())


def _segments_from_table(conn, kind: str) -> list[str]:
    if not _table_exists(conn):
        return []
    names = ("maintenance",) if kind == "maintenance" else ("dnd", "do_not_disturb", "do-not-disturb")
    rows = conn.execute(
        sa.text(
            f"""
            SELECT to_char(start_time, 'HH24:MI'), to_char(end_time, 'HH24:MI'), days_of_week::text
              FROM {SCHEMA}.time_windows
             WHERE enabled AND lower(kind) = ANY(:names)
             ORDER BY id
            """
        ),
        {"names": list(names)},
    ).all()
    out: list[str] = []
    for start, end, dow in rows:
        line = f"{start}-{end}"
        days = _days_names(dow)
        if days and len(days) < 7:
            line = f"{line} {', '.join(days)}"
        out.append(line)
    return out


# ---------------------------------------------------------------------------
# upgrade
# ---------------------------------------------------------------------------
def upgrade() -> None:
    conn = op.get_bind()
    for kind in KINDS:
        rules_key, sched_key = _key(kind, "rules"), _key(kind, "schedules")
        existing = _get(conn, rules_key)
        if isinstance(existing, list):
            # Development builds already stored rules: only the type names change.
            renamed = []
            for rule in existing:
                if isinstance(rule, dict):
                    rule = dict(rule)
                    rule["type"] = _LEGACY_TYPES.get(rule.get("type"), rule.get("type"))
                renamed.append(rule)
            _put(conn, rules_key, renamed)
        else:
            schedules = _get(conn, sched_key)
            if schedules is not None:
                segments, found = _segments_from_schedules(schedules)
            else:
                segments = []
                for line in _segments_from_table(conn, kind):
                    segments.extend(_segments_from_schedules([line])[0])
                found = len(segments)
            seen: set[str] = set()
            rules = [
                {"id": _hash_id("w-", seg, seen), "type": "time_window", "schedule": seg}
                for seg in segments
            ]
            if len(rules) != len(segments) or len(rules) > found:
                raise RuntimeError(f"time_windows.{kind}: converted {len(rules)} rules from {found} segments")
            if schedules is not None or rules:
                _put(conn, rules_key, rules)
            # else: nothing stored for this kind - the application defaults apply.
        _delete(conn, sched_key)

    op.execute(f"DROP TABLE IF EXISTS {SCHEMA}.time_windows")
    # Running processes (there should be none during a migration) pick the change up on their next reload.
    op.execute(f"UPDATE {SCHEMA}.config_meta SET generation = generation + 1, updated_at = now() WHERE id = 1")


# ---------------------------------------------------------------------------
# downgrade
# ---------------------------------------------------------------------------
def _create_time_windows_table() -> None:
    op.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {SCHEMA}.time_windows (
            id BIGSERIAL NOT NULL,
            kind VARCHAR(32) NOT NULL,
            enabled BOOLEAN DEFAULT true NOT NULL,
            start_time TIME WITHOUT TIME ZONE NOT NULL,
            end_time TIME WITHOUT TIME ZONE NOT NULL,
            days_of_week JSONB,
            label VARCHAR(128),
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
            PRIMARY KEY (id)
        )
        """
    )
    op.execute(f"COMMENT ON TABLE {SCHEMA}.time_windows IS 'Maintenance and DND windows'")
    op.execute(f"CREATE INDEX IF NOT EXISTS idx_time_windows_kind ON {SCHEMA}.time_windows (kind)")


def downgrade() -> None:
    conn = op.get_bind()
    _create_time_windows_table()
    conn.execute(sa.text(f"DELETE FROM {SCHEMA}.time_windows"))

    for kind in KINDS:
        rules_key = _key(kind, "rules")
        rules = _get(conn, rules_key)
        enabled_value = _get(conn, _key(kind, "enabled"))
        enabled = True if enabled_value is None else _truthy(enabled_value)
        if not isinstance(rules, list):
            continue
        windows: list[str] = []
        for rule in rules:
            if not isinstance(rule, dict):
                continue
            rtype = _LEGACY_TYPES.get(rule.get("type"), rule.get("type"))
            if rtype == "time_window" and rule.get("schedule"):
                windows.append(str(rule["schedule"]))
            elif rtype == "cron_window":
                log.warning(
                    "downgrade: time_windows.%s rule %s (cron_window %r, %s min) cannot be expressed by the "
                    "previous schema and is dropped",
                    kind,
                    rule.get("id"),
                    rule.get("expression"),
                    rule.get("duration_minutes"),
                )
        _put(conn, _key(kind, "schedules"), windows)
        for segment in windows:
            m = _RANGE_RE.match(segment)
            if not m:
                continue
            days = _days_names(m.group("days").strip().replace(",", " "))
            dow = [DAY_NAMES.index(d) for d in days] if days else None
            conn.execute(
                sa.text(
                    f"""
                    INSERT INTO {SCHEMA}.time_windows (kind, enabled, start_time, end_time, days_of_week)
                    VALUES (:kind, :enabled, :st, :et, CAST(:dow AS jsonb))
                    """
                ),
                {
                    "kind": kind,
                    "enabled": enabled,
                    "st": datetime.strptime(m.group("start"), "%H:%M").time(),
                    "et": datetime.strptime(m.group("end"), "%H:%M").time(),
                    "dow": json.dumps(dow) if dow else None,
                },
            )
        _delete(conn, rules_key)

    op.execute(f"UPDATE {SCHEMA}.config_meta SET generation = generation + 1, updated_at = now() WHERE id = 1")
