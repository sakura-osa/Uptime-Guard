"""Backup / cleanup schedule and retention policy. Stored as <backup_dir>/.dm/policy.json (version 2).

Both jobs are Cron Triggers (design 4.5 / 16): the expression only says WHEN to enqueue a task. Saved configuration
and run-time bookkeeping live in separate sections so an API save never overwrites what the worker recorded.

The policy stays in this file, not in the database: a restore replaces the whole schema, and the worker must keep
working while the database is unavailable.
"""

from __future__ import annotations

import copy
import json
import os
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from app.core import schedule_rules as sr
from app.data_mgmt import audit, catalog, tasks

POLICY_FILE = "policy.json"
POLICY_VERSION = 2
JOBS = ("backup", "cleanup")
RECOMMENDED_MIN_INTERVAL_MINUTES = 60  # below this a backup schedule is "high frequency" (warning only)
_TS = "%Y-%m-%dT%H:%M:%SZ"

DEFAULT_POLICY: dict[str, Any] = {
    "version": POLICY_VERSION,
    "backup": {
        "enabled": False,
        "cron": "0 2 * * *",
        "quiesce": False,
        "include_seed": True,
        "misfire_grace_minutes": 120,
        "max_failures": 3,
    },
    "cleanup": {
        "enabled": False,  # design: enable only after a release cycle of scheduled backups
        "cron": "30 3 * * *",
        "misfire_grace_minutes": 720,
    },
    "retention": {
        "keep_last": 7,
        "keep_days": 30,
        "max_total_bytes": None,  # null = no size cap
    },
    "ops_log_retain_days": 90,  # trimmed by cleanup; 0 = keep everything
    "timeout_seconds": 3600,
    "migration_note": None,  # set when a version-1 policy could not be converted exactly; cleared by the next save
    "runtime": {
        "backup": {
            "last_trigger_at": None,  # newest trigger instant that was HANDLED (enqueued or skipped)
            "last_run_at": None,
            "last_success_at": None,
            "last_error": None,
            "consecutive_failures": 0,
            "min_gap_minutes": None,
            "last_duration_seconds": None,
            # last time missed triggers were merged into one enqueue (Overview: triggers_coalesced)
            "last_coalesced_at": None,
            "last_coalesced_missed": None,
            "last_coalesced_reason": None,
        },
        "cleanup": {
            "last_trigger_at": None,
            "last_run_at": None,
            "last_error": None,
            "min_gap_minutes": None,
            "last_duration_seconds": None,
            "last_coalesced_at": None,
            "last_coalesced_missed": None,
            "last_coalesced_reason": None,
        },
    },
}

# Version 1 ("every N hours since the last run") -> a fixed Cron time. The old rule had no fixed time of day, so the
# conversion picks representative times; anything else becomes daily 02:00 and is reported through `migration_note`.
_V1_INTERVAL_TO_CRON = {
    1: "0 * * * *",
    2: "0 */2 * * *",
    3: "0 */3 * * *",
    4: "0 */4 * * *",
    6: "0 */6 * * *",
    8: "0 */8 * * *",
    12: "0 */12 * * *",
    24: "0 2 * * *",
    168: "0 2 * * 0",
}


def policy_path(backup_dir: Path) -> Path:
    return tasks.dm_dir(backup_dir) / POLICY_FILE


def _int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(hi, int(value)))
    except (TypeError, ValueError):
        return default


def _cron(value: Any, default: str) -> str:
    """A stored expression is kept when it is valid; the min-interval floor is enforced when saving, not when reading
    (an operator raising the floor must not break an existing schedule)."""
    try:
        return sr.validate_cron_expression(str(value), min_interval=1)
    except (sr.ScheduleRuleError, ValueError):
        return default


def _from_v1(raw: dict[str, Any]) -> dict[str, Any]:
    """Translate a version-1 policy (interval_hours / auto_cleanup / timezone / window) into version-2 shape."""
    out = copy.deepcopy(DEFAULT_POLICY)
    hours = _int(raw.get("interval_hours"), 24, 1, 24 * 30)
    cron = _V1_INTERVAL_TO_CRON.get(hours)
    if cron is None:
        cron = _V1_INTERVAL_TO_CRON[24]
        out["migration_note"] = f"interval_hours={hours}"
    out["backup"].update(
        enabled=bool(raw.get("enabled")),
        cron=cron,
        quiesce=bool(raw.get("quiesce")),
        include_seed=bool(raw.get("include_seed", True)),
        max_failures=_int(raw.get("max_failures"), 3, 0, 10),
    )
    out["cleanup"]["enabled"] = bool(raw.get("auto_cleanup"))
    for key in ("retention", "ops_log_retain_days", "timeout_seconds"):
        if key in raw:
            out[key] = raw[key]
    rt = out["runtime"]["backup"]
    # The last run becomes the last handled trigger, so the upgrade does not cause an immediate extra backup.
    rt["last_trigger_at"] = raw.get("last_run_at")
    for key in ("last_run_at", "last_success_at", "last_error"):
        rt[key] = raw.get(key)
    rt["consecutive_failures"] = _int(raw.get("consecutive_failures"), 0, 0, 10**6)
    return out


def _clamp_policy(raw: dict[str, Any]) -> dict[str, Any]:
    if int(raw.get("version") or 1) < 2:
        raw = _from_v1(raw)
    out = copy.deepcopy(DEFAULT_POLICY)
    d = DEFAULT_POLICY

    b = raw.get("backup") if isinstance(raw.get("backup"), dict) else {}
    out["backup"] = {
        "enabled": bool(b.get("enabled", d["backup"]["enabled"])),
        "cron": _cron(b.get("cron"), d["backup"]["cron"]),
        "quiesce": bool(b.get("quiesce", d["backup"]["quiesce"])),
        "include_seed": bool(b.get("include_seed", d["backup"]["include_seed"])),
        "misfire_grace_minutes": _int(b.get("misfire_grace_minutes"), d["backup"]["misfire_grace_minutes"], 0, 10080),
        "max_failures": _int(b.get("max_failures"), d["backup"]["max_failures"], 0, 10),
    }
    c = raw.get("cleanup") if isinstance(raw.get("cleanup"), dict) else {}
    out["cleanup"] = {
        "enabled": bool(c.get("enabled", d["cleanup"]["enabled"])),
        "cron": _cron(c.get("cron"), d["cleanup"]["cron"]),
        "misfire_grace_minutes": _int(c.get("misfire_grace_minutes"), d["cleanup"]["misfire_grace_minutes"], 0, 10080),
    }

    ret = dict(d["retention"])
    if isinstance(raw.get("retention"), dict):
        ret.update({k: raw["retention"].get(k, ret[k]) for k in ret})
    max_bytes = ret.get("max_total_bytes")
    try:
        max_bytes = int(max_bytes) if max_bytes is not None else None
    except (TypeError, ValueError):
        max_bytes = None
    out["retention"] = {
        "keep_last": _int(ret.get("keep_last"), 7, 1, 365),
        "keep_days": _int(ret.get("keep_days"), 30, 1, 3650),
        "max_total_bytes": max_bytes if max_bytes and max_bytes > 0 else None,
    }
    out["ops_log_retain_days"] = _int(raw.get("ops_log_retain_days"), 90, 0, 3650)
    out["timeout_seconds"] = _int(raw.get("timeout_seconds"), 3600, 60, 24 * 3600)
    note = raw.get("migration_note")
    out["migration_note"] = str(note)[:64] if note else None

    rt_in = raw.get("runtime") if isinstance(raw.get("runtime"), dict) else {}
    for job in JOBS:
        src = rt_in.get(job) if isinstance(rt_in.get(job), dict) else {}
        dst = out["runtime"][job]
        for key in dst:
            dst[key] = src.get(key, dst[key])
        for key in ("last_trigger_at", "last_run_at", "last_success_at", "last_error"):
            if key in dst and dst[key] is not None:
                dst[key] = str(dst[key])[:64]
        if "consecutive_failures" in dst:
            dst["consecutive_failures"] = _int(dst["consecutive_failures"], 0, 0, 10**6)
        gap = dst.get("min_gap_minutes")
        dst["min_gap_minutes"] = (_int(gap, 0, 0, 10**7) or None) if gap is not None else None
        took = dst.get("last_duration_seconds")  # 0 is a valid duration (a very fast run)
        dst["last_duration_seconds"] = _int(took, 0, 0, 10**9) if took is not None else None
        coal_at = dst.get("last_coalesced_at")
        dst["last_coalesced_at"] = str(coal_at)[:64] if coal_at else None
        coal_n = dst.get("last_coalesced_missed")
        dst["last_coalesced_missed"] = _int(coal_n, 0, 0, 10**9) if coal_n is not None else None
        if dst.get("last_coalesced_missed") == 0:
            dst["last_coalesced_missed"] = None
        reason = dst.get("last_coalesced_reason")
        dst["last_coalesced_reason"] = str(reason)[:64] if reason else None
    return out


def load_policy(backup_dir: Path) -> dict[str, Any]:
    path = policy_path(backup_dir)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return copy.deepcopy(DEFAULT_POLICY)
        return _clamp_policy(raw)
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return copy.deepcopy(DEFAULT_POLICY)


def save_policy(backup_dir: Path, policy: dict[str, Any]) -> dict[str, Any]:
    cleaned = _clamp_policy(policy)
    d = tasks.dm_dir(backup_dir)
    d.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".policy-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(cleaned, fh, indent=2, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, policy_path(backup_dir))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return cleaned


# ---- editing (API) -------------------------------------------------------------------------------------------------
def apply_patch(
    current: dict[str, Any],
    patch: dict[str, Any],
    *,
    min_interval: int,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Apply an API edit to ``current`` and return the new policy (not saved).

    Validates each job's cron against the shared rules and ``min_interval`` (raises sr.ScheduleRuleError with the job
    name in ``extra``), records the smallest trigger gap for the overrun log, re-arms a paused backup, and - when a job
    is switched on or its expression changes - starts it from "now": past triggers are never made up.
    """
    now = now or datetime.now(UTC)
    new = copy.deepcopy(current)
    for key in ("retention", "ops_log_retain_days", "timeout_seconds"):
        if key in patch:
            new[key] = {**new[key], **patch[key]} if isinstance(patch[key], dict) else patch[key]
    for job in JOBS:
        if not isinstance(patch.get(job), dict):
            continue
        before = current[job]
        new[job] = {**before, **patch[job]}
        if "cron" in patch[job] or (new[job].get("enabled") and not before.get("enabled")):
            try:
                new[job]["cron"] = sr.validate_cron_expression(str(new[job]["cron"]), min_interval=min_interval)
            except sr.ScheduleRuleError as exc:
                exc.extra = {**(exc.extra or {}), "job": job}
                raise
        if new[job].get("enabled") != before.get("enabled") or new[job].get("cron") != before.get("cron"):
            new["runtime"][job]["last_trigger_at"] = now.strftime(_TS)
            new["runtime"][job]["min_gap_minutes"] = sr.min_gap_minutes(new[job]["cron"])
    new["runtime"]["backup"]["consecutive_failures"] = 0  # saving the policy re-arms a paused backup
    new["migration_note"] = None
    return _clamp_policy(new)


# ---- run-time bookkeeping (worker) ---------------------------------------------------------------------------------
_RUNTIME_FIELDS = {
    "backup": (
        "last_trigger_at", "last_run_at", "last_success_at", "last_error", "consecutive_failures",
        "min_gap_minutes", "last_duration_seconds",
        "last_coalesced_at", "last_coalesced_missed", "last_coalesced_reason",
    ),
    "cleanup": (
        "last_trigger_at", "last_run_at", "last_error", "min_gap_minutes", "last_duration_seconds",
        "last_coalesced_at", "last_coalesced_missed", "last_coalesced_reason",
    ),
}


def update_runtime(backup_dir: Path, job: str, **fields: Any) -> dict[str, Any]:
    """Set run-time fields of one job on the CURRENT policy file (reloaded just now, so a concurrent edit through the
    API is not overwritten with a stale copy)."""
    if job not in JOBS:
        raise ValueError(f"unknown job {job!r}")
    unknown = set(fields) - set(_RUNTIME_FIELDS[job])
    if unknown:
        raise ValueError(f"not run-time fields of {job}: {sorted(unknown)}")
    with tasks.policy_lock(backup_dir):
        current = load_policy(backup_dir)
        current["runtime"][job].update(fields)
        return save_policy(backup_dir, current)


def record_scheduled_result(backup_dir: Path, *, ok: bool, error: str | None = None) -> dict[str, Any]:
    """Outcome of a scheduled backup: success clears the failure streak, a failure extends it."""
    with tasks.policy_lock(backup_dir):
        current = load_policy(backup_dir)
        rt = current["runtime"]["backup"]
        if ok:
            rt.update(last_success_at=tasks.now_iso(), last_error=None, consecutive_failures=0)
        else:
            rt.update(
                last_error=(error or "unknown")[:64],
                consecutive_failures=int(rt.get("consecutive_failures") or 0) + 1,
            )
        return save_policy(backup_dir, current)


def schedule_paused(policy: dict[str, Any]) -> bool:
    """True once `max_failures` scheduled backups failed in a row (0 = never pause). Saving the policy re-arms it."""
    limit = int(policy["backup"].get("max_failures") or 0)
    return limit > 0 and int(policy["runtime"]["backup"].get("consecutive_failures") or 0) >= limit


# ---- triggers ------------------------------------------------------------------------------------------------------
def _parse_ts(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.strptime(str(value), _TS).replace(tzinfo=UTC)
    except ValueError:
        return None


def job_active(policy: dict[str, Any], job: str) -> bool:
    if not policy[job].get("enabled"):
        return False
    return not (job == "backup" and schedule_paused(policy))


def next_trigger_at(policy: dict[str, Any], job: str, now: datetime | None = None) -> str | None:
    """ISO time (UTC) of the next trigger of a job, or None when it is off or paused."""
    if not job_active(policy, job):
        return None
    nxt = sr.next_trigger(policy[job]["cron"], now or datetime.now(UTC))
    return None if nxt is None else nxt.astimezone(UTC).strftime(_TS)


def due_trigger(policy: dict[str, Any], job: str, now: datetime) -> dict[str, Any] | None:
    """What the scheduler tick has to do for a job right now (design 16.4), or None.

    Triggers after ``last_trigger_at`` and not later than ``now`` are due. Several missed ones are COALESCED into the
    latest. If that latest one is older than ``misfire_grace_minutes`` it is skipped (the caller records the skip and
    still advances ``last_trigger_at``). A job that never had a handled trigger starts from "now" (no back-filling):
    ``baseline`` is returned so the caller stores it.
    """
    if not job_active(policy, job):
        return None
    last = _parse_ts(policy["runtime"][job].get("last_trigger_at"))
    if last is None:
        return {"baseline": now.astimezone(UTC), "trigger": None}
    due = sr.triggers_between(policy[job]["cron"], last, now)
    if not due:
        return None
    latest = due[-1]
    lag = now - latest
    grace = timedelta(minutes=int(policy[job].get("misfire_grace_minutes") or 0))
    return {
        "trigger": latest,
        "missed": len(due) - 1,  # earlier triggers merged into this one
        "lag_seconds": int(lag.total_seconds()),
        "skipped": lag > grace,
        "key": f"sched-{job}-{latest.astimezone(UTC):%Y%m%dT%H%M}",
    }


def _parse_created(value: str | None) -> datetime | None:
    """Accept ISO and compact UTC timestamps used in manifests."""
    if not value:
        return None
    raw = str(value).strip()
    for candidate in (raw, raw.replace("Z", "+00:00")):
        try:
            dt = datetime.fromisoformat(candidate.replace("Z", "+00:00") if candidate.endswith("Z") else candidate)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            return dt.astimezone(UTC)
        except ValueError:
            pass
    for fmt in ("%Y%m%dT%H%M%SZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(raw, fmt).replace(tzinfo=UTC)
        except ValueError:
            continue
    return None


def retention_preview(backup_dir: Path, policy: dict[str, Any] | None = None) -> dict[str, Any]:

    """List backup ids that would be deleted under the current retention rules (never executes)."""
    pol = policy or load_policy(backup_dir)
    ret = pol.get("retention") or DEFAULT_POLICY["retention"]
    keep_last = int(ret.get("keep_last") or 7)
    keep_days = int(ret.get("keep_days") or 30)
    max_bytes = ret.get("max_total_bytes")

    backups = [b for b in catalog.list_backups(backup_dir) if b.status == "completed"]
    # newest first (list_backups already sorts by created desc typically)
    backups = sorted(backups, key=lambda b: b.created_at or "", reverse=True)

    protected: set[str] = set()
    if backups:
        protected.add(backups[0].backup_id)  # latest completed always protected
    cutoff = datetime.now(UTC) - timedelta(days=7)
    for b in backups:
        if b.trigger == "pre-restore":
            # protect pre-restore for at least 7 days
            created = _parse_created(b.created_at)
            if created is None or created >= cutoff:
                protected.add(b.backup_id)

    # referenced by active tasks
    for t in tasks.TaskStore(backup_dir).list():
        if t.get("status") in tasks.ACTIVE and t.get("backup_id"):
            protected.add(str(t["backup_id"]))

    candidates = [b for b in backups if b.backup_id not in protected]
    keep_by_count = set(b.backup_id for b in backups[:keep_last])
    day_cutoff = datetime.now(UTC) - timedelta(days=keep_days)
    keep_by_age: set[str] = set()
    for b in backups:
        created = _parse_created(b.created_at)
        if created is None:
            # Unknown age: keep (never delete by accident)
            keep_by_age.add(b.backup_id)
            continue
        if created >= day_cutoff:
            keep_by_age.add(b.backup_id)

    to_delete = [
        b for b in candidates if b.backup_id not in keep_by_count and b.backup_id not in keep_by_age
    ]

    # size cap: delete oldest among remaining until under cap
    if max_bytes:
        remaining = [b for b in backups if b.backup_id not in {x.backup_id for x in to_delete}]
        total = sum(b.size_bytes or 0 for b in remaining)
        # walk oldest first among non-protected non-already-deleted
        oldest = sorted(
            [b for b in remaining if b.backup_id not in protected],
            key=lambda b: b.created_at or "",
        )
        for b in oldest:
            if total <= int(max_bytes):
                break
            if b.backup_id in keep_by_count and len(keep_by_count) <= keep_last:
                # still allow size pressure to remove beyond keep_last if over cap — but never latest
                if b.backup_id == backups[0].backup_id:
                    continue
            to_delete.append(b)
            total -= b.size_bytes or 0

    # unique preserve order
    seen: set[str] = set()
    delete_list = []
    for b in to_delete:
        if b.backup_id in seen:
            continue
        seen.add(b.backup_id)
        delete_list.append(
            {
                "backup_id": b.backup_id,
                "created_at": b.created_at,
                "size_bytes": b.size_bytes,
                "trigger": b.trigger,
            }
        )

    # Standalone seeds: same OR rules (last N + last N days). Attached seeds follow their backup.
    seed_delete: list[dict[str, Any]] = []
    try:
        seeds = [
            s
            for s in catalog.list_seeds(backup_dir)
            if s.get("source") == "standalone"
        ]
        seeds = sorted(seeds, key=lambda s: s.get("created_at") or "", reverse=True)
        seed_keep_count = {s["seed_id"] for s in seeds[:keep_last]}
        seed_keep_age: set[str] = set()
        for s in seeds:
            created = _parse_created(s.get("created_at"))
            if created is None or created >= day_cutoff:
                seed_keep_age.add(s["seed_id"])
        for s in seeds:
            sid = s["seed_id"]
            if sid in seed_keep_count or sid in seed_keep_age:
                continue
            seed_delete.append(
                {
                    "seed_id": sid,
                    "created_at": s.get("created_at"),
                    "size_bytes": s.get("size_bytes") or 0,
                }
            )
    except OSError:
        seed_delete = []

    ops_days = int(pol.get("ops_log_retain_days") or 0)
    return {
        "policy": pol,
        "protected_count": len(protected),
        "candidate_count": len(candidates),
        "would_delete": delete_list,
        "would_delete_count": len(delete_list),
        "would_free_bytes": sum(x["size_bytes"] or 0 for x in delete_list),
        "would_delete_seeds": seed_delete,
        "would_delete_seed_count": len(seed_delete),
        "ops_log_retain_days": ops_days,
        "would_prune_log_lines": audit.count_old_events(backup_dir, ops_days),
        "would_prune_tasks": tasks.TaskStore(backup_dir).count_finished_older_than(ops_days),
    }
