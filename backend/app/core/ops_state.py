"""Operational state shared between the API, the data-management worker and the CLI tools.

State lives in a small JSON file next to the backups (<DATA_MGMT_BACKUP_DIR>/.dm/state.json), NOT in the
database: a restore replaces the whole application schema, and the state that coordinates the restore must
survive it (design v1.2, sections 3.2 and 6).

Two independent switches (never mixed up):
  * forced_maintenance - behave as if a Maintenance window were open: no probes, no alerts.
  * write_lock         - refuse API writes, pause background writers, and do not start them on boot.
plus `restore` (phase of a running restore), which also keeps a restarted app in the read-only shell.

Readers cache the file (re-checked at most once per second) and treat a missing file or directory as "no
state", so an installation without the data-management mount behaves exactly as before. A file that exists
but cannot be understood is never read as "all clear": the last known good state is kept, and a process that
starts with nothing but an unreadable file stays blocked until an operator fixes it.
"""

from __future__ import annotations

import fcntl
import json
import os
import tempfile
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.core.env_provider import get_env_provider
from app.core.logger import get_logger

log = get_logger(__name__)

STATE_DIR = ".dm"
STATE_FILE = "state.json"
STATE_LOCK = "state.lock"
STATE_VERSION = 1
CACHE_TTL_SECONDS = 1.0
MAX_STATE_BYTES = 64 * 1024
MAX_FIELD = 256

# A restore in one of these phases means the database may be half-replaced: keep the app out of it.
BLOCKING_PHASES = frozenset({"restore_started", "post_restore_validation", "recovery_required"})

REASON_MANUAL = "manual"


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _text(value: Any) -> str | None:
    if value is None:
        return None
    return "".join(ch for ch in str(value) if ch >= " " and ch != "\x7f")[:MAX_FIELD]


def _flag(value: Any) -> dict[str, Any] | None:
    """A switch is an object (reason, set_by, since, task_id, note) or null; anything else is dropped."""
    if not isinstance(value, dict):
        return None
    return {
        "reason": _text(value.get("reason")) or "unknown",
        "set_by": _text(value.get("set_by")) or "unknown",
        "since": _text(value.get("since")),
        "task_id": _text(value.get("task_id")),
        "note": _text(value.get("note")),
    }


def normalise(raw: Any) -> dict[str, Any]:
    """The state document with only the fields and shapes this version understands."""
    raw = raw if isinstance(raw, dict) else {}
    restore = raw.get("restore")
    if isinstance(restore, dict) and restore.get("phase"):
        restore = {
            "task_id": _text(restore.get("task_id")),
            "phase": _text(restore.get("phase")),
            "backup_id": _text(restore.get("backup_id")),
        }
    else:
        restore = None
    restart = raw.get("restart_requested")
    return {
        "version": STATE_VERSION,
        "forced_maintenance": _flag(raw.get("forced_maintenance")),
        "write_lock": _flag(raw.get("write_lock")),
        "restore": restore,
        "restart_requested": (
            {
                "at": _text(restart.get("at")),
                "reason": _text(restart.get("reason")),
                "task_id": _text(restart.get("task_id")),
                "set_by": _text(restart.get("set_by")),
            }
            if isinstance(restart, dict)
            else None
        ),
    }


# Reported when state.json exists but cannot be read and nothing better is known.
_UNREADABLE = normalise(
    {
        "forced_maintenance": {"reason": "state_file_unreadable", "set_by": "system"},
        "write_lock": {"reason": "state_file_unreadable", "set_by": "system"},
        "restore": {"phase": "recovery_required"},
    }
)


class OpsState:
    """Reader/writer for one state directory (normally <backup dir>/.dm)."""

    def __init__(self, backup_dir: Path | str) -> None:
        self.backup_dir = Path(backup_dir)
        self._lock = threading.Lock()
        self._cached: dict[str, Any] | None = None
        self._cached_sig: tuple[int, int] | None = None
        self._checked_at = float("-inf")  # never checked (monotonic() may be tiny right after boot)
        self._warned_unreadable = False

    # ---- paths -------------------------------------------------------------------------------------
    @property
    def directory(self) -> Path:
        return self.backup_dir / STATE_DIR

    @property
    def path(self) -> Path:
        return self.directory / STATE_FILE

    # ---- reading -----------------------------------------------------------------------------------
    def invalidate(self) -> None:
        with self._lock:
            self._checked_at = float("-inf")
            self._cached_sig = None

    def snapshot(self) -> dict[str, Any]:
        """Current state (cached for at most CACHE_TTL_SECONDS)."""
        now = time.monotonic()
        with self._lock:
            if self._cached is not None and now - self._checked_at < CACHE_TTL_SECONDS:
                return self._cached
            self._checked_at = now
            try:
                st = self.path.stat()
            except FileNotFoundError:
                self._cached, self._cached_sig = normalise({}), None
                self._warned_unreadable = False
                return self._cached
            except OSError as exc:
                return self._keep_last_known(f"cannot stat state file: {exc.__class__.__name__}")
            sig = (st.st_mtime_ns, st.st_size)
            if self._cached is not None and sig == self._cached_sig:
                return self._cached
            try:
                if st.st_size > MAX_STATE_BYTES:
                    raise ValueError("state file too large")
                doc = json.loads(self.path.read_text(encoding="utf-8"))
                if not isinstance(doc, dict):
                    raise TypeError("state file is not a JSON object")
            except (OSError, ValueError, TypeError) as exc:
                return self._keep_last_known(f"state file unreadable: {exc}")
            self._cached, self._cached_sig = normalise(doc), sig
            self._warned_unreadable = False
            return self._cached

    def _keep_last_known(self, why: str) -> dict[str, Any]:
        if not self._warned_unreadable:
            log.error(
                "%s (%s). Switches stay as last known; fix or remove the file to recover.",
                why,
                self.path,
            )
            self._warned_unreadable = True
        if self._cached is None:
            self._cached = _UNREADABLE  # nothing known: stay blocked rather than guess "all clear"
        return self._cached

    # ---- derived answers ---------------------------------------------------------------------------
    def forced_maintenance_active(self) -> bool:
        return self.snapshot()["forced_maintenance"] is not None

    def write_lock_active(self) -> bool:
        return self.snapshot()["write_lock"] is not None

    def boot_blocked(self) -> bool:
        s = self.snapshot()
        return s["write_lock"] is not None or bool(
            s["restore"] and s["restore"]["phase"] in BLOCKING_PHASES
        )

    # ---- writing -----------------------------------------------------------------------------------
    def mutate(self, change: Callable[[dict[str, Any]], None]) -> dict[str, Any]:
        """Read-modify-write under an exclusive lock; the file is replaced atomically.

        `change` edits the normalised document in place and may raise to abort (nothing is written).
        Raises OSError when the state directory is not writable.
        """
        self.directory.mkdir(parents=True, exist_ok=True)
        lock_fd = os.open(
            self.directory / STATE_LOCK, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600
        )
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            try:
                current = normalise(json.loads(self.path.read_text(encoding="utf-8")))
            except FileNotFoundError:
                current = normalise({})
            except (OSError, ValueError) as exc:
                # Never overwrite a file we cannot read: it may hold a restore lock.
                raise OSError(f"refusing to overwrite an unreadable state file: {exc}") from exc
            change(current)
            current = normalise(current)
            fd, tmp = tempfile.mkstemp(dir=self.directory, prefix=".state-", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(current, fh, indent=2)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, self.path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
        finally:
            os.close(lock_fd)
        self.invalidate()
        return current


def make_flag(
    reason: str, set_by: str, *, task_id: str | None = None, note: str | None = None
) -> dict:
    return {"reason": reason, "set_by": set_by, "since": _now(), "task_id": task_id, "note": note}


# ---- process-wide default instance (directory from the environment) --------------------------------
_default: OpsState | None = None
_default_lock = threading.Lock()


def default_state() -> OpsState:
    global _default
    with _default_lock:
        if _default is None:
            directory = get_env_provider().get("DATA_MGMT_BACKUP_DIR") or "/backups"
            _default = OpsState(directory)
        return _default


def set_default_state(state: OpsState | None) -> None:
    """Replace (or reset with None) the process-wide instance; used by tests and by the data-mgmt router."""
    global _default
    with _default_lock:
        _default = state


def forced_maintenance_active() -> bool:
    return default_state().forced_maintenance_active()


def write_lock_active() -> bool:
    return default_state().write_lock_active()


def boot_blocked() -> bool:
    return default_state().boot_blocked()
