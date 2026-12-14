"""Read-only runtime and deployment diagnostics for the System Information page.

All collection logic lives in app/core/system_info.py; this module is only the HTTP edge.
"""

from __future__ import annotations

import gzip
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import PlainTextResponse

from app.core.api_auth import get_api_auth_token
from app.core.system_info import collect_system_info
from app.data_mgmt import tickets
from app.db.database import AsyncSessionLocal, engine
from app.db.url import resolve_database_target

router = APIRouter()

# Matches: [2026-10-27 19:00:00.123] [INFO ] ...
# levelname uses %-5s so short levels may be space-padded; strip before compare.
_LINE_RE = re.compile(
    r"^\[(?P<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\] \[(?P<level>[^\]]+)\]"
)

# Dedicated pool so log IO does not block the asyncio event loop under load.
_LOG_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="syslogs")

# Chunk size when reading plain files from the tail.
_TAIL_CHUNK = 256 * 1024


@router.post("/logs/download-ticket")
async def create_system_log_download_ticket(
    response: Response,
    archive: bool = False,
) -> dict[str, Any]:
    token = get_api_auth_token()
    if not token:
        raise HTTPException(status_code=503, detail="API authentication is not configured")
    response.headers["Cache-Control"] = "no-store"
    resource_id = "archive" if archive else "filtered"
    ticket, ttl = tickets.mint(
        token,
        tickets.KIND_SYSTEM_LOG_DOWNLOAD,
        resource_id,
    )
    return {"ticket": ticket, "expires_in": ttl}


@router.get("")
async def read_system_info(response: Response) -> dict[str, Any]:
    """Operational metadata without credentials or raw environment values.

    SYSTEM_INFO_DETAIL=minimal drops the developer section and host-side paths for hardened setups.
    """
    response.headers["Cache-Control"] = "no-store"
    return await collect_system_info(
        session_factory=AsyncSessionLocal,
        engine=engine,
        target=resolve_database_target(),
    )


def _parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid datetime") from exc


def _log_candidates_newest_first(log_dir: Path, log_file: str) -> list[Path]:
    """Newest → oldest: active file first, then rotation index 1, 2, …"""
    if not log_dir.exists():
        return []
    files = [p for p in log_dir.glob(f"{log_file}.*") if p.is_file()]
    active = log_dir / log_file
    if active.is_file():
        files.append(active)

    def sort_key(path: Path):
        name = path.name
        if name == log_file:
            return (0, 0, name)  # active = newest
        rest = name[len(log_file) + 1 :]
        if rest.endswith(".gz"):
            rest = rest[:-3]
        try:
            idx = int(rest)
        except ValueError:
            idx = 10**9
        # Lower rotation index = newer
        return (1, idx, name)

    return sorted(files, key=sort_key)


def _parse_line(
    line: str,
    *,
    selected_level: str,
    start_dt: datetime | None,
    end_dt: datetime | None,
    before_dt: datetime | None,
) -> tuple[datetime, str, str] | None:
    """Return (stamp, level, line) if the line matches filters, else None.

    `before_dt` is exclusive: only stamps strictly older than it are kept (pagination cursor).
    """
    if selected_level != "ALL":
        # Level field starts around offset 26: "[YYYY-MM-DD HH:MM:SS.mmm] ["
        head = line[:48] if len(line) > 48 else line
        if selected_level not in head:
            return None

    match = _LINE_RE.match(line)
    if not match:
        return None
    try:
        stamp = datetime.fromisoformat(match.group("ts"))
    except ValueError:
        return None
    record_level = match.group("level").strip().upper()
    if selected_level != "ALL" and record_level != selected_level:
        return None
    if before_dt and stamp >= before_dt:
        return None
    if start_dt and stamp < start_dt:
        return None
    if end_dt and stamp > end_dt:
        return None
    return stamp, record_level, line.rstrip("\n")


def _sanitize_log_text(text: str) -> str:
    """Make log text safe for JSON transport and browser display.

    Strips NUL and other C0 controls (keeps tab). Replaces lone surrogates
    that would break JSON serialization under strict encoders.
    """
    if not text:
        return ""
    out: list[str] = []
    for ch in text:
        o = ord(ch)
        if ch == "\t" or o >= 32:
            # Drop lone UTF-16 surrogates (U+D800–U+DFFF)
            if 0xD800 <= o <= 0xDFFF:
                out.append("\uFFFD")
            else:
                out.append(ch)
        else:
            out.append("\uFFFD")
    return "".join(out)


def _strip_log_header(line: str) -> str:
    """Drop the leading ``[ts] [level]`` so the UI body column is not redundant.

    Download still uses the full original line; this is only for the JSON view.
    """
    match = _LINE_RE.match(line)
    if not match:
        return line.rstrip("\n")
    return line[match.end() :].lstrip(" ")


def _iter_plain_lines_from_tail(path: Path):
    """Yield complete lines from a plain text file, newest first."""
    size = path.stat().st_size
    if size == 0:
        return

    with open(path, "rb") as fh:
        pos = size
        carry = b""
        while pos > 0:
            read_at = max(0, pos - _TAIL_CHUNK)
            fh.seek(read_at)
            chunk = fh.read(pos - read_at)
            pos = read_at
            data = chunk + carry
            parts = data.split(b"\n")
            if pos > 0:
                carry = parts[0]
                parts = parts[1:]
            else:
                carry = b""
            for raw in reversed(parts):
                if not raw:
                    continue
                try:
                    yield raw.decode("utf-8", errors="replace")
                except Exception:
                    continue
        if carry:
            try:
                yield carry.decode("utf-8", errors="replace")
            except Exception:
                pass


def _iter_gzip_lines_newest_first(path: Path):
    """Gzip has no efficient tail seek; load lines then yield newest first."""
    try:
        with gzip.open(path, "rt", encoding="utf-8", errors="replace") as stream:
            lines = stream.readlines()
    except (OSError, EOFError, gzip.BadGzipFile):
        return
    for line in reversed(lines):
        text = line.rstrip("\n")
        if text:
            yield text


def _collect_records(
    candidates: list[Path],
    *,
    selected_level: str,
    start_dt: datetime | None,
    end_dt: datetime | None,
    before_dt: datetime | None,
    limit: int,
) -> list[tuple[datetime, str, str]]:
    """Scan newest files first; stop as soon as `limit` matches are found.

    Returned list is oldest → newest (UI order).
    """
    matched: list[tuple[datetime, str, str]] = []  # newest first while collecting

    for path in candidates:
        if len(matched) >= limit:
            break
        try:
            if path.suffix == ".gz":
                line_iter = _iter_gzip_lines_newest_first(path)
            else:
                line_iter = _iter_plain_lines_from_tail(path)
        except OSError:
            continue

        file_newest_stamp: datetime | None = None

        for line in line_iter:
            if len(matched) >= limit:
                break
            rec = _parse_line(
                line,
                selected_level=selected_level,
                start_dt=start_dt,
                end_dt=end_dt,
                before_dt=before_dt,
            )
            if rec is None:
                if file_newest_stamp is None and start_dt is not None:
                    m = _LINE_RE.match(line)
                    if m:
                        try:
                            file_newest_stamp = datetime.fromisoformat(m.group("ts"))
                        except ValueError:
                            pass
                continue

            stamp, level, text = rec
            if file_newest_stamp is None:
                file_newest_stamp = stamp
            matched.append((stamp, level, text))

        # If this file's newest entry is older than the requested start window,
        # older rotated files cannot contribute — stop.
        if start_dt is not None and file_newest_stamp is not None and file_newest_stamp < start_dt:
            break

    matched.reverse()
    return matched


def _run_query(
    *,
    start: str | None,
    end: str | None,
    before: str | None,
    level: str,
    limit: int,
    download: bool,
) -> dict[str, Any] | PlainTextResponse:
    from app.core.logging_config import LOG_DIR, LOG_FILE

    allowed = {"ALL", "DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}
    selected_level = (level or "ALL").upper()
    if selected_level not in allowed:
        raise HTTPException(status_code=400, detail="Invalid log level")
    # UI pages stay modest; filtered download can pull a much larger matching set.
    limit = max(1, min(int(limit), 5000 if not download else 200_000))

    start_dt, end_dt = _parse_dt(start), _parse_dt(end)
    # Pagination cursor: exclusive upper bound (records strictly older than this).
    before_dt = _parse_dt(before) if not download else None
    if start_dt and end_dt and start_dt > end_dt:
        raise HTTPException(status_code=400, detail="Start must not be after end")
    if before_dt and start_dt and before_dt <= start_dt:
        # Cursor already at/before the filter window → empty page
        if download:
            return PlainTextResponse(
                content="",
                media_type="text/plain; charset=utf-8",
                headers={
                    "Content-Disposition": 'attachment; filename="uptime-guard.log"',
                    "Cache-Control": "no-store",
                },
            )
        return {"items": [], "count": 0, "has_more": False}

    candidates = _log_candidates_newest_first(Path(LOG_DIR), LOG_FILE)
    records = _collect_records(
        candidates,
        selected_level=selected_level,
        start_dt=start_dt,
        end_dt=end_dt,
        before_dt=before_dt,
        limit=limit,
    )

    if download:
        text = "\n".join(line for _, _, line in records)
        body = text + ("\n" if text else "")
        return PlainTextResponse(
            content=body,
            media_type="text/plain; charset=utf-8",
            headers={
                "Content-Disposition": 'attachment; filename="uptime-guard.log"',
                "Cache-Control": "no-store",
            },
        )

    # Full page ⇒ likely more older rows exist (client can request with before=oldest).
    has_more = len(records) >= limit
    items = []
    for ts, lvl, line in records:
        try:
            # UI already shows timestamp + level in their own columns — strip the
            # duplicated "[ts] [level]" prefix so the body column is the rest only.
            body = _strip_log_header(line)
            items.append(
                {
                    "timestamp": ts.isoformat(timespec="milliseconds"),
                    "level": lvl,
                    "text": _sanitize_log_text(body),
                }
            )
        except Exception:
            # Skip a single pathological line rather than failing the whole page.
            continue
    return {
        "items": items,
        "count": len(items),
        "has_more": has_more,
    }


@router.get("/logs")
async def read_system_logs(
    response: Response,
    start: str | None = None,
    end: str | None = None,
    before: str | None = None,
    level: str = "ALL",
    limit: int = 1000,
    download: bool = False,
):
    """Read application log records from the configured log directory.

    Scans newest files first and stops once `limit` matches are collected.
    Pass `before` (ISO timestamp, exclusive) to page older batches: the client
    sends the oldest currently-visible timestamp to load the previous page.

    Set ``download=true`` to receive a plain-text attachment of matching lines
    (filtered "current view" export, up to a high row cap).
    """
    import asyncio

    response.headers["Cache-Control"] = "no-store"
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(
        _LOG_EXECUTOR,
        lambda: _run_query(
            start=start,
            end=end,
            before=before,
            level=level,
            limit=limit,
            download=download,
        ),
    )


def _build_log_archive() -> tuple[bytes, str]:
    """Zip active + rotated log files (including .gz) under LOG_DIR."""
    import io
    import zipfile

    from app.core.logging_config import LOG_DIR, LOG_FILE

    log_dir = Path(LOG_DIR)
    if not log_dir.exists():
        raise HTTPException(status_code=404, detail="Log directory not found")

    files = [p for p in log_dir.glob(f"{LOG_FILE}.*") if p.is_file()]
    active = log_dir / LOG_FILE
    if active.is_file():
        files.append(active)
    if not files:
        raise HTTPException(status_code=404, detail="No log files found")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(files, key=lambda p: p.name):
            try:
                # Store under the basename only (no absolute paths).
                zf.write(path, arcname=path.name)
            except OSError:
                continue
    data = buf.getvalue()
    if not data:
        raise HTTPException(status_code=500, detail="Failed to build log archive")
    return data, "uptime-guard-logs.zip"


@router.get("/logs/archive")
async def download_log_archive(response: Response):
    """Download all application log files (active + rotated / gzipped) as a ZIP."""
    import asyncio

    from fastapi.responses import Response as RawResponse

    response.headers["Cache-Control"] = "no-store"
    loop = asyncio.get_running_loop()
    data, filename = await loop.run_in_executor(_LOG_EXECUTOR, _build_log_archive)
    return RawResponse(
        content=data,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )
