"""HTTP edge of the data-management module (design v1.3, section 9).

Backups: overview, list, detail, verify, download (Bearer or ticket), create / delete / restore (queued for the
worker). Seed data: list, export (queued), download, import, delete (queued). State: manual Maintenance.
Policy: schedule and retention, preview, cleanup (queued). Tasks and audit events.

Every route requires the admin token (see auth.py). The API never writes or deletes backup files itself: the
backup volume is mounted read-only into the application, so every change is a task the dm-worker runs.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import stat
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import iterate_in_threadpool, run_in_threadpool

from app.core import ops_state
from app.core.logger import get_logger

from . import audit, catalog, policy as dm_policy, tasks, tickets
from .auth import AdminContext, api_error, authorize_download, require_admin
from .config import DataMgmtConfig, get_config

log = get_logger(__name__)

router = APIRouter()

STREAM_CHUNK = 1024 * 1024
_verify_gate = asyncio.Semaphore(1)  # one checksum run at a time: it reads the whole file


def _not_found() -> Any:
    return api_error(404, "backup_not_found", "No such backup.")



# ---- overview -----------------------------------------------------------------------------------------
def _last_failed(root) -> dict[str, Any] | None:
    failed = tasks.TaskStore(root).list(status=tasks.FAILED)
    if not failed:
        return None
    t = failed[0]
    return {k: t.get(k) for k in ("task_id", "type", "backup_id", "finished_at", "error_code")}


def _overview(cfg: DataMgmtConfig) -> dict[str, Any]:
    root = cfg.backup_dir
    backups = catalog.list_backups(root)
    counts = {catalog.STATUS_COMPLETED: 0, catalog.STATUS_INCOMPLETE: 0, catalog.STATUS_CORRUPT: 0}
    for b in backups:
        counts[b.status] += 1
    completed = [b for b in backups if b.status == catalog.STATUS_COMPLETED]
    latest = completed[0] if completed else None

    disk = None
    try:
        usage = shutil.disk_usage(root)
        disk = {"free_bytes": usage.free, "total_bytes": usage.total}
    except OSError:
        pass

    warnings: list[dict[str, str]] = []

    def warn(code: str, severity: str, message: str, **extra: object) -> None:
        item: dict[str, object] = {"code": code, "severity": severity, "message": message}
        item.update(extra)
        warnings.append(item)  # type: ignore[arg-type]

    if not root.is_dir():
        warn(
            "backup_dir_missing",
            "error",
            "The backup directory is not mounted into the application.",
        )
    if latest is None:
        warn("no_backup", "warning", "There is no completed backup.")
    else:
        created = datetime.strptime(latest.created_at or "", "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=UTC
        )
        if datetime.now(UTC) - created > timedelta(days=cfg.stale_days):
            warn(
                "stale_backup",
                "warning",
                f"The latest completed backup is older than {cfg.stale_days} days.",
            )
    if counts[catalog.STATUS_INCOMPLETE]:
        warn(
            "incomplete_present",
            "info",
            "Incomplete dump files exist (interrupted or very old backups).",
        )
    if counts[catalog.STATUS_CORRUPT]:
        warn("corrupt_present", "error", "Some backups failed integrity checks.")
    if not audit.is_writable(root):
        warn(
            "audit_unwritable",
            "error",
            "The audit log directory is not writable: downloads are refused.",
        )
    worker = tasks.worker_status(root)
    if not worker["alive"]:
        warn(
            "worker_unavailable",
            "warning",
            "The data-management worker is not running: new backups cannot start.",
        )
    warn("env_not_included", "info", "Backups contain the database schema only, not the .env file.")
    warn(
        "core_api_unauthenticated",
        "info",
        "Only data management is token-protected; other API routes are open.",
    )

    sched = dm_policy.load_policy(root)
    if sched["backup"]["enabled"] and dm_policy.schedule_paused(sched):
        warn(
            "schedule_paused",
            "error",
            "Scheduled backups are paused after repeated failures; fix the cause and save the policy again.",
        )
    if sched.get("migration_note"):
        warn(
            "schedule_migrated",
            "warning",
            "The old backup interval could not be converted exactly and was set to daily 02:00; please check it.",
        )
    for job in dm_policy.JOBS:
        rt = sched["runtime"][job]
        gap, took = rt.get("min_gap_minutes"), rt.get("last_duration_seconds")
        if sched[job]["enabled"] and gap and took and took > 0.8 * gap * 60:
            warn(
                "schedule_overrun",
                "warning",
                f"The last scheduled {job} took more than 80% of the time between triggers; increase the interval.",
                job=job,
            )
        if sched[job]["enabled"] and gap and gap < dm_policy.RECOMMENDED_MIN_INTERVAL_MINUTES:
            warn(
                "high_frequency",
                "warning",
                f"The {job} schedule fires more often than every {dm_policy.RECOMMENDED_MIN_INTERVAL_MINUTES} "
                "minutes; each run is a heavy database operation.",
                job=job,
            )
        # Missed triggers merged into one run (worker wrote last_coalesced_*).
        missed = rt.get("last_coalesced_missed")
        try:
            missed_n = int(missed) if missed is not None else 0
        except (TypeError, ValueError):
            missed_n = 0
        if missed_n >= 1:
            coal_at = rt.get("last_coalesced_at")
            fresh = True
            if coal_at:
                try:
                    created = datetime.strptime(str(coal_at)[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=UTC)
                    fresh = datetime.now(UTC) - created <= timedelta(days=7)
                except ValueError:
                    fresh = True
            if fresh:
                warn(
                    "triggers_coalesced",
                    "warning",
                    f"{missed_n} missed {job} trigger(s) were merged into one run; "
                    "scheduled work may have run less often than planned.",
                    job=job,
                    missed=missed_n,
                    reason=rt.get("last_coalesced_reason") or "",
                )

    seeds = catalog.list_seeds(root)
    with_seed = [b for b in completed if b.has_seed]
    latest_seed = seeds[0] if seeds else None
    if not seeds:
        warn("no_seed", "info", "No seed data has been exported to the server yet.")
    elif latest and not latest.has_seed:
        warn(
            "latest_backup_without_seed",
            "info",
            "The latest schema backup has no companion seed data.",
        )

    return {
        "environment": cfg.environment or None,
        "counts": counts,
        "total_size_bytes": sum(b.size_bytes for b in backups),
        "latest_completed": latest.to_dict() if latest else None,
        "disk": disk,
        "worker": worker,
        "last_failed_task": _last_failed(root),
        "next_scheduled_backup": dm_policy.next_trigger_at(sched, "backup"),
        "next_scheduled_cleanup": dm_policy.next_trigger_at(sched, "cleanup"),
        "system_state": _state_view(_state_for(cfg)),
        "features": {
            "allow_restore": cfg.allow_restore,
            "restore_confirm_phrase": cfg.restore_confirm_phrase if cfg.allow_restore else None,
            "require_admin_for_destructive": cfg.require_admin_for_destructive,
        },
        "warnings": warnings,
        "seed": {
            "count": len(seeds),
            "with_backup": len(with_seed),
            "standalone": sum(1 for s in seeds if s.get("source") == "standalone"),
            "total_size_bytes": sum(s.get("size_bytes") or 0 for s in seeds),
            "latest": latest_seed,
        },
    }


@router.get("/overview")
async def overview(
    _: AdminContext = Depends(require_admin), cfg: DataMgmtConfig = Depends(get_config)
):
    return await run_in_threadpool(_overview, cfg)


# ---- operational state (forced maintenance) -------------------------------------------------------------
_states: dict[str, ops_state.OpsState] = {}


def _state_for(cfg: DataMgmtConfig) -> ops_state.OpsState:
    key = str(cfg.backup_dir)
    if key not in _states:
        _states[key] = ops_state.OpsState(cfg.backup_dir)
    return _states[key]


def _state_view(state: ops_state.OpsState) -> dict[str, Any]:
    snap = state.snapshot()
    return {
        "forced_maintenance": snap["forced_maintenance"],
        "write_lock": snap["write_lock"],
        "restore": snap["restore"],
        "boot_blocked": state.boot_blocked(),
    }


class CreateBackupRequest(BaseModel):
    note: str | None = Field(None, max_length=200)
    quiesce: bool = False
    include_seed: bool = False


class MaintenanceRequest(BaseModel):
    enabled: bool
    note: str | None = Field(None, max_length=200)


@router.get("/state")
async def system_state(
    _: AdminContext = Depends(require_admin), cfg: DataMgmtConfig = Depends(get_config)
):
    state = _state_for(cfg)
    state.invalidate()
    return await run_in_threadpool(_state_view, state)


@router.post("/state/maintenance")
async def set_maintenance(
    body: MaintenanceRequest,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Switch manual Maintenance on or off (probes and alerts pause). A switch set by a task is not ours to clear."""
    state = _state_for(cfg)
    action = "maintenance.enable" if body.enabled else "maintenance.disable"

    def change(doc: dict[str, Any]) -> None:
        current = doc["forced_maintenance"]
        if current is not None and current["reason"] != ops_state.REASON_MANUAL:
            raise PermissionError(current["reason"])
        if body.enabled:
            if current is None:
                doc["forced_maintenance"] = ops_state.make_flag(
                    ops_state.REASON_MANUAL, "admin-token", note=body.note
                )
        else:
            doc["forced_maintenance"] = None

    try:
        await run_in_threadpool(state.mutate, change)
    except PermissionError as exc:
        audit.record(
            cfg.backup_dir,
            action=action,
            result="denied",
            src_ip=ctx.src_ip,
            detail={"owner": str(exc)},
        )
        raise api_error(
            409,
            "maintenance_owned_by_task",
            "Maintenance was set by a data operation and cannot be changed here.",
        ) from None
    except OSError:
        raise api_error(503, "state_unwritable", "The state directory is not writable.") from None
    ops_state.default_state().invalidate()
    audit.record(cfg.backup_dir, action=action, result="ok", src_ip=ctx.src_ip)
    return await run_in_threadpool(_state_view, state)


# ---- list / detail --------------------------------------------------------------------------------------
@router.get("/backups")
async def list_backups(
    status: str | None = Query(None, pattern="^(completed|incomplete|corrupt)$"),
    trigger: str | None = Query(None, max_length=32),
    q: str | None = Query(None, max_length=64, description="substring of the id or note"),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    items = await run_in_threadpool(catalog.list_backups, cfg.backup_dir)
    if status:
        items = [b for b in items if b.status == status]
    if trigger:
        items = [b for b in items if b.trigger == trigger]
    if q:
        needle = q.lower()
        items = [
            b for b in items if needle in b.backup_id.lower() or needle in (b.note or "").lower()
        ]
    return {
        "items": [b.to_dict() for b in items[offset : offset + limit]],
        "total": len(items),
        "limit": limit,
        "offset": offset,
    }


@router.get("/backups/{backup_id}")
async def backup_detail(
    backup_id: str,
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    backup = await run_in_threadpool(catalog.load_backup, cfg.backup_dir, backup_id)
    if backup is None:
        raise _not_found()
    return backup.to_dict()


# ---- verify ---------------------------------------------------------------------------------------------
@router.post("/backups/{backup_id}/verify")
async def verify_backup(
    backup_id: str,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    if (
        not catalog.is_valid_id(backup_id)
        or catalog.resolve_dump(cfg.backup_dir, backup_id) is None
    ):
        raise _not_found()
    if _verify_gate.locked():
        raise api_error(
            429,
            "verify_busy",
            "Another verification is running; try again shortly.",
            {"Retry-After": "5"},
        )
    async with _verify_gate:
        try:
            result = await run_in_threadpool(catalog.verify_checksum, cfg.backup_dir, backup_id)
        except OSError:
            raise _not_found() from None
    if result is None:
        raise _not_found()
    audit.record(
        cfg.backup_dir,
        action="backup.verify",
        result=result["result"],
        obj=backup_id,
        src_ip=ctx.src_ip,
    )
    return result


# ---- tasks: create / list / cancel -----------------------------------------------------------------------
def _require_key(value: str | None) -> str:
    if not value or not tasks.IDEMPOTENCY_KEY_RE.fullmatch(value):
        raise api_error(
            400,
            "idempotency_key_required",
            "Send an Idempotency-Key header (8-64 characters: letters, digits, - _).",
        )
    return value


def _require_worker(cfg: DataMgmtConfig) -> None:
    if not tasks.worker_status(cfg.backup_dir)["alive"]:
        raise api_error(503, "worker_unavailable", "The data-management worker is not running.")


def _queue(
    cfg: DataMgmtConfig,
    ctx: AdminContext,
    response: Response,
    key: str,
    type_: str,
    *,
    parameters: dict[str, Any],
    backup_id: str | None,
    action: str,
) -> dict[str, Any]:
    store = tasks.TaskStore(cfg.backup_dir)
    existing = store.find_by_key(key)
    if existing is not None:  # a retry of the same click: same task, nothing new queued
        response.status_code = 200
        return tasks.public_view(existing, detail=False)
    _require_worker(cfg)
    try:
        task, created = store.create(
            type_,
            parameters=parameters,
            requested_by="admin-token",
            idempotency_key=key,
            backup_id=backup_id,
        )
    except tasks.QueueFull:
        raise api_error(
            429, "queue_full", "Too many tasks are waiting.", {"Retry-After": "10"}
        ) from None
    if created:
        audit.record(
            cfg.backup_dir,
            action=action,
            result="queued",
            obj=backup_id,
            src_ip=ctx.src_ip,
            task_id=task["task_id"],
            detail=parameters or None,
        )
    else:
        response.status_code = 200
    return tasks.public_view(task, detail=False)


@router.post("/backups", status_code=202)
async def create_backup(
    body: CreateBackupRequest,
    response: Response,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    key = _require_key(idempotency_key)
    params = {
        "note": tasks.clean_text(body.note, 200) or None,
        "quiesce": body.quiesce,
        "include_seed": bool(body.include_seed),
        "trigger": "manual",
    }
    return await run_in_threadpool(
        _queue,
        cfg,
        ctx,
        response,
        key,
        tasks.TYPE_BACKUP,
        parameters=params,
        backup_id=None,
        action="backup.request",
    )


@router.delete("/backups/{backup_id}", status_code=202)
async def delete_backup(
    backup_id: str,
    response: Response,
    confirm: str = Query("", max_length=128, description="must equal the backup id"),
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    key = _require_key(idempotency_key)
    if (
        not catalog.is_valid_id(backup_id)
        or catalog.resolve_dump(cfg.backup_dir, backup_id) is None
    ):
        raise _not_found()
    if confirm != backup_id:
        raise api_error(
            400, "confirmation_mismatch", "Repeat the backup id in `confirm` to delete it."
        )
    return await run_in_threadpool(
        _queue,
        cfg,
        ctx,
        response,
        key,
        tasks.TYPE_DELETE,
        parameters={},
        backup_id=backup_id,
        action="backup.delete.request",
    )


@router.get("/tasks")
async def list_tasks(
    status: str | None = Query(
        None, pattern="^(queued|running|validating|completed|failed|cancelled)$"
    ),
    type: str | None = Query(None, pattern="^(backup|delete|seed_export|restore|cleanup)$"),
    backup_id: str | None = Query(None, max_length=128),
    q: str | None = Query(None, max_length=128),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    items = await run_in_threadpool(
        tasks.TaskStore(cfg.backup_dir).list, status=status, type_=type, backup_id=backup_id
    )
    if q:
        ql = q.lower()
        items = [
            t
            for t in items
            if ql in str(t.get("task_id") or "").lower()
            or ql in str(t.get("backup_id") or "").lower()
            or ql in str(t.get("error_code") or "").lower()
            or ql in str(t.get("type") or "").lower()
        ]
    return {
        "items": [tasks.public_view(t, detail=False) for t in items[offset : offset + limit]],
        "total": len(items),
        "limit": limit,
        "offset": offset,
    }


@router.get("/tasks/{task_id}")
async def task_detail(
    task_id: str,
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    task = await run_in_threadpool(tasks.TaskStore(cfg.backup_dir).get, task_id)
    if task is None:
        raise api_error(404, "task_not_found", "No such task.")
    return tasks.public_view(task, detail=True)


@router.post("/tasks/{task_id}/cancel")
async def cancel_task(
    task_id: str,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    task, accepted = await run_in_threadpool(
        tasks.TaskStore(cfg.backup_dir).request_cancel, task_id
    )
    if task is None:
        raise api_error(404, "task_not_found", "No such task.")
    if not accepted:
        raise api_error(
            409, "not_cancellable", "Only a task that has not started can be cancelled."
        )
    audit.record(
        cfg.backup_dir, action="task.cancel", result="ok", src_ip=ctx.src_ip, task_id=task_id
    )
    return tasks.public_view(task, detail=False)


# ---- audit events --------------------------------------------------------------------------------------
@router.get("/audit-events")
async def audit_events(
    action: str | None = Query(None, max_length=64),
    result: str | None = Query(None, max_length=32),
    q: str | None = Query(None, max_length=128),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    events, total = await run_in_threadpool(
        audit.read_events,
        cfg.backup_dir,
        limit,
        offset,
        action,
        result,
        q,
    )
    return {"items": events, "total": total, "limit": limit, "offset": offset}


# ---- download -------------------------------------------------------------------------------------------
def parse_range(header: str | None, size: int) -> tuple[int, int] | None | str:
    """(start, end) inclusive for a single satisfiable range; None when absent/ignored; "invalid" for 416.

    Multi-range requests are answered with the whole file (allowed by RFC 9110), which keeps this simple.
    """
    if not header or not header.lower().startswith("bytes="):
        return None
    spec = header[6:].strip()
    if "," in spec or "-" not in spec:
        return None
    first, _, last = spec.partition("-")
    try:
        if first == "":  # suffix: the last N bytes
            n = int(last)
            if n <= 0:
                return "invalid"
            return (max(0, size - n), size - 1) if size else "invalid"
        start = int(first)
        end = int(last) if last else size - 1
    except ValueError:
        return None
    if start >= size or end < start:
        return "invalid"
    return (start, min(end, size - 1))


def _iter_file(fh, start: int, length: int):
    try:
        fh.seek(start)
        remaining = length
        while remaining > 0:
            chunk = fh.read(min(STREAM_CHUNK, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
    finally:
        fh.close()


@router.post("/backups/{backup_id}/download-ticket")
async def backup_download_ticket(
    backup_id: str,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Mint a short-lived ticket so the browser can download without a blob: URL (Chrome + HTTP)."""
    backup = await run_in_threadpool(catalog.load_backup, cfg.backup_dir, backup_id)
    if backup is None:
        raise _not_found()
    if backup.status != catalog.STATUS_COMPLETED:
        raise api_error(409, "backup_not_downloadable", f"The backup is {backup.status}.")
    if catalog.resolve_dump(cfg.backup_dir, backup_id) is None:
        raise _not_found()
    ticket, ttl = tickets.mint(cfg.admin_token, tickets.KIND_BACKUP_DUMP, backup_id)
    return {"ticket": ticket, "expires_in": ttl, "kind": tickets.KIND_BACKUP_DUMP}


@router.get("/backups/{backup_id}/download")
async def download_backup(
    backup_id: str,
    request: Request,
    ticket: str | None = Query(None),
    cfg: DataMgmtConfig = Depends(get_config),
):
    ctx = await authorize_download(
        request, cfg, kind=tickets.KIND_BACKUP_DUMP, resource_id=backup_id, ticket=ticket
    )
    backup = await run_in_threadpool(catalog.load_backup, cfg.backup_dir, backup_id)
    if backup is None:
        raise _not_found()
    if backup.status != catalog.STATUS_COMPLETED:
        raise api_error(409, "backup_not_downloadable", f"The backup is {backup.status}.")

    path = catalog.resolve_dump(cfg.backup_dir, backup_id)
    if path is None:
        raise _not_found()
    try:
        fd = os.open(
            path, os.O_RDONLY | os.O_NOFOLLOW
        )  # never follow a symlink swapped in after the checks
    except OSError:
        raise _not_found() from None
    fh = os.fdopen(fd, "rb")
    try:
        st = os.fstat(fh.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise _not_found()
        size = st.st_size
        rng = parse_range(request.headers.get("range"), size)
        if rng == "invalid":
            raise api_error(
                416,
                "range_not_satisfiable",
                "Requested range not satisfiable.",
                {"Content-Range": f"bytes */{size}"},
            )
        start, end = rng if isinstance(rng, tuple) else (0, size - 1)
        length = end - start + 1 if size else 0
        # Fail closed: nobody gets a copy of the data if the download cannot be recorded.
        if not audit.record(
            cfg.backup_dir,
            action="backup.download",
            result="started",
            obj=backup_id,
            src_ip=ctx.src_ip,
            detail={"bytes_from": start, "bytes_to": end, "size": size},
        ):
            raise api_error(
                503,
                "audit_unavailable",
                "Downloads are disabled while the audit log is not writable.",
            )
    except BaseException:
        fh.close()
        raise

    headers = {
        "Content-Length": str(length),
        "Accept-Ranges": "bytes",
        "Content-Disposition": f'attachment; filename="{backup.filename}"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    status = 200
    if isinstance(rng, tuple):
        status = 206
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    # _iter_file closes fh in its finally; avoid BackgroundTask(fh.close) racing the reader.
    return StreamingResponse(
        iterate_in_threadpool(_iter_file(fh, start, length)),
        status_code=status,
        media_type="application/octet-stream",
        headers=headers,
    )


# ---- seed data (companion to schema backups + standalone server exports) --------------------------------
@router.get("/seeds")
async def list_seeds(
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    items = await run_in_threadpool(catalog.list_seeds, cfg.backup_dir)
    return {
        "items": items[offset : offset + limit],
        "total": len(items),
        "limit": limit,
        "offset": offset,
    }


@router.post("/seeds/export", status_code=202)
async def export_seed_to_server(
    response: Response,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Queue a worker task that writes current ops settings as a seed file on the backup volume.

    The API process often cannot write to DATA_MGMT_BACKUP_DIR (only the dm-worker can);
    dumping schema backups already goes through the worker for the same reason.
    """
    key = _require_key(idempotency_key)
    return await run_in_threadpool(
        _queue,
        cfg,
        ctx,
        response,
        key,
        tasks.TYPE_SEED_EXPORT,
        parameters={},
        backup_id=None,
        action="seed.export",
    )



@router.post("/seeds/{seed_id}/download-ticket")
async def seed_download_ticket(
    seed_id: str,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    path = catalog.resolve_seed(cfg.backup_dir, seed_id)
    if path is None:
        raise api_error(404, "seed_not_found", "No such seed data.")
    ticket, ttl = tickets.mint(cfg.admin_token, tickets.KIND_SEED, seed_id)
    return {"ticket": ticket, "expires_in": ttl, "kind": tickets.KIND_SEED}


@router.get("/seeds/{seed_id}/download")
async def download_seed(
    seed_id: str,
    request: Request,
    ticket: str | None = Query(None),
    cfg: DataMgmtConfig = Depends(get_config),
):
    ctx = await authorize_download(
        request, cfg, kind=tickets.KIND_SEED, resource_id=seed_id, ticket=ticket
    )
    path = catalog.resolve_seed(cfg.backup_dir, seed_id)
    if path is None:
        raise api_error(404, "seed_not_found", "No such seed data.")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        raise api_error(404, "seed_not_found", "No such seed data.") from None
    fh = os.fdopen(fd, "rb")
    try:
        st = os.fstat(fh.fileno())
        size = st.st_size
        if not audit.record(
            cfg.backup_dir,
            action="seed.download",
            result="started",
            obj=seed_id,
            src_ip=ctx.src_ip,
            detail={"size": size},
        ):
            raise api_error(
                503,
                "audit_unavailable",
                "Downloads are disabled while the audit log is not writable.",
            )
    except BaseException:
        fh.close()
        raise
    headers = {
        "Content-Length": str(size),
        "Content-Disposition": f'attachment; filename="{seed_id}.seed.json"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    return StreamingResponse(
        iterate_in_threadpool(_iter_file(fh, 0, size)),
        status_code=200,
        media_type="application/octet-stream",
        headers=headers,
    )


@router.post("/backups/{backup_id}/seed/download-ticket")
async def backup_seed_download_ticket(
    backup_id: str,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    return await seed_download_ticket(backup_id, ctx, cfg)


@router.get("/backups/{backup_id}/seed/download")
async def download_backup_seed(
    backup_id: str,
    request: Request,
    ticket: str | None = Query(None),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Download the companion seed JSON that was exported with a schema backup."""
    return await download_seed(backup_id, request, ticket, cfg)


@router.post("/seeds/{seed_id}/import")
async def import_seed_from_server(
    seed_id: str,
    mode: str = Query("merge", pattern="^(empty|merge|replace)$"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Import ops settings from a seed file already stored on the server."""
    import json

    from app.db.database import AsyncSessionLocal
    from app.services.seed_snapshot import import_snapshot

    path = catalog.resolve_seed(cfg.backup_dir, seed_id)
    if path is None:
        raise api_error(404, "seed_not_found", "No such seed data.")

    def read() -> dict[str, Any]:
        raw = path.read_bytes()
        return json.loads(raw.decode("utf-8"))

    try:
        body = await run_in_threadpool(read)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        body = None
    if not isinstance(body, dict):
        audit.record(
            cfg.backup_dir, action="seed.import", result="failed", obj=seed_id, src_ip=ctx.src_ip,
            detail={"mode": mode, "source": "server", "reason": "seed_invalid"},
        )
        raise api_error(400, "seed_invalid", "Seed file is not a valid JSON object.")

    async with AsyncSessionLocal() as session:
        try:
            result = await import_snapshot(session, body, mode=mode)  # type: ignore[arg-type]
            await session.commit()
        except ValueError as exc:
            await session.rollback()
            audit.record(
                cfg.backup_dir, action="seed.import", result="failed", obj=seed_id,
                src_ip=ctx.src_ip, detail={"mode": mode, "source": "server", "reason": "seed_import_failed"},
            )
            raise api_error(400, "seed_import_failed", str(exc)) from None
        except Exception:
            await session.rollback()
            raise

    audit.record(
        cfg.backup_dir,
        action="seed.import",
        result="ok",
        obj=seed_id,
        src_ip=ctx.src_ip,
        detail={"mode": mode, "source": "server"},
    )
    return result


@router.delete("/seeds/{seed_id}", status_code=202)
async def delete_standalone_seed(
    seed_id: str,
    response: Response,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Queue the deletion of a standalone seed file (the worker owns the writable backup volume).

    Refuses when the id still has a schema dump: the companion seed goes with its backup.
    """
    key = _require_key(idempotency_key)
    if catalog.resolve_dump(cfg.backup_dir, seed_id) is not None:
        raise api_error(
            409,
            "seed_attached",
            "This seed belongs to a schema backup; delete the backup to remove both.",
        )
    if catalog.resolve_seed(cfg.backup_dir, seed_id) is None:
        raise api_error(404, "seed_not_found", "No such seed data.")
    return await run_in_threadpool(
        _queue,
        cfg,
        ctx,
        response,
        key,
        tasks.TYPE_DELETE,
        parameters={"kind": "seed"},
        backup_id=seed_id,
        action="seed.delete.request",
    )


# ---- restore (T6) ---------------------------------------------------------------------------------------
class RestoreRequest(BaseModel):
    confirm: str = Field(..., min_length=1, max_length=64)
    note: str | None = Field(None, max_length=200)


@router.post("/backups/{backup_id}/restore", status_code=202)
async def restore_backup(
    backup_id: str,
    body: RestoreRequest,
    response: Response,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Queue a schema restore. Requires DATA_MGMT_ALLOW_RESTORE=1 and the confirm phrase."""
    if not cfg.allow_restore:
        raise api_error(
            403,
            "restore_disabled",
            "Restore is disabled. Set DATA_MGMT_ALLOW_RESTORE=1 after completing the restore drill.",
        )
    if (body.confirm or "").strip() != cfg.restore_confirm_phrase:
        raise api_error(
            400,
            "confirm_mismatch",
            f"Confirmation phrase does not match. Type exactly: {cfg.restore_confirm_phrase}",
        )
    if not catalog.is_valid_id(backup_id) or catalog.resolve_dump(cfg.backup_dir, backup_id) is None:
        raise _not_found()
    backup = await run_in_threadpool(catalog.load_backup, cfg.backup_dir, backup_id)
    if backup is None or backup.status != "completed":
        raise api_error(409, "backup_not_restorable", "Only completed backups can be restored.")

    # refuse if recovery_required / write_lock already held by another restore
    state = _state_for(cfg)
    state.invalidate()
    snap = state.snapshot()
    if snap.get("restore") and snap["restore"].get("phase") in ops_state.BLOCKING_PHASES:
        raise api_error(
            409,
            "system_locked",
            "A restore is already in progress or recovery is required. Clear recovery before retrying.",
        )

    key = _require_key(idempotency_key)
    return await run_in_threadpool(
        _queue,
        cfg,
        ctx,
        response,
        key,
        tasks.TYPE_RESTORE,
        parameters={"note": tasks.clean_text(body.note, 200), "confirm_ok": True},
        backup_id=backup_id,
        action="backup.restore",
    )


# ---- policy (T7; Cron Triggers, design 16) --------------------------------------------------------------
class BackupPolicyPatch(BaseModel):
    enabled: bool | None = None
    cron: str | None = Field(None, max_length=120)
    quiesce: bool | None = None
    include_seed: bool | None = None
    misfire_grace_minutes: int | None = Field(None, ge=0, le=10080)
    max_failures: int | None = Field(None, ge=0, le=10)


class CleanupPolicyPatch(BaseModel):
    enabled: bool | None = None
    cron: str | None = Field(None, max_length=120)
    misfire_grace_minutes: int | None = Field(None, ge=0, le=10080)


class PolicyUpdate(BaseModel):
    backup: BackupPolicyPatch | None = None
    cleanup: CleanupPolicyPatch | None = None
    retention: dict | None = None
    ops_log_retain_days: int | None = Field(None, ge=0, le=3650)
    timeout_seconds: int | None = Field(None, ge=60, le=24 * 3600)


class SchedulePreviewRequest(BaseModel):
    cron: str = Field(..., max_length=120)


def _policy_view(pol: dict[str, Any]) -> dict[str, Any]:
    from app.data_mgmt.config import schedule_min_interval_minutes

    return {
        "policy": pol,
        "next_scheduled_backup": dm_policy.next_trigger_at(pol, "backup"),
        "next_scheduled_cleanup": dm_policy.next_trigger_at(pol, "cleanup"),
        "limits": {"min_interval_minutes": schedule_min_interval_minutes()},
    }


@router.get("/policy")
async def get_policy(
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    return _policy_view(await run_in_threadpool(dm_policy.load_policy, cfg.backup_dir))


@router.put("/policy")
async def put_policy(
    body: PolicyUpdate,
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    from app.core.schedule_rules import ScheduleRuleError
    from app.data_mgmt.config import schedule_min_interval_minutes

    patch = body.model_dump(exclude_unset=True)
    floor = schedule_min_interval_minutes()

    def apply() -> dict[str, Any]:
        with tasks.policy_lock(cfg.backup_dir):  # the worker updates run-time fields of the same file
            current = dm_policy.load_policy(cfg.backup_dir)
            return dm_policy.save_policy(
                cfg.backup_dir, dm_policy.apply_patch(current, patch, min_interval=floor)
            )

    try:
        saved = await run_in_threadpool(apply)
    except ScheduleRuleError as exc:
        raise HTTPException(status_code=400, detail=exc.to_detail()) from None

    warnings: list[dict[str, str]] = []
    for job in dm_policy.JOBS:
        gap = saved["runtime"][job].get("min_gap_minutes")
        if saved[job]["enabled"] and gap and gap < dm_policy.RECOMMENDED_MIN_INTERVAL_MINUTES:
            warnings.append({"job": job, "code": "high_frequency"})
            log.warning(
                "high_frequency_schedule job=%s cron=%r min_gap=%dm recommended>=%dm: every run reads the whole "
                "schema; watch the run_finished/overrun log lines",
                job, saved[job]["cron"], gap, dm_policy.RECOMMENDED_MIN_INTERVAL_MINUTES,
            )
    await run_in_threadpool(
        audit.record,
        cfg.backup_dir,
        action="policy.edit",
        result="ok",
        obj=None,
        src_ip=ctx.src_ip,
        detail={
            "backup": {k: saved["backup"][k] for k in ("enabled", "cron")},
            "cleanup": {k: saved["cleanup"][k] for k in ("enabled", "cron")},
        },
    )
    return {**_policy_view(saved), "warnings": warnings}


@router.post("/schedule/preview")
async def preview_schedule(
    body: SchedulePreviewRequest,
    _: AdminContext = Depends(require_admin),
):
    """Validate a Cron Trigger expression and list its next runs (no side effects; same rules as saving)."""
    from app.core.schedule_rules import preview_cron_trigger
    from app.data_mgmt.config import schedule_min_interval_minutes

    return preview_cron_trigger(
        body.cron,
        min_interval=schedule_min_interval_minutes(),
        recommended_interval=dm_policy.RECOMMENDED_MIN_INTERVAL_MINUTES,
    )


@router.get("/policy/retention-preview")
async def retention_preview(
    _: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    return await run_in_threadpool(dm_policy.retention_preview, cfg.backup_dir)


@router.post("/policy/cleanup", status_code=202)
async def run_cleanup(
    response: Response,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ctx: AdminContext = Depends(require_admin),
    cfg: DataMgmtConfig = Depends(get_config),
):
    """Queue a one-shot retention cleanup (same rules as the preview)."""
    key = _require_key(idempotency_key)
    return await run_in_threadpool(
        _queue,
        cfg,
        ctx,
        response,
        key,
        tasks.TYPE_CLEANUP,
        parameters={},
        backup_id=None,
        action="backup.cleanup",
    )
