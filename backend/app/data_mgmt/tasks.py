"""File-based task store shared by the API (creates and reads tasks) and the worker (runs them).

    <backup dir>/.dm/tasks/<task_id>.json    one record per task, replaced atomically
    <backup dir>/.dm/locks/tasks.lock        serialises every modification
    <backup dir>/.dm/worker.json             worker heartbeat (is anyone going to run my task?)

Why files and not database tables: a restore replaces the application schema, and a task record that
vanishes in the middle of the restore it describes is useless (design v1.2, section 3.2).
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import tempfile
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

DM_DIR = ".dm"
TASKS_DIR = "tasks"
LOCKS_DIR = "locks"
TASKS_LOCK = "tasks.lock"
WORKER_FILE = "worker.json"

TASK_ID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")

TYPE_BACKUP = "backup"
TYPE_DELETE = "delete"
TYPE_SEED_EXPORT = "seed_export"
TYPE_RESTORE = "restore"
TYPE_CLEANUP = "cleanup"
TASK_TYPES = (TYPE_BACKUP, TYPE_DELETE, TYPE_SEED_EXPORT, TYPE_RESTORE, TYPE_CLEANUP)

QUEUED = "queued"
RUNNING = "running"
VALIDATING = "validating"
COMPLETED = "completed"
FAILED = "failed"
CANCELLED = "cancelled"
STATUSES = (QUEUED, RUNNING, VALIDATING, COMPLETED, FAILED, CANCELLED)
ACTIVE = frozenset({QUEUED, RUNNING, VALIDATING})
FINISHED = frozenset({COMPLETED, FAILED, CANCELLED})

MAX_QUEUED = 5
DEFAULT_KEEP = 200
WORKER_STALE_SECONDS = 30
MAX_LOG_TAIL = 16 * 1024
MAX_FIELD = 256

_SECRET_PATTERNS = (
    (re.compile(r"(?i)(PGPASSWORD|password|passwd|pwd|token|secret)(\s*[=:]\s*)\S+"), r"\1\2***"),
    (re.compile(r"(?i)(://[^\s:/@]+:)[^\s@]+@"), r"\1***@"),
    (re.compile(r"(?i)(authorization:\s*bearer\s+)\S+"), r"\1***"),
)


class QueueFull(Exception):
    pass


def now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def redact(text: str, secrets: tuple[str, ...] = ()) -> str:
    """Remove credentials from text that may be shown to users (log tails, error summaries)."""
    for value in secrets:
        if value and len(value) >= 4:
            text = text.replace(value, "***")
    for pattern, repl in _SECRET_PATTERNS:
        text = pattern.sub(repl, text)
    return text


def clean_text(value: Any, limit: int = MAX_FIELD) -> str | None:
    if value is None:
        return None
    return "".join(ch for ch in str(value) if ch >= " " and ch != "\x7f")[:limit]


def dm_dir(backup_dir: Path) -> Path:
    return backup_dir / DM_DIR


@contextmanager
def policy_lock(backup_dir: Path) -> Iterator[None]:
    """Serialise read-modify-write of policy.json between the API (PUT /policy) and the worker (run-time fields)."""
    locks = dm_dir(backup_dir) / LOCKS_DIR
    locks.mkdir(parents=True, exist_ok=True)
    fd = os.open(locks / "policy.lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


# ---- worker heartbeat -----------------------------------------------------------------------------------
def write_worker_heartbeat(backup_dir: Path, info: dict[str, Any]) -> None:
    d = dm_dir(backup_dir)
    d.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".worker-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump({**info, "heartbeat_at": now_iso()}, fh)
        os.replace(tmp, d / WORKER_FILE)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise



def worker_status(backup_dir: Path, now: datetime | None = None) -> dict[str, Any]:
    """{"alive": bool, "last_seen": iso|None, "worker_id": str|None, "version": str|None}."""
    try:
        doc = json.loads((dm_dir(backup_dir) / WORKER_FILE).read_text(encoding="utf-8"))
        seen = datetime.strptime(doc["heartbeat_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    except (OSError, ValueError, KeyError, TypeError):
        return {"alive": False, "last_seen": None, "worker_id": None, "version": None}
    age = ((now or datetime.now(UTC)) - seen).total_seconds()
    return {
        "alive": age <= WORKER_STALE_SECONDS,
        "last_seen": doc["heartbeat_at"],
        "worker_id": clean_text(doc.get("worker_id"), 64),
        "version": clean_text(doc.get("version"), 64),
    }


# ---- store ----------------------------------------------------------------------------------------------
class TaskStore:
    def __init__(self, backup_dir: Path | str) -> None:
        self.backup_dir = Path(backup_dir)

    @property
    def directory(self) -> Path:
        return dm_dir(self.backup_dir) / TASKS_DIR

    def _path(self, task_id: str) -> Path | None:
        return self.directory / f"{task_id}.json" if TASK_ID_RE.fullmatch(task_id or "") else None

    @contextmanager
    def _locked(self) -> Iterator[None]:
        locks = dm_dir(self.backup_dir) / LOCKS_DIR
        locks.mkdir(parents=True, exist_ok=True)
        fd = os.open(locks / TASKS_LOCK, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def _write(self, task: dict[str, Any]) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.directory, prefix=".task-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(task, fh, indent=2)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, self.directory / f"{task['task_id']}.json")
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # ---- reads (no lock: files are replaced atomically) ---------------------------------------------
    def get(self, task_id: str) -> dict[str, Any] | None:
        path = self._path(task_id)
        if path is None:
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def all(self) -> list[dict[str, Any]]:
        try:
            names = os.listdir(self.directory)
        except OSError:
            return []
        out = []
        for name in names:
            if name.endswith(".json") and not name.startswith("."):
                task = self.get(name[:-5])
                if task is not None:
                    out.append(task)
        out.sort(key=lambda t: (t.get("created_at") or "", t["task_id"]), reverse=True)
        return out

    def find_by_key(self, key: str) -> dict[str, Any] | None:
        return next((t for t in self.all() if t.get("idempotency_key") == key), None)

    def list(
        self,
        *,
        status: str | None = None,
        type_: str | None = None,
        backup_id: str | None = None,
    ) -> list[dict[str, Any]]:
        tasks = self.all()
        if status:
            tasks = [t for t in tasks if t.get("status") == status]
        if type_:
            tasks = [t for t in tasks if t.get("type") == type_]
        if backup_id:
            tasks = [t for t in tasks if t.get("backup_id") == backup_id]
        return tasks

    # ---- writes (serialised) --------------------------------------------------------------------------
    def create(
        self,
        type_: str,
        *,
        parameters: dict[str, Any],
        requested_by: str,
        idempotency_key: str,
        backup_id: str | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """(task, created). The same idempotency key returns the existing task instead of a second one."""
        with self._locked():
            for existing in self.all():
                if existing.get("idempotency_key") == idempotency_key:
                    return existing, False
            if sum(1 for t in self.all() if t.get("status") == QUEUED) >= MAX_QUEUED:
                raise QueueFull
            task = {
                "task_id": str(uuid.uuid4()),
                "type": type_,
                "status": QUEUED,
                "stage": "queued",
                "progress": None,
                "created_at": now_iso(),
                "started_at": None,
                "finished_at": None,
                "requested_by": clean_text(requested_by, 64),
                "parameters": parameters,
                "backup_id": backup_id,
                "error_code": None,
                "error_summary": None,
                "log_tail": "",
                "worker_id": None,
                "heartbeat_at": None,
                "idempotency_key": idempotency_key,
                "cancel_requested": False,
            }
            self._write(task)
            return task, True

    def update(
        self, task_id: str, change: Callable[[dict[str, Any]], None]
    ) -> dict[str, Any] | None:
        """Read-modify-write one task; `change` may raise to abort. None if the task does not exist."""
        with self._locked():
            task = self.get(task_id)
            if task is None:
                return None
            change(task)
            self._write(task)
            return task

    def claim_next(self, worker_id: str) -> dict[str, Any] | None:
        """Oldest queued task -> running. Cancelled-while-queued tasks are finished here, never started."""
        with self._locked():
            queued = sorted(
                (t for t in self.all() if t.get("status") == QUEUED),
                key=lambda t: (t.get("created_at") or "", t["task_id"]),
            )
            for task in queued:
                if task.get("cancel_requested"):
                    task.update(status=CANCELLED, stage="cancelled", finished_at=now_iso())
                    self._write(task)
                    continue
                task.update(
                    status=RUNNING,
                    stage="starting",
                    started_at=now_iso(),
                    worker_id=worker_id,
                    heartbeat_at=now_iso(),
                )
                self._write(task)
                return task
            return None

    def request_cancel(self, task_id: str) -> tuple[dict[str, Any] | None, bool]:
        """(task, accepted). Only a queued task can be cancelled; a running one has no safe stopping point."""
        accepted = False

        def change(task: dict[str, Any]) -> None:
            nonlocal accepted
            if task.get("status") == QUEUED:
                task["cancel_requested"] = True
                task.update(status=CANCELLED, stage="cancelled", finished_at=now_iso())
                accepted = True

        return self.update(task_id, change), accepted

    def prune(self, keep: int = DEFAULT_KEEP) -> int:
        """Delete the oldest finished tasks beyond `keep`. Active tasks are never removed."""
        with self._locked():
            finished = [t for t in self.all() if t.get("status") in FINISHED]
            removed = 0
            for task in finished[keep:]:
                path = self._path(task["task_id"])
                if path is not None:
                    try:
                        path.unlink()
                        removed += 1
                    except OSError:
                        pass
            return removed

    def count_finished_older_than(self, retain_days: int) -> int:
        """How many finished tasks are older than retain_days (0 => 0)."""
        if retain_days <= 0:
            return 0
        cutoff = datetime.now(UTC).timestamp() - retain_days * 86400
        n = 0
        for t in self.all():
            if t.get("status") not in FINISHED:
                continue
            raw = t.get("finished_at") or t.get("created_at")
            if not raw:
                continue
            try:
                epoch = datetime.fromisoformat(str(raw).replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
            if epoch < cutoff:
                n += 1
        return n

    def prune_finished_older_than(self, retain_days: int) -> int:
        """Remove finished task files older than retain_days. Returns number removed."""
        if retain_days <= 0:
            return 0
        cutoff = datetime.now(UTC).timestamp() - retain_days * 86400
        removed = 0
        with self._locked():
            for t in list(self.all()):
                if t.get("status") not in FINISHED:
                    continue
                raw = t.get("finished_at") or t.get("created_at")
                if not raw:
                    continue
                try:
                    epoch = datetime.fromisoformat(str(raw).replace("Z", "+00:00")).timestamp()
                except ValueError:
                    continue
                if epoch >= cutoff:
                    continue
                tid = t.get("task_id")
                if not tid:
                    continue
                path = self._path(tid)
                if path is None:
                    continue
                try:
                    path.unlink(missing_ok=True)
                    removed += 1
                except TypeError:
                    try:
                        path.unlink()
                        removed += 1
                    except OSError:
                        pass
                except OSError:
                    pass
        return removed



def public_view(task: dict[str, Any], *, detail: bool) -> dict[str, Any]:
    """What the API returns: no idempotency key; the log tail only on the detail view."""
    out = {
        k: v
        for k, v in task.items()
        if k not in ("idempotency_key", "log_tail", "cancel_requested")
    }
    out["cancellable"] = task.get("status") == QUEUED
    if detail:
        out["log_tail"] = task.get("log_tail", "")
    return out
