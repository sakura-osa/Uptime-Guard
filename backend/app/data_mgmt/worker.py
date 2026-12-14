"""dm-worker: runs data-management tasks (manual backups, backup deletion), one at a time.

    python -m app.data_mgmt.worker

It is the only process that creates or deletes backup files. The API only queues tasks (see tasks.py);
the worker claims them, runs the SAME db-migrate.sh the command-line tools use, and records the outcome.

  * one worker at a time (flock on .dm/locks/worker.lock);
  * a heartbeat file tells the API whether anyone will pick a task up;
  * a quiesced backup switches on forced_maintenance + write_lock for its duration and ALWAYS switches
    them off again, also when it fails; after a worker crash the next start does it;
  * no Docker socket, no shell strings: the tool is started with an argument list and a minimal environment.
"""

from __future__ import annotations

import collections
import fcntl
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.core import ops_state
from app.core import schedule_rules as sr
from app.core.env_provider import EnvProvider, get_env_provider
from app.core.logger import get_logger
from app.db.url import DatabaseTarget, resolve_database_target

from . import audit, catalog, tasks
from .tasks import TaskStore

log = get_logger(__name__)

DEFAULT_TOOL = "/opt/tools/db-migrate.sh"
APP_SESSION_NAME = "uptime-guard-app"
WORKER_SESSION_NAME = "uptime-guard-dm-worker"  # never matches the app's name: drain must not kill/count the worker
BEAT_SECONDS = 5.0
KILL_GRACE_SECONDS = 10.0
REASON_BACKUP = "backup"
REASON_RESTORE = "restore"  # reason string on switches owned by a restore task


class TaskFailed(Exception):
    """A task ends as failed with a stable error code (shown to users) and a message (redacted first)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class TaskCancelled(Exception):
    pass


@dataclass(frozen=True)
class WorkerConfig:
    backup_dir: Path
    tool_path: Path
    db: DatabaseTarget
    poll_seconds: float = 2.0
    backup_timeout: float = 3600.0
    quiesce_wait: float = 30.0
    keep_tasks: int = tasks.DEFAULT_KEEP
    umask: str = ""
    app_version: str = ""
    app_commit: str = ""

    @property
    def secrets(self) -> tuple[str, ...]:
        return (self.db.password,)


def load_worker_config(env: EnvProvider | None = None) -> WorkerConfig:
    env = env or get_env_provider()
    from app.core.build_info import resolve_build_info

    info = resolve_build_info(env)
    return WorkerConfig(
        backup_dir=Path(str(env.get("DATA_MGMT_BACKUP_DIR") or "/backups")),
        tool_path=Path(str(env.get("DM_DB_MIGRATE_SH") or DEFAULT_TOOL)),
        db=resolve_database_target(env),
        poll_seconds=max(0.2, env.get_float("DM_WORKER_POLL_SECONDS", 2.0)),
        backup_timeout=max(10.0, env.get_float("DM_BACKUP_TIMEOUT_SECONDS", 3600.0)),
        quiesce_wait=max(1.0, env.get_float("DM_QUIESCE_WAIT_SECONDS", 30.0)),
        keep_tasks=max(20, env.get_int("DM_TASK_RETENTION", tasks.DEFAULT_KEEP)),
        umask=str(env.get("BACKUP_UMASK") or ""),
        app_version=str(info.get("version") or ""),
        app_commit=str(info.get("git_commit") or ""),
    )


class Worker:
    def __init__(
        self,
        cfg: WorkerConfig,
        *,
        store: TaskStore | None = None,
        state: ops_state.OpsState | None = None,
        sleep: Callable[[float], None] | None = None,
    ) -> None:
        self.cfg = cfg
        self.store = store or TaskStore(cfg.backup_dir)
        self.state = state or ops_state.OpsState(cfg.backup_dir)
        self.worker_id = f"{os.uname().nodename}-{os.getpid()}-{uuid.uuid4().hex[:6]}"
        self.stop_event = threading.Event()
        self._lock_fd: int | None = None
        self._last_beat = float("-inf")
        self._current_proc: subprocess.Popen | None = None
        self._backlog_logged: dict[str, float] = {}

    # ---- lifecycle ----------------------------------------------------------------------------------
    def acquire_singleton(self) -> None:
        locks = tasks.dm_dir(self.cfg.backup_dir) / tasks.LOCKS_DIR
        locks.mkdir(parents=True, exist_ok=True)
        fd = os.open(locks / "worker.lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            raise RuntimeError(
                "another dm-worker is already running for this backup directory"
            ) from None
        self._lock_fd = fd

    def beat(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_beat < BEAT_SECONDS:
            return
        self._last_beat = now
        try:
            tasks.write_worker_heartbeat(
                self.cfg.backup_dir,
                {"worker_id": self.worker_id, "pid": os.getpid(), "version": self.cfg.app_version},
            )
        except OSError as exc:
            log.error("cannot write the worker heartbeat: %s", exc)

    def recover(self) -> None:
        """Called once at start, when this is the only worker: clean up after a previous incarnation.

        Tasks that were running belong to a dead worker -> failed(worker_lost). Switches left behind by a
        backup (forced_maintenance / write_lock with reason "backup") are switched off.
        """
        for task in self.store.all():
            if task.get("status") in (tasks.RUNNING, tasks.VALIDATING):
                self._finish(
                    task["task_id"],
                    tasks.FAILED,
                    "worker_lost",
                    "The worker stopped while the task was running.",
                )
                log.warning(
                    "task %s was running when the previous worker died: marked failed",
                    task["task_id"],
                )
        active = {t["task_id"] for t in self.store.all() if t.get("status") in tasks.ACTIVE}

        def clear_orphans(doc: dict[str, Any]) -> None:
            for key in ("forced_maintenance", "write_lock"):
                flag = doc[key]
                if flag and flag["reason"] == REASON_BACKUP and flag.get("task_id") not in active:
                    log.warning(
                        "switching off %s left behind by backup task %s", key, flag.get("task_id")
                    )
                    doc[key] = None

        try:
            self.state.mutate(clear_orphans)
        except OSError as exc:
            log.error("cannot clean up the operational state: %s", exc)

    def run_forever(self) -> None:
        self.recover()
        self._log_schedule_settings()
        last_prune = 0.0
        last_schedule = 0.0
        while not self.stop_event.is_set():
            self.beat()
            if not self.run_once() and not self.stop_event.is_set():
                now_m = time.monotonic()
                if now_m - last_prune > 60:
                    self.store.prune(self.cfg.keep_tasks)
                    last_prune = now_m
                if now_m - last_schedule > 30:
                    try:
                        self._tick_scheduler()
                    except Exception as exc:  # noqa: BLE001 — never die on policy tick
                        log.error("scheduler tick failed: %s", exc)
                    last_schedule = now_m
                self.stop_event.wait(self.cfg.poll_seconds)
        log.info("worker stopped")

    def run_once(self) -> bool:
        """Claim and run at most one task. True if a task was processed."""
        task = self.store.claim_next(self.worker_id)
        if task is None:
            return False
        self.beat(force=True)
        self._execute(task)
        return True

    # ---- task bookkeeping ---------------------------------------------------------------------------
    def _stage(self, task_id: str, stage: str, status: str | None = None) -> None:
        def change(t: dict[str, Any]) -> None:
            t["stage"] = stage
            t["heartbeat_at"] = tasks.now_iso()
            if status:
                t["status"] = status

        self.store.update(task_id, change)

    def _finish(
        self,
        task_id: str,
        status: str,
        error_code: str | None = None,
        summary: str | None = None,
        **extra: Any,
    ) -> None:
        def change(t: dict[str, Any]) -> None:
            t.update(status=status, stage="done" if status == tasks.COMPLETED else t.get("stage"))
            t["finished_at"] = tasks.now_iso()
            t["error_code"] = error_code
            t["error_summary"] = (
                tasks.clean_text(tasks.redact(summary, self.cfg.secrets), 500) if summary else None
            )
            t.update(extra)

        self.store.update(task_id, change)

    def _cancel_requested(self, task_id: str) -> bool:
        task = self.store.get(task_id)
        return bool(task and task.get("cancel_requested"))

    # ---- dispatch -----------------------------------------------------------------------------------
    def _execute(self, task: dict[str, Any]) -> None:
        task_id, kind = task["task_id"], task["type"]
        handlers = {
            tasks.TYPE_BACKUP: self._do_backup,
            tasks.TYPE_DELETE: self._do_delete,
            tasks.TYPE_SEED_EXPORT: self._do_seed_export,
            tasks.TYPE_RESTORE: self._do_restore,
            tasks.TYPE_CLEANUP: self._do_cleanup,
        }
        try:
            handler = handlers.get(kind)
            if handler is None:
                raise TaskFailed("unknown_task_type", f"unsupported task type {kind!r}")
            handler(task)
        except TaskCancelled:
            self._finish(task_id, tasks.CANCELLED)
        except TaskFailed as exc:
            log.error(
                "task %s (%s) failed: %s: %s",
                task_id,
                kind,
                exc.code,
                tasks.redact(exc.message, self.cfg.secrets),
            )
            self._finish(task_id, tasks.FAILED, exc.code, exc.message)
            self._note_scheduled_result(task, ok=False, error=exc.code)
        except Exception as exc:  # a bug must end the task, not the worker
            log.exception("task %s (%s) crashed", task_id, kind)
            self._finish(
                task_id, tasks.FAILED, "internal_error", f"{exc.__class__.__name__}: {exc}"
            )
            self._note_scheduled_result(task, ok=False, error="internal_error")

    def _note_scheduled_result(self, task: dict[str, Any], *, ok: bool, error: str | None = None) -> None:
        """Bookkeeping and logs for the end of a SCHEDULED backup or cleanup (design 16.4 / 16.7)."""
        params = task.get("parameters") or {}
        kind = task.get("type")
        if params.get("trigger") != "scheduled" or kind not in (tasks.TYPE_BACKUP, tasks.TYPE_CLEANUP):
            return
        from app.data_mgmt import policy as pol

        job = "backup" if kind == tasks.TYPE_BACKUP else "cleanup"
        try:
            if job == "backup":
                policy = pol.record_scheduled_result(self.cfg.backup_dir, ok=ok, error=error)
            else:
                policy = pol.update_runtime(
                    self.cfg.backup_dir, "cleanup", last_error=None if ok else (error or "unknown")[:64]
                )
            self._log_run_finished(task, job, policy, ok=ok, error=error)
        except Exception as exc:  # noqa: BLE001 - bookkeeping must never fail a task
            log.warning("cannot record the scheduled %s result: %s", job, exc)

    def _log_run_finished(
        self, task: dict[str, Any], job: str, policy: dict[str, Any], *, ok: bool, error: str | None
    ) -> None:
        """One `run_finished` line per scheduled run, and a loud overrun warning when the work takes a large part of
        (or more than) the gap between triggers - the signal that the interval is too small for the load."""
        current = self.store.get(task["task_id"]) or task
        started = _parse_iso(current.get("started_at"))
        finished = _parse_iso(current.get("finished_at")) or datetime.now(UTC)
        duration = int((finished - started).total_seconds()) if started else 0
        params = task.get("parameters") or {}
        trigger_at = params.get("trigger_at")
        lag = int((started - _parse_iso(trigger_at)).total_seconds()) if started and trigger_at else None
        gap = policy["runtime"][job].get("min_gap_minutes")
        try:
            _pol().update_runtime(self.cfg.backup_dir, job, last_duration_seconds=duration)
        except Exception as exc:  # noqa: BLE001
            log.warning("cannot record the %s duration: %s", job, exc)
        log.info(
            "run_finished job=%s ok=%s trigger=%s start_lag=%ss duration=%ss min_gap=%sm next_trigger=%s%s",
            job, ok, trigger_at or "-", lag if lag is not None else "-", duration, gap or "-",
            _pol().next_trigger_at(policy, job) or "-", f" error={error}" if error else "",
        )
        if gap:
            ratio = duration / (gap * 60.0)
            if ratio >= 1.0:
                log.error(
                    "overrun job=%s duration=%ss min_gap=%sm: each run takes longer than the time between triggers, so "
                    "runs queue up or overlap; increase the interval or reduce the work (quiesce, include_seed)",
                    job, duration, gap,
                )
            elif ratio > 0.8:
                log.warning(
                    "overrun job=%s duration=%ss min_gap=%sm: the run takes more than 80%% of the time between "
                    "triggers; increase the interval or reduce the work (quiesce, include_seed)",
                    job, duration, gap,
                )
        audit.record(
            self.cfg.backup_dir,
            action="backup.scheduled" if job == "backup" else "backup.cleanup",
            result="finished" if ok else "failed",
            obj=None,
            task_id=task["task_id"],
            actor="scheduler",
            detail={"trigger_at": trigger_at, "lag_seconds": lag, "duration_seconds": duration, "min_gap_minutes": gap},
        )

    # ---- backup -------------------------------------------------------------------------------------
    def _new_stem(self) -> str:
        base = f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{self.cfg.db.database}"
        stem, n = base, 1
        while (self.cfg.backup_dir / f"{stem}.dump").exists():
            n += 1
            stem = f"{base}-{n}"
        return stem

    def _do_backup(self, task: dict[str, Any]) -> None:
        task_id = task["task_id"]
        params = task.get("parameters") or {}
        quiesce = bool(params.get("quiesce"))
        trigger = (
            params.get("trigger") if params.get("trigger") in ("manual", "scheduled") else "manual"
        )
        if not self.cfg.tool_path.is_file():
            raise TaskFailed("tool_missing", f"{self.cfg.tool_path} is not available in the worker")
        if self._cancel_requested(task_id):
            raise TaskCancelled

        stem = self._new_stem()
        self.store.update(task_id, lambda t: t.update(backup_id=stem))
        owned: dict[str, bool] = {}
        try:
            if quiesce:
                self._stage(task_id, "quiesce")
                owned = self._take_switches(task_id)
                self._wait_for_app_sessions()
            self._stage(task_id, "dumping")
            rc, tail, timed_out = self._run_dump(
                task_id, stem, quiesce, trigger, params.get("note")
            )
            self.store.update(
                task_id,
                lambda t: t.update(
                    log_tail=tasks.redact(tail, self.cfg.secrets)[-tasks.MAX_LOG_TAIL :]
                ),
            )
            if self.stop_event.is_set():
                raise TaskFailed(
                    "worker_stopped", "The worker was stopped while the backup was running."
                )
            if timed_out:
                raise TaskFailed(
                    "timeout",
                    f"The backup exceeded {int(self.cfg.backup_timeout)} seconds and was stopped.",
                )
            if rc != 0:
                raise TaskFailed(
                    "dump_failed",
                    f"db-migrate.sh dump exited with status {rc}: {tail.strip().splitlines()[-1] if tail.strip() else 'no output'}",
                )
        finally:
            if owned:
                self._release_switches(task_id)

        self._stage(task_id, "validating", status=tasks.VALIDATING)
        backup = catalog.load_backup(self.cfg.backup_dir, stem)
        if backup is None or backup.status != catalog.STATUS_COMPLETED:
            raise TaskFailed("publish_failed", "The backup was not published as a complete backup.")
        result = catalog.verify_checksum(self.cfg.backup_dir, stem)
        if not result or result["result"] != "ok":
            raise TaskFailed(
                "verify_failed", "The checksum of the new backup does not match its manifest."
            )
        include_seed = bool(params.get("include_seed"))
        seed_size = None
        if include_seed:
            self._stage(task_id, "seed", status=tasks.VALIDATING)
            try:
                seed_size = self._write_seed_for_backup(stem)
            except Exception as exc:
                # Schema dump is already complete; keep the backup and surface the seed failure in the log.
                log.exception("companion seed for %s failed: %s", stem, exc)
                self.store.update(
                    task_id,
                    lambda t: t.update(
                        log_tail=(t.get("log_tail") or "")
                        + f"\n[seed] failed: {exc}"
                    ),
                )
        self._finish(task_id, tasks.COMPLETED, backup_id=stem)
        self._note_scheduled_result(task, ok=True)
        audit.record(
            self.cfg.backup_dir,
            action="backup.create",
            result="ok",
            obj=stem,
            task_id=task_id,
            actor="worker",
            detail={
                "size": backup.size_bytes,
                "quiesced": quiesce,
                "trigger": trigger,
                "include_seed": include_seed,
                "seed_size": seed_size,
            },
        )
        log.info(
            "backup %s completed (%s bytes, quiesced=%s, seed=%s)",
            stem,
            backup.size_bytes,
            quiesce,
            seed_size,
        )

    def _tool_env(self, stem: str, quiesce: bool, trigger: str, note: Any) -> dict[str, str]:
        db = self.cfg.db
        env = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "LANG": "C",
            "SRC_HOST": db.host,
            "SRC_PORT": str(db.port),
            "SRC_USER": db.user,
            "SRC_PASS": db.password,
            "SRC_DB": db.database,
            "BACKUP_DIR": str(self.cfg.backup_dir),
            "OUT_NAME": stem,
            "QUIESCED": "1" if quiesce else "0",
            "BACKUP_TRIGGER": trigger,
        }
        if note:
            env["BACKUP_NOTE"] = str(note)
        if self.cfg.app_version:
            env["APP_VERSION_HINT"] = self.cfg.app_version
        if self.cfg.app_commit:
            env["APP_COMMIT_HINT"] = self.cfg.app_commit
        if self.cfg.umask:
            env["BACKUP_UMASK"] = self.cfg.umask
        return env

    def _run_dump(
        self, task_id: str, stem: str, quiesce: bool, trigger: str, note: Any
    ) -> tuple[int, str, bool]:
        """Run `db-migrate.sh dump`; returns (exit status, output tail, timed_out)."""
        proc = subprocess.Popen(
            ["sh", str(self.cfg.tool_path), "dump"],
            env=self._tool_env(stem, quiesce, trigger, note),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            start_new_session=True,  # own process group: a timeout or a stop reaches pg_dump too
        )
        self._current_proc = proc
        lines: collections.deque[str] = collections.deque(maxlen=200)

        def drain() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.append(line)

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        deadline = time.monotonic() + self.cfg.backup_timeout
        timed_out = False
        try:
            while proc.poll() is None:
                if self.stop_event.is_set() or time.monotonic() > deadline:
                    timed_out = not self.stop_event.is_set()
                    self._terminate(proc)
                    break
                self.beat()
                self.store.update(task_id, lambda t: t.update(heartbeat_at=tasks.now_iso()))
                time.sleep(0.5)
        finally:
            self._current_proc = None
        proc.wait()
        reader.join(timeout=5)
        return proc.returncode, "".join(lines)[-tasks.MAX_LOG_TAIL :], timed_out

    @staticmethod
    def _terminate(proc: subprocess.Popen) -> None:
        """TERM the whole group (the script's trap removes its partial files), KILL after a grace period."""
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=KILL_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    # ---- quiesce ------------------------------------------------------------------------------------
    def _take_switches(self, task_id: str) -> dict[str, bool]:
        """Switch on forced_maintenance + write_lock for this task; refuse while a restore owns the system."""
        owned = {"forced_maintenance": False, "write_lock": False}

        def change(doc: dict[str, Any]) -> None:
            restore = doc["restore"]
            if doc["write_lock"] is not None or (
                restore and restore["phase"] in ops_state.BLOCKING_PHASES
            ):
                raise TaskFailed(
                    "system_locked",
                    "A restore or another write lock is in effect; not starting a quiesced backup.",
                )
            flag = ops_state.make_flag(REASON_BACKUP, "worker", task_id=task_id)
            if doc["forced_maintenance"] is None:
                doc["forced_maintenance"] = dict(flag)
                owned["forced_maintenance"] = True
            doc["write_lock"] = dict(flag)
            owned["write_lock"] = True

        try:
            self.state.mutate(change)
        except OSError as exc:
            raise TaskFailed(
                "state_unwritable", f"cannot update the operational state: {exc}"
            ) from exc
        return owned

    def _release_switches(self, task_id: str) -> None:
        def change(doc: dict[str, Any]) -> None:
            for key in ("forced_maintenance", "write_lock"):
                flag = doc[key]
                if flag and flag["reason"] == REASON_BACKUP and flag.get("task_id") == task_id:
                    doc[key] = None

        for attempt in range(3):  # releasing must not be skipped lightly
            try:
                self.state.mutate(change)
                return
            except OSError as exc:
                log.error(
                    "could not release the switches of task %s (attempt %d): %s",
                    task_id,
                    attempt + 1,
                    exc,
                )
                time.sleep(1)
        log.error("switches of task %s are STILL ON; the next worker start clears them", task_id)

    def _wait_for_app_sessions(self) -> None:
        """Wait until the application has no running statement, so a quiesced backup sees a still database."""
        sql = (
            f"SELECT count(*) FROM pg_stat_activity WHERE application_name = '{APP_SESSION_NAME}' "
            "AND pid <> pg_backend_pid() AND state <> 'idle'"
        )
        db = self.cfg.db
        env = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "PGPASSWORD": db.password,
            "PGCONNECT_TIMEOUT": "10",
        }
        cmd = [
            "psql",
            "-X",
            "-At",
            "-h",
            db.host,
            "-p",
            str(db.port),
            "-U",
            db.user,
            "-d",
            db.database,
            "-c",
            sql,
        ]
        deadline = time.monotonic() + self.cfg.quiesce_wait
        while True:
            try:
                out = subprocess.run(
                    cmd, check=False, env=env, capture_output=True, text=True, timeout=20
                )
            except FileNotFoundError:
                raise TaskFailed("psql_missing", "psql is not available in the worker") from None
            except subprocess.TimeoutExpired:
                raise TaskFailed(
                    "database_unreachable", "psql timed out while checking for running statements"
                ) from None
            if out.returncode != 0:
                raise TaskFailed("database_unreachable", out.stderr.strip() or "psql failed")
            if out.stdout.strip() == "0":
                return
            if time.monotonic() > deadline:
                raise TaskFailed(
                    "quiesce_timeout",
                    f"The application still had running statements after {int(self.cfg.quiesce_wait)} seconds.",
                )
            time.sleep(0.5)



    def _do_seed_export(self, task: dict[str, Any]) -> None:
        """Write a standalone seed JSON into the backup directory (same FS permissions as dumps)."""
        import time

        task_id = task["task_id"]
        self._stage(task_id, "seed")
        data = self._export_seed_payload()
        stem = f"seed-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}"
        n = 1
        while (self.cfg.backup_dir / f"{stem}{catalog.SEED_SUFFIX}").exists():
            n += 1
            stem = f"seed-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{n}"
        self.store.update(task_id, lambda t: t.update(backup_id=stem))
        catalog.write_seed_file(self.cfg.backup_dir, stem, data)
        self._finish(task_id, tasks.COMPLETED, backup_id=stem)
        audit.record(
            self.cfg.backup_dir,
            action="seed.export",
            result="ok",
            obj=stem,
            task_id=task_id,
            actor="worker",
            detail={"size": len(data), "source": "standalone"},
        )
        log.info("seed %s exported (%s bytes)", stem, len(data))

    def _write_seed_for_backup(self, stem: str) -> int:
        """Export current ops settings + time windows next to the dump; mark the manifest."""
        data = self._export_seed_payload()
        catalog.write_seed_file(self.cfg.backup_dir, stem, data)
        catalog.append_manifest(
            self.cfg.backup_dir,
            stem,
            {"has_seed": "1", "seed_size_bytes": str(len(data))},
        )
        return len(data)

    def _export_seed_payload(self) -> bytes:
        """Build the same JSON body as GET /api/v1/config/seed/export (sync, for the worker thread).

        Uses a throw-away engine per call: the application's module-level engine keeps a pool bound to the event
        loop that first used it, and every call here runs in a fresh loop (asyncio.run), so reusing it fails on the
        second export. The connections also carry the worker's own application_name, not the app's.
        """
        import asyncio
        import json

        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        from sqlalchemy.pool import NullPool

        from app.db.url import build_database_url
        from app.services.seed_snapshot import export_snapshot

        async def _run() -> dict:
            engine = create_async_engine(
                build_database_url(),
                poolclass=NullPool,
                connect_args={"server_settings": {"application_name": WORKER_SESSION_NAME}},
            )
            try:
                async with async_sessionmaker(engine, expire_on_commit=False)() as session:
                    snap = await export_snapshot(session, redact=True)
                # Who wrote it: the Data tab lists the app version of a seed, and an import shows it.
                version = (self.cfg.app_version or "").strip()
                commit = (getattr(self.cfg, "app_commit", None) or "").strip()
                if not version:
                    try:
                        from app.core.build_info import resolve_build_info
                        info = resolve_build_info()
                        version = str(info.get("version") or "").strip()
                        if not commit:
                            commit = str(info.get("git_commit") or info.get("commit") or "").strip()
                    except Exception:  # noqa: BLE001
                        version = version or ""
                meta = {
                    "app_version": version or None,
                    "app_commit": commit or None,
                    "exported_at": tasks.now_iso(),
                }
                return {"meta": meta, **snap}
            finally:
                await engine.dispose()

        try:
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                snap = asyncio.run(_run())
            else:
                loop = asyncio.new_event_loop()
                try:
                    snap = loop.run_until_complete(_run())
                finally:
                    loop.close()
        except Exception as exc:
            raise TaskFailed("seed_export_failed", f"Companion seed export failed: {exc}") from exc
        return json.dumps(snap, indent=2, ensure_ascii=False).encode("utf-8")

    # ---- delete -------------------------------------------------------------------------------------
    def _do_delete_seed(self, task: dict[str, Any]) -> None:
        """Delete a STANDALONE seed file. A seed that still has a schema dump belongs to that backup."""
        task_id, seed_id = task["task_id"], task.get("backup_id") or ""
        path = catalog.resolve_seed(self.cfg.backup_dir, seed_id)
        if path is None:
            raise TaskFailed("seed_not_found", "No such seed data.")
        if catalog.resolve_dump(self.cfg.backup_dir, seed_id) is not None:
            raise TaskFailed("seed_attached", "This seed belongs to a schema backup.")
        try:
            path.unlink()
        except OSError as exc:
            raise TaskFailed("delete_failed", f"cannot remove seed file: {exc.strerror or exc}") from exc
        self._finish(task_id, tasks.COMPLETED, backup_id=seed_id)
        audit.record(
            self.cfg.backup_dir, action="seed.delete", result="ok", obj=seed_id,
            task_id=task_id, actor="worker",
        )
        log.info("seed %s deleted", seed_id)

    def _do_delete(self, task: dict[str, Any]) -> None:
        if (task.get("parameters") or {}).get("kind") == "seed":
            return self._do_delete_seed(task)
        task_id, backup_id = task["task_id"], task.get("backup_id") or ""
        if not catalog.is_valid_id(backup_id):
            raise TaskFailed("backup_not_found", "No such backup.")
        for other in self.store.list(backup_id=backup_id):
            if other["task_id"] != task_id and other.get("status") in (
                tasks.RUNNING,
                tasks.VALIDATING,
            ):
                raise TaskFailed("backup_in_use", "Another task is using this backup.")
        dump = catalog.resolve_dump(self.cfg.backup_dir, backup_id)
        if dump is None:
            raise TaskFailed("backup_not_found", "No such backup.")
        # Remove dump + manifest + cron + companion seed (+ any .tmp leftovers).
        # Manifest is deleted first so a crash mid-delete never leaves a restorable incomplete set.
        try:
            removed_names = catalog.remove_backup_files(self.cfg.backup_dir, backup_id)
        except OSError as exc:
            raise TaskFailed(
                "delete_failed", f"cannot remove backup files: {exc.strerror or exc}"
            ) from exc
        catalog.clear_cache()
        self._finish(task_id, tasks.COMPLETED, backup_id=backup_id)
        audit.record(
            self.cfg.backup_dir,
            action="backup.delete",
            result="ok",
            obj=backup_id,
            task_id=task_id,
            actor="worker",
            detail={"files": len(removed_names), "names": removed_names},
        )
        log.info("backup %s deleted (%d files: %s)", backup_id, len(removed_names), removed_names)


    # ---- restore (T6) -----------------------------------------------------------------------------------
    def _do_restore(self, task: dict[str, Any]) -> None:
        """Orchestrate a schema restore (design 7.3). Never retries once `restore_started` was reached.

        Until `restore_started` every failure leaves the database untouched: the switches are released and the
        application is asked to restart out of its maintenance shell. From `restore_started` on, anything that is not
        a clean exit status 1 (target unchanged) keeps the write lock and records `recovery_required`.
        """
        task_id = task["task_id"]
        backup_id = task.get("backup_id") or ""
        if not catalog.is_valid_id(backup_id):
            raise TaskFailed("backup_not_found", "No such backup.")
        dump = catalog.resolve_dump(self.cfg.backup_dir, backup_id)
        if dump is None:
            raise TaskFailed("backup_not_found", "No such backup.")
        backup = catalog.load_backup(self.cfg.backup_dir, backup_id)
        if backup is None or backup.status != "completed":
            raise TaskFailed("backup_not_restorable", "Only completed backups can be restored.")

        switched = False  # the switches (and the app restart request) belong to this task
        committed = False  # `restore_started` was recorded: the target may be touched from here on
        try:
            self._stage(task_id, "preflight", tasks.VALIDATING)
            self._restore_preflight(backup_id, dump, backup)
            if self._cancel_requested(task_id):
                raise TaskCancelled()

            self._stage(task_id, "maintenance_enabled", tasks.RUNNING)
            self._take_restore_switches(task_id, backup_id)
            switched = True
            self._request_app_restart(task_id)  # restart into the read-only shell

            self._stage(task_id, "drain")
            self._terminate_app_sessions()
            self._wait_for_app_sessions()
            if self._cancel_requested(task_id):
                raise TaskCancelled()

            self._stage(task_id, "pre_restore_backup")
            safety_stem = self._pre_restore_dump(task_id, backup_id)
            self.store.update(
                task_id,
                lambda t: t.update(parameters={**(t.get("parameters") or {}), "safety_backup_id": safety_stem}),
            )

            self._stage(task_id, "restore_started")
            self._set_restore_phase(task_id, backup_id, "restore_started")
            committed = True
            rc, tail = self._run_restore(dump)
            last_line = tail.strip().splitlines()[-1] if tail.strip() else ""
            self.store.update(
                task_id,
                lambda t: t.update(log_tail=tasks.redact(tail, self.cfg.secrets)[-tasks.MAX_LOG_TAIL :]),
            )
            if rc == 1:  # failed before anything was committed: the target is exactly as it was
                committed = False  # the TaskFailed handler below gives the system back
                raise TaskFailed(
                    "restore_failed", f"Restore failed before commit (target unchanged). {last_line}"
                )
            if rc != 0:  # 3 (failed after commit) or unknown (killed, timed out): the target may be replaced
                self._set_restore_phase(task_id, backup_id, "recovery_required")
                self._finish(
                    task_id,
                    tasks.FAILED,
                    "restore_inconsistent",
                    f"Restore finished with status {rc}; the target may be inconsistent. "
                    f"Safety backup: {safety_stem}. The write lock stays on until it is repaired. {last_line}",
                    backup_id=backup_id,
                )
                audit.record(
                    self.cfg.backup_dir,
                    action="backup.restore",
                    result="failed",
                    obj=backup_id,
                    task_id=task_id,
                    actor="worker",
                    detail={"exit": rc, "safety_backup_id": safety_stem, "phase": "recovery_required"},
                )
                return

            # db-migrate.sh already verified the result against the manifest (exit 0). Hand the database back:
            # clear the switches, then restart the application so it reloads settings and rebuilds its pools (A11);
            # the container entrypoint migrates a restored older schema forward on that start.
            self._stage(task_id, "post_restore_validation")
            self._set_restore_phase(task_id, backup_id, "post_restore_validation")
            self._release_restore_switches(task_id, retain=False)
            self._request_app_restart(task_id)
            self._finish(task_id, tasks.COMPLETED, backup_id=backup_id)
            audit.record(
                self.cfg.backup_dir,
                action="backup.restore",
                result="ok",
                obj=backup_id,
                task_id=task_id,
                actor="worker",
                detail={"safety_backup_id": safety_stem},
            )
            log.info("restore of %s completed (safety=%s)", backup_id, safety_stem)
        except TaskCancelled:
            self._abort_restore(task_id, backup_id, restart=switched)
            raise
        except TaskFailed:
            if not committed:
                self._abort_restore(task_id, backup_id, restart=switched)
            raise
        except BaseException:
            # A bug or an I/O error. Before `restore_started` the database is untouched; after it nobody knows.
            if committed:
                self._set_restore_phase(task_id, backup_id, "recovery_required")
                log.error("restore task %s crashed after restore_started: recovery_required", task_id)
            else:
                self._abort_restore(task_id, backup_id, restart=switched)
            raise

    def _abort_restore(self, task_id: str, backup_id: str, *, restart: bool = True) -> None:
        """The target is unchanged: give the system back (switches off, phase cleared, application restarted)."""
        self._release_restore_switches(task_id, retain=False)
        self._set_restore_phase(task_id, backup_id, None)
        if restart:
            self._request_app_restart(task_id)

    def _restore_preflight(self, backup_id: str, dump: Path, backup: Any) -> None:
        # sha256 via catalog verify path if available
        result = catalog.verify_checksum(self.cfg.backup_dir, backup_id)
        if result is None:
            raise TaskFailed("backup_not_found", "No such backup.")
        if result.get("result") != "ok":
            raise TaskFailed(
                "backup_corrupt",
                f"Backup checksum check failed: {result.get('result')}.",
            )

        # A10: alembic revision must be known to this codebase
        man = catalog.parse_manifest(self.cfg.backup_dir / f"{backup_id}{catalog.MANIFEST_SUFFIX}")
        rev = (man or {}).get("alembic") if man else None
        if rev and rev not in _known_alembic_revisions():
            raise TaskFailed(
                "backup_newer_than_app",
                f"Backup alembic revision {rev!r} is not known to this application build. "
                "Upgrade the app before restoring this backup.",
            )

        # disk space: need room for safety dump + temp SQL (~2x archive)
        try:
            import shutil

            usage = shutil.disk_usage(self.cfg.backup_dir)
            need = (backup.size_bytes or 0) * 3
            if need and usage.free < need:
                raise TaskFailed(
                    "insufficient_disk",
                    f"Not enough free disk for a safe restore (need about {need} bytes, have {usage.free}).",
                )
        except TaskFailed:
            raise
        except OSError:
            pass

    def _take_restore_switches(self, task_id: str, backup_id: str) -> dict[str, bool]:
        owned = {"forced_maintenance": False, "write_lock": False}

        def change(doc: dict[str, Any]) -> None:
            restore = doc["restore"]
            if restore and restore.get("phase") in ops_state.BLOCKING_PHASES:
                raise TaskFailed(
                    "system_locked",
                    "Another restore is already in progress or recovery is required.",
                )
            flag = ops_state.make_flag(REASON_RESTORE, "worker", task_id=task_id)
            if doc["forced_maintenance"] is None:  # an operator's manual pause stays theirs
                doc["forced_maintenance"] = dict(flag)
            doc["write_lock"] = dict(flag)
            doc["restore"] = {
                "task_id": task_id,
                "phase": "maintenance_enabled",
                "backup_id": backup_id,
            }
            owned["forced_maintenance"] = True
            owned["write_lock"] = True

        try:
            self.state.mutate(change)
        except OSError as exc:
            raise TaskFailed("state_unwritable", f"cannot update the operational state: {exc}") from exc
        return owned

    def _release_restore_switches(self, task_id: str, *, retain: bool) -> None:
        if retain:
            return

        def change(doc: dict[str, Any]) -> None:
            for key in ("forced_maintenance", "write_lock"):
                flag = doc[key]
                if flag and flag.get("task_id") == task_id:
                    doc[key] = None
            restore = doc.get("restore")
            if restore and restore.get("task_id") == task_id:
                doc["restore"] = None

        for attempt in range(3):
            try:
                self.state.mutate(change)
                return
            except OSError as exc:
                log.error("could not release restore switches %s (%d): %s", task_id, attempt + 1, exc)
                time.sleep(1)

    def _set_restore_phase(self, task_id: str, backup_id: str, phase: str | None) -> None:
        def change(doc: dict[str, Any]) -> None:
            if phase is None:
                if doc.get("restore") and doc["restore"].get("task_id") == task_id:
                    doc["restore"] = None
            else:
                doc["restore"] = {"task_id": task_id, "phase": phase, "backup_id": backup_id}

        try:
            self.state.mutate(change)
        except OSError as exc:
            log.error("cannot set restore phase %s: %s", phase, exc)

    def _request_app_restart(self, task_id: str) -> None:
        def change(doc: dict[str, Any]) -> None:
            doc["restart_requested"] = {
                "task_id": task_id,
                "at": tasks.now_iso(),
                "set_by": "worker",
                "reason": "restore",
            }

        try:
            self.state.mutate(change)
        except OSError as exc:
            log.warning("could not request app restart: %s", exc)

    def _terminate_app_sessions(self) -> None:
        """Best-effort: terminate backends whose application_name is the app."""
        sql = (
            f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
            f"WHERE application_name = '{APP_SESSION_NAME}' AND pid <> pg_backend_pid()"
        )
        db = self.cfg.db
        env = {
            "PATH": os.environ.get("PATH", ""),
            "PGPASSWORD": db.password or "",
            "PGCONNECT_TIMEOUT": "5",
        }
        try:
            subprocess.run(
                [
                    "psql",
                    "-h",
                    db.host,
                    "-p",
                    str(db.port),
                    "-U",
                    db.user,
                    "-d",
                    db.database,
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-c",
                    sql,
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("terminate app sessions: %s", exc)

    def _pre_restore_dump(self, task_id: str, backup_id: str) -> str:
        """Protective dump of the current target before it is replaced (trigger=pre-restore, quiesced)."""
        stem = f"{backup_id}-target-before-replace"
        n = 1
        while (self.cfg.backup_dir / f"{stem}{catalog.DUMP_SUFFIX}").exists():  # never clobber an earlier one
            n += 1
            stem = f"{backup_id}-target-before-replace-{n}"
        rc, tail, timed_out = self._run_dump(
            task_id, stem, True, "pre-restore", f"safety before restore of {backup_id}"
        )
        if timed_out or rc != 0:
            raise TaskFailed(
                "pre_restore_backup_failed",
                f"Protective backup before restore failed (rc={rc}). Restore aborted. "
                f"{tail.strip().splitlines()[-1] if tail.strip() else ''}",
            )
        return stem

    def _run_restore(self, dump: Path) -> tuple[int, str]:
        """Run `db-migrate.sh restore` (exit 0 / 1 / 3, see the script) with a minimal environment."""
        db = self.cfg.db
        env = {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "LANG": "C",
            "BACKUP_DIR": str(self.cfg.backup_dir),
            "RESTORE_FILE": str(dump),
            "FORCE": "1",
            "RESTORE_LOCK_TIMEOUT": "30",
            "DST_HOST": db.host,
            "DST_PORT": str(db.port),
            "DST_USER": db.user,
            "DST_PASS": db.password or "",
            "DST_DB": db.database,
        }
        if self.cfg.umask:
            env["BACKUP_UMASK"] = self.cfg.umask
        proc = subprocess.Popen(
            ["sh", str(self.cfg.tool_path), "restore"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            text=True,
            errors="replace",
            start_new_session=True,  # own process group, so a timeout reaches psql/pg_restore as well
        )
        self._current_proc = proc
        lines: collections.deque[str] = collections.deque(maxlen=200)

        def drain() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.append(line)

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        timed_out = False
        try:
            proc.wait(timeout=self.cfg.backup_timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            self._terminate(proc)
        finally:
            self._current_proc = None
        proc.wait()
        reader.join(timeout=5)
        tail = "".join(lines)[-tasks.MAX_LOG_TAIL :]
        if timed_out:
            tail += "\nrestore timed out and was stopped\n"
            return -1, tail
        return proc.returncode, tail

    # ---- cleanup (T7 retention) ------------------------------------------------------------------------
    def _do_cleanup(self, task: dict[str, Any]) -> None:
        from app.data_mgmt import policy as pol

        task_id = task["task_id"]
        self._stage(task_id, "cleanup", tasks.RUNNING)
        preview = pol.retention_preview(self.cfg.backup_dir)
        deleted = []
        for item in preview.get("would_delete") or []:
            bid = item["backup_id"]
            if not catalog.is_valid_id(bid):
                continue
            try:
                names = catalog.remove_backup_files(self.cfg.backup_dir, bid)
                deleted.append({"backup_id": bid, "files": names})
            except OSError as exc:
                raise TaskFailed("delete_failed", f"cannot remove {bid}: {exc}") from exc
        deleted_seeds = []
        for item in preview.get("would_delete_seeds") or []:
            sid = item.get("seed_id") or ""
            if not catalog.is_valid_id(sid):
                continue
            # Only standalone seeds appear in the preview; refuse if a dump appeared in the meantime.
            if catalog.resolve_dump(self.cfg.backup_dir, sid) is not None:
                continue
            path = catalog.resolve_seed(self.cfg.backup_dir, sid)
            if path is None:
                continue
            try:
                path.unlink()
                deleted_seeds.append(sid)
            except OSError as exc:
                raise TaskFailed("delete_failed", f"cannot remove seed {sid}: {exc}") from exc
        catalog.clear_cache()
        # The operations log is trimmed by the same run (ops_log_retain_days; 0 keeps everything).
        pruned = 0
        pruned_tasks = 0
        days = int(pol.load_policy(self.cfg.backup_dir).get("ops_log_retain_days") or 0)
        if days > 0:
            try:
                pruned = audit.prune_events(self.cfg.backup_dir, days)
            except Exception as exc:  # noqa: BLE001 - a log that cannot be trimmed must not fail the cleanup
                log.warning("ops log prune failed: %s", exc)
            try:
                pruned_tasks = self.store.prune_finished_older_than(days)
            except Exception as exc:  # noqa: BLE001
                log.warning("task prune failed: %s", exc)
        self._finish(task_id, tasks.COMPLETED, backup_id=None)
        audit.record(
            self.cfg.backup_dir,
            action="backup.cleanup",
            result="ok",
            obj=None,
            task_id=task_id,
            actor="worker",
            detail={
                "deleted": deleted,
                "count": len(deleted),
                "deleted_seeds": deleted_seeds,
                "log_lines_pruned": pruned,
                "tasks_pruned": pruned_tasks,
            },
        )
        self._note_scheduled_result(task, ok=True)
        log.info(
            "cleanup removed %d backups, %d seeds, %d log lines, %d tasks",
            len(deleted),
            len(deleted_seeds),
            pruned,
            pruned_tasks,
        )

    def _log_schedule_settings(self) -> None:
        from app.data_mgmt.config import schedule_min_interval_minutes

        floor = schedule_min_interval_minutes()
        log.info("schedule min_interval=%dm source=env DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES", floor)
        if floor < 15:
            log.warning(
                "schedule min_interval=%dm allows very frequent backups; each backup reads the whole schema "
                "(high I/O and CPU). Recommended: >= 60", floor,
            )

    def _tick_scheduler(self) -> None:
        """Handle due Cron Triggers of the backup and cleanup jobs (design 16.4), about every 30 seconds.

        A trigger is "handled" once its task is enqueued (idempotency key = job + trigger instant) or it is skipped as
        too old; `last_trigger_at` is stored only after that, so a crash in between re-derives the same trigger and the
        key de-duplicates it. While another backup/restore/cleanup runs, due triggers simply stay due.
        """
        pol = _pol()
        snap = self.state.snapshot()
        if snap.get("write_lock") or (
            snap.get("restore") and snap["restore"].get("phase") in ops_state.BLOCKING_PHASES
        ):
            return
        busy = any(
            t.get("status") in tasks.ACTIVE
            and t.get("type") in (tasks.TYPE_BACKUP, tasks.TYPE_RESTORE, tasks.TYPE_CLEANUP)
            for t in self.store.list()
        )
        policy = pol.load_policy(self.cfg.backup_dir)
        now = datetime.now(UTC)
        for job in pol.JOBS:
            due = pol.due_trigger(policy, job, now)
            if due is None:
                continue
            if busy and due.get("trigger") is not None:
                self._log_backlog(job, due)
                continue
            try:
                self._tick_job(policy, job, due)
            except tasks.QueueFull:
                log.warning("scheduler: queue full, job=%s trigger stays due", job)

    def _log_backlog(self, job: str, due: dict[str, Any]) -> None:
        """A trigger is due but another task is running: log it, at most once per hour per job."""
        now_m = time.monotonic()
        last = self._backlog_logged.get(job, float("-inf"))
        if now_m - last < 3600:
            return
        self._backlog_logged[job] = now_m
        log.warning(
            "backlog job=%s trigger=%s lag=%ss: waiting for the running task to finish; if this repeats the interval "
            "is too small for the work",
            job, due["trigger"].strftime("%Y-%m-%dT%H:%M:%SZ"), due.get("lag_seconds"),
        )

    def _tick_job(self, policy: dict[str, Any], job: str, due: dict[str, Any]) -> None:
        pol = _pol()
        stamp = "%Y-%m-%dT%H:%M:%SZ"
        if due.get("trigger") is None:  # first tick of a job without a handled trigger: start from now
            pol.update_runtime(self.cfg.backup_dir, job, last_trigger_at=due["baseline"].strftime(stamp))
            return
        trigger = due["trigger"]
        trigger_s = trigger.strftime(stamp)
        cron = policy[job]["cron"]
        action_name = "backup.scheduled" if job == "backup" else "backup.cleanup"
        gap = policy["runtime"][job].get("min_gap_minutes")
        if gap is None:  # a migrated policy: compute it once
            gap = sr.min_gap_minutes(cron)
            pol.update_runtime(self.cfg.backup_dir, job, min_gap_minutes=gap)

        if due["missed"]:
            log.warning(
                "coalesced job=%s missed=%d latest=%s reason=%s: several triggers were due and are run once",
                job, due["missed"], trigger_s, "downtime_or_busy",
            )
            # last_coalesced_* is written with the post-enqueue (or skip) update_runtime
            # so a crash after enqueue still leaves the task, matching bookkeeping order.
        if due["skipped"]:
            log.warning(
                "skipped_misfire job=%s trigger=%s lag=%dm grace=%dm: too old to run, waiting for the next trigger",
                job, trigger_s, due["lag_seconds"] // 60, int(policy[job]["misfire_grace_minutes"]),
            )
            audit.record(
                self.cfg.backup_dir, action=action_name, result="skipped_misfire", obj=None, actor="scheduler",
                detail={"trigger_at": trigger_s, "lag_seconds": due["lag_seconds"], "coalesced": due["missed"]},
            )
            skip_fields = {"last_trigger_at": trigger_s}
            if due["missed"]:
                skip_fields.update(
                    last_coalesced_at=trigger_s,
                    last_coalesced_missed=int(due["missed"]),
                    last_coalesced_reason="downtime_or_busy",
                )
            pol.update_runtime(self.cfg.backup_dir, job, **skip_fields)
            return

        if job == "backup":
            task, created = self.store.create(
                tasks.TYPE_BACKUP,
                parameters={
                    "note": "scheduled",
                    "quiesce": bool(policy["backup"]["quiesce"]),
                    "include_seed": bool(policy["backup"]["include_seed"]),
                    "trigger": "scheduled",
                    "trigger_at": trigger_s,
                },
                requested_by="scheduler",
                idempotency_key=due["key"],
                backup_id=None,
            )
        else:
            preview = pol.retention_preview(self.cfg.backup_dir, policy)
            if not (preview.get("would_delete_count") or preview.get("would_prune_log_lines")):
                log.info("trigger job=cleanup cron=%r trigger=%s action=nothing_to_clean", cron, trigger_s)
                pol.update_runtime(self.cfg.backup_dir, job, last_trigger_at=trigger_s)
                return
            task, created = self.store.create(
                tasks.TYPE_CLEANUP,
                parameters={
                    "preview_count": preview["would_delete_count"],
                    "trigger": "scheduled",
                    "trigger_at": trigger_s,
                },
                requested_by="scheduler",
                idempotency_key=due["key"],
                backup_id=None,
            )
        log.info(
            "trigger job=%s cron=%r trigger=%s lag=%ss coalesced=%d action=%s task=%s",
            job, cron, trigger_s, due["lag_seconds"], due["missed"], "enqueued" if created else "already_enqueued",
            task["task_id"],
        )
        if created:
            audit.record(
                self.cfg.backup_dir, action=action_name, result="queued", obj=None, task_id=task["task_id"],
                actor="scheduler",
                detail={"trigger_at": trigger_s, "lag_seconds": due["lag_seconds"], "coalesced": due["missed"]},
            )
        # Bookkeeping after enqueue (idempotent path included). Coalesced counters
        # ride along so Overview can show triggers_coalesced without an extra write
        # that would reorder relative to the task create.
        runtime_fields = {
            "last_trigger_at": trigger_s,
            "last_run_at": tasks.now_iso(),
        }
        if due["missed"]:
            runtime_fields.update(
                last_coalesced_at=trigger_s,
                last_coalesced_missed=int(due["missed"]),
                last_coalesced_reason="downtime_or_busy",
            )
        pol.update_runtime(self.cfg.backup_dir, job, **runtime_fields)


def _pol():
    from app.data_mgmt import policy as pol

    return pol


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.strptime(str(value), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    except ValueError:
        return None


def _known_alembic_revisions() -> set[str]:
    try:
        from alembic.config import Config
        from alembic.script import ScriptDirectory
        from pathlib import Path as _P

        root = _P(__file__).resolve().parents[2]  # backend/
        cfg = Config()
        cfg.set_main_option("script_location", str(root / "alembic"))
        script = ScriptDirectory.from_config(cfg)
        revs: set[str] = set()
        for sc in script.walk_revisions():
            revs.add(sc.revision)
            if sc.down_revision:
                if isinstance(sc.down_revision, tuple):
                    revs.update(sc.down_revision)
                else:
                    revs.add(sc.down_revision)
        return revs
    except Exception:  # noqa: BLE001
        return set()



def main() -> int:
    from app.core.logging import setup_logging

    setup_logging()
    try:
        cfg = load_worker_config()
    except RuntimeError as exc:
        print(f"dm-worker: configuration error: {exc}", file=sys.stderr, flush=True)
        return 2
    if not cfg.tool_path.is_file():
        print(
            f"dm-worker: {cfg.tool_path} not found (it is baked into the application image; rebuild or pull the image)",
            file=sys.stderr,
            flush=True,
        )
        return 2
    cfg.backup_dir.mkdir(parents=True, exist_ok=True)
    worker = Worker(cfg)
    try:
        worker.acquire_singleton()
    except RuntimeError as exc:
        print(f"dm-worker: {exc}", file=sys.stderr, flush=True)
        return 3

    def stop(signum, _frame) -> None:
        log.info("signal %s: stopping after the current step", signum)
        worker.stop_event.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    log.info(
        "dm-worker %s started (backups: %s, database: %s@%s:%s/%s)",
        worker.worker_id,
        cfg.backup_dir,
        cfg.db.user,
        cfg.db.host,
        cfg.db.port,
        cfg.db.database,
    )
    worker.beat(force=True)
    worker.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
