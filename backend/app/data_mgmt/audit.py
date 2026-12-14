"""Append-only audit log: one JSON object per line in <backup dir>/.dm/audit.jsonl.

The log lives next to the backups, not in the database: a restore replaces the whole application schema, and
an audit trail that disappears with it would be worthless. Only metadata is recorded - never tokens, backup
contents or connection strings.
"""

from __future__ import annotations

import fcntl
import json
import time
import tempfile
import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.core.logger import get_logger

log = get_logger(__name__)

AUDIT_DIR = ".dm"
AUDIT_FILE = "audit.jsonl"
LOCK_FILE = "audit.lock"
MAX_BYTES = 5 * 1024 * 1024
KEEP_ROTATED = 5
MAX_FIELD = 256
TAIL_BYTES = 512 * 1024


def _clean(value: Any) -> Any:
    if isinstance(value, str):
        return "".join(ch for ch in value if ch >= " " and ch != "\x7f")[:MAX_FIELD]
    if isinstance(value, bool | int | float) or value is None:
        return value
    return _clean(str(value))


def audit_path(backup_dir: Path) -> Path:
    return backup_dir / AUDIT_DIR / AUDIT_FILE


def _rotate(path: Path) -> None:
    if not path.exists() or path.stat().st_size < MAX_BYTES:
        return
    for i in range(KEEP_ROTATED - 1, 0, -1):
        src = path.with_name(f"{AUDIT_FILE}.{i}")
        if src.exists():
            os.replace(src, path.with_name(f"{AUDIT_FILE}.{i + 1}"))
    os.replace(path, path.with_name(f"{AUDIT_FILE}.1"))


def record(
    backup_dir: Path,
    *,
    action: str,
    result: str,
    obj: str | None = None,
    src_ip: str | None = None,
    task_id: str | None = None,
    actor: str = "admin-token",
    detail: dict[str, Any] | None = None,
) -> bool:
    """Append one event. Returns False when it could not be written (callers decide whether that is fatal)."""
    event: dict[str, Any] = {
        "ts": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "actor": _clean(actor),
        "src_ip": _clean(src_ip),
        "action": _clean(action),
        "object": _clean(obj),
        "task_id": _clean(task_id),
        "result": _clean(result),
    }
    if detail:
        event["detail"] = {str(k)[:64]: _clean(v) for k, v in list(detail.items())[:16]}
    line = (json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8")
    path = audit_path(backup_dir)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        # A dedicated lock file: rotation renames audit.jsonl, so the lock must not live on that file.
        lock_fd = os.open(
            path.with_name(LOCK_FILE), os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600
        )
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            _rotate(path)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            try:
                os.write(fd, line)
            finally:
                os.close(fd)
        finally:
            os.close(lock_fd)  # also releases the lock
        return True
    except OSError as exc:
        log.error(
            "audit log not writable (%s): event %s/%s lost", exc.__class__.__name__, action, result
        )
        return False


def _match_event(
    event: dict[str, Any],
    action: str | None,
    result: str | None,
    q: str | None,
) -> bool:
    if action and event.get("action") != action:
        return False
    if result and str(event.get("result") or "") != result:
        return False
    if q:
        hay = " ".join(
            str(event.get(k) or "")
            for k in ("action", "result", "object", "task_id", "src_ip", "detail")
        ).lower()
        if q.lower() not in hay:
            return False
    return True


def read_events(
    backup_dir: Path,
    limit: int = 100,
    offset: int = 0,
    action: str | None = None,
    result: str | None = None,
    q: str | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Newest first. Reads the tail of the live log (and previous file). Returns (page, total_matched)."""
    matched: list[dict[str, Any]] = []
    path = audit_path(backup_dir)
    for candidate in (path, path.with_name(f"{AUDIT_FILE}.1")):
        try:
            size = candidate.stat().st_size
            with open(candidate, "rb") as fh:
                fh.seek(max(0, size - TAIL_BYTES))
                chunk = fh.read()
        except OSError:
            continue
        lines = chunk.decode("utf-8", errors="replace").splitlines()
        if size > TAIL_BYTES:
            lines = lines[1:]  # the first line of a tail read may be cut in half
        for line in reversed(lines):
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict) and _match_event(event, action, result, q):
                matched.append(event)
    total = len(matched)
    start = max(0, int(offset))
    end = start + max(1, int(limit))
    return matched[start:end], total


def _event_epoch(event: dict[str, Any]) -> float | None:
    ts = event.get("ts") or event.get("time") or event.get("created_at")
    if ts is None:
        return None
    try:
        if isinstance(ts, int | float):
            return float(ts)
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def count_old_events(backup_dir: Path, retain_days: int) -> int:
    """How many lines `prune_events` would remove right now (read-only; 0 when retain_days <= 0)."""
    path = audit_path(backup_dir)
    if retain_days <= 0 or not path.is_file():
        return 0
    cutoff = time.time() - retain_days * 86400
    old = 0
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                try:
                    event = json.loads(raw)
                except ValueError:
                    continue
                epoch = _event_epoch(event) if isinstance(event, dict) else None
                if epoch is not None and epoch < cutoff:
                    old += 1
    except OSError:
        return 0
    return old


def prune_events(backup_dir: Path, retain_days: int) -> int:
    """Drop audit lines older than `retain_days` from the live log. Returns the number of lines removed.

    retain_days <= 0 means do nothing. The whole read-rewrite-replace runs under the same lock `record()` takes, so an
    event appended meanwhile is never lost, and the file is not rewritten at all when nothing is old enough. Lines that
    cannot be parsed or carry no usable timestamp are kept (never destroy evidence by accident). Rotated `.N` files age
    out by rotation.
    """
    path = audit_path(backup_dir)
    if retain_days <= 0 or not path.is_file():
        return 0
    cutoff = time.time() - retain_days * 86400
    try:
        lock_fd = os.open(path.with_name(LOCK_FILE), os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    except OSError:
        return 0
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        kept: list[str] = []
        dropped = 0
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    line = raw.rstrip("\n")
                    if not line.strip():
                        continue
                    try:
                        event = json.loads(line)
                        epoch = _event_epoch(event) if isinstance(event, dict) else None
                    except ValueError:
                        epoch = None
                    if epoch is not None and epoch < cutoff:
                        dropped += 1
                    else:
                        kept.append(line)
        except OSError:
            return 0
        if dropped == 0:
            return 0
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".audit-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                for line in kept:
                    fh.write(line + "\n")
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return dropped
    finally:
        os.close(lock_fd)  # also releases the lock


def is_writable(backup_dir: Path) -> bool:
    d = backup_dir / AUDIT_DIR
    return d.is_dir() and os.access(d, os.W_OK)
