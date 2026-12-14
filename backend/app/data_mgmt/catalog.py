"""Backup catalog: read the backup directory, interpret manifests, resolve backup ids safely.

Pure functions over a directory; no database and no web framework. Rules (design v1.2, section 4):
  * a backup is `<id>.dump` + `<id>.dump.manifest`; the manifest is published last, so no manifest means the
    dump is incomplete (an interrupted run, or a backup made before atomic publishing existed);
  * `backup_id` is the file stem; only a conservative character set is accepted and the resulting path is
    never a symlink, so an id can never address anything outside the backup directory;
  * nothing here reveals host paths.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import threading
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
DUMP_SUFFIX = ".dump"
MANIFEST_SUFFIX = ".dump.manifest"
CRON_SUFFIX = ".dump.cron.sql"
SEED_SUFFIX = ".seed.json"
MAX_MANIFEST_BYTES = 2 * 1024 * 1024
PRE_RESTORE_SUFFIX = "-target-before-replace"
HASH_CHUNK = 1024 * 1024

# manifest keys that describe table contents / cron jobs, not the backup itself
_SKIP_PREFIXES = ("table.", "seq.", "cronjob")

STATUS_COMPLETED = "completed"
STATUS_INCOMPLETE = "incomplete"
STATUS_CORRUPT = "corrupt"


@dataclass
class Backup:
    backup_id: str
    filename: str
    status: str
    created_at: str | None
    size_bytes: int
    source_db: str | None = None
    schema: str | None = None
    server_version_num: int | None = None
    pg_dump_version: str | None = None
    quiesced: bool | None = None
    alembic: str | None = None
    cron_jobs: int | None = None
    has_cron_sql: bool = False
    has_seed: bool = False
    seed_size_bytes: int | None = None
    trigger: str = "unknown"
    app_version: str | None = None
    app_commit: str | None = None
    note: str | None = None
    checksum: str = "unverified"  # unverified | ok | mismatch
    problems: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# ---- verification cache: a result is only valid for the exact file state it was computed for ----------
_cache_lock = threading.Lock()
_verified: dict[str, tuple[int, int, str]] = {}  # id -> (mtime_ns, size, "ok" | "mismatch")
_MAX_CACHE = 1024


def _cache_get(backup_id: str, st: os.stat_result) -> str | None:
    with _cache_lock:
        hit = _verified.get(backup_id)
    if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
        return hit[2]
    return None


def _cache_put(backup_id: str, st: os.stat_result, result: str) -> None:
    with _cache_lock:
        if len(_verified) >= _MAX_CACHE:
            _verified.clear()
        _verified[backup_id] = (st.st_mtime_ns, st.st_size, result)


def clear_cache() -> None:
    with _cache_lock:
        _verified.clear()
        _seed_meta_cache.clear()


_seed_meta_cache: dict[tuple[str, int, int], dict[str, Any]] = {}
MAX_SEED_META_BYTES = 8 * 1024 * 1024


def read_seed_meta(path: Path, st: os.stat_result) -> dict[str, Any]:
    """The `meta` block of a seed file (app_version, app_commit, exported_at); {} when absent or unreadable.

    Cached by (path, mtime, size): a listing must not re-parse every seed on every poll.
    """
    key = (str(path), st.st_mtime_ns, st.st_size)
    with _cache_lock:
        if key in _seed_meta_cache:
            return _seed_meta_cache[key]
    meta: dict[str, Any] = {}
    if st.st_size <= MAX_SEED_META_BYTES:
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(doc, dict) and isinstance(doc.get("meta"), dict):
                meta = doc["meta"]
        except (OSError, ValueError):
            meta = {}
    with _cache_lock:
        if len(_seed_meta_cache) > 512:
            _seed_meta_cache.clear()
        _seed_meta_cache[key] = meta
    return meta


# ---- ids and paths ------------------------------------------------------------------------------------
def is_valid_id(backup_id: str) -> bool:
    return bool(ID_RE.fullmatch(backup_id or ""))


def _regular_file(path: Path) -> os.stat_result | None:
    """lstat result if `path` is a regular file and NOT a symlink; otherwise None."""
    try:
        st = path.lstat()
    except OSError:
        return None
    return st if stat.S_ISREG(st.st_mode) else None



# Every on-disk artefact that belongs to one backup id (including crash leftovers).
BACKUP_FILE_SUFFIXES = (
    MANIFEST_SUFFIX,
    f"{MANIFEST_SUFFIX}.tmp",
    CRON_SUFFIX,
    SEED_SUFFIX,
    f"{SEED_SUFFIX}.tmp",
    DUMP_SUFFIX,
    f"{DUMP_SUFFIX}.tmp",
)


def backup_file_paths(root: Path, backup_id: str) -> list[Path]:
    """Paths of known companion files for this id (may or may not exist)."""
    if not is_valid_id(backup_id):
        return []
    return [root / f"{backup_id}{suffix}" for suffix in BACKUP_FILE_SUFFIXES]


def remove_backup_files(root: Path, backup_id: str) -> list[str]:
    """Delete every known companion file for this backup id. Returns names removed.

    Order: manifest first (so a crash mid-delete leaves an incomplete, non-restorable dump),
    then cron/seed/tmp, dump last.
    """
    removed: list[str] = []
    for path in backup_file_paths(root, backup_id):
        try:
            if path.is_symlink() or path.is_file():
                path.unlink()
                removed.append(path.name)
        except FileNotFoundError:
            continue
        except OSError:
            raise
    # Sweep any residual `{id}.*` that matches known suffix prefixes (e.g. odd tmp names).
    if is_valid_id(backup_id) and root.is_dir():
        prefix = f"{backup_id}."
        try:
            names = os.listdir(root)
        except OSError:
            names = []
        known_tails = tuple(s.lstrip(".") for s in BACKUP_FILE_SUFFIXES)
        for name in names:
            if not name.startswith(prefix) or name.startswith("."):
                continue
            tail = name[len(prefix) :]
            if tail not in known_tails and not any(
                tail.startswith(t + ".") or tail == t for t in ("dump", "seed", "dump.manifest", "dump.cron")
            ):
                continue
            path = root / name
            if path in {root / f"{backup_id}{s}" for s in BACKUP_FILE_SUFFIXES}:
                continue  # already handled
            try:
                if path.is_symlink() or path.is_file():
                    path.unlink()
                    removed.append(name)
            except FileNotFoundError:
                continue
            except OSError:
                raise
    return removed


def resolve_dump(root: Path, backup_id: str) -> Path | None:
    """Path of `<id>.dump` inside `root`, or None for anything that is not a plain file there.

    "Does not exist", "bad id" and "is a symlink" are deliberately indistinguishable to callers.
    """
    if not is_valid_id(backup_id):
        return None
    path = root / f"{backup_id}{DUMP_SUFFIX}"
    return path if _regular_file(path) else None



def write_seed_file(root: Path, seed_id: str, data: bytes) -> Path:
    """Atomically write `<id>.seed.json` under root. Creates root if needed."""
    if not is_valid_id(seed_id):
        raise ValueError(f"invalid seed id: {seed_id}")
    root.mkdir(parents=True, exist_ok=True)
    path = root / f"{seed_id}{SEED_SUFFIX}"
    tmp = root / f"{seed_id}{SEED_SUFFIX}.tmp"
    try:
        tmp.write_bytes(data)
        tmp.replace(path)
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise
    return path


def resolve_seed(root: Path, seed_id: str) -> Path | None:
    """Path of `<id>.seed.json` inside `root`, or None when missing / not a regular file."""
    if not is_valid_id(seed_id):
        return None
    path = root / f"{seed_id}{SEED_SUFFIX}"
    return path if _regular_file(path) else None


def append_manifest(root: Path, backup_id: str, extra: dict[str, str]) -> None:
    """Append key=value lines to an existing manifest (used after companion seed is written)."""
    if not is_valid_id(backup_id) or not extra:
        return
    path = root / f"{backup_id}{MANIFEST_SUFFIX}"
    if _regular_file(path) is None:
        return
    lines = "".join(f"{k}={v}\n" for k, v in extra.items())
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(lines)


def list_seeds(root: Path) -> list[dict[str, Any]]:
    """Every `*.seed.json` in root: attached to a backup or standalone server export."""
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return []
    out: list[dict[str, Any]] = []
    for name in names:
        if not name.endswith(SEED_SUFFIX) or name.startswith("."):
            continue
        seed_id = name[: -len(SEED_SUFFIX)]
        if not is_valid_id(seed_id):
            continue
        path = root / name
        st = _regular_file(path)
        if st is None:
            continue
        backup = load_backup(root, seed_id) if resolve_dump(root, seed_id) else None
        meta = read_seed_meta(path, st)
        created = None
        if backup and backup.created_at:
            created = backup.created_at
        else:
            created = datetime.fromtimestamp(st.st_mtime, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        out.append(
            {
                "seed_id": seed_id,
                "filename": name,
                "size_bytes": st.st_size,
                "created_at": created,
                "source": "backup" if backup is not None else "standalone",
                "backup_id": backup.backup_id if backup else None,
                "backup_status": backup.status if backup else None,
                "app_version": (backup.app_version if backup else None) or meta.get("app_version") or None,
                "note": backup.note if backup else None,
            }
        )
    out.sort(key=lambda s: (s.get("created_at") or "", s["seed_id"]), reverse=True)
    return out


# ---- manifests ----------------------------------------------------------------------------------------
def parse_manifest(path: Path) -> dict[str, str] | None:
    """key=value lines (without table/sequence/cron detail). None if missing, oversized or unreadable."""
    st = _regular_file(path)
    if st is None or st.st_size > MAX_MANIFEST_BYTES:
        return None
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    out: dict[str, str] = {}
    for line in text.splitlines():
        key, sep, value = line.partition("=")
        if not sep or not key or key.startswith(_SKIP_PREFIXES):
            continue
        out.setdefault(key.strip(), value.strip())
    return out


def _int(value: str | None) -> int | None:
    try:
        return int(value) if value not in (None, "") else None
    except ValueError:
        return None


def _created_at(manifest: dict[str, str], st: os.stat_result) -> str:
    raw = manifest.get("created", "")
    try:
        return (
            datetime.strptime(raw, "%Y%m%dT%H%M%SZ")
            .replace(tzinfo=UTC)
            .strftime("%Y-%m-%dT%H:%M:%SZ")
        )
    except ValueError:
        return datetime.fromtimestamp(st.st_mtime, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_backup(root: Path, backup_id: str) -> Backup | None:
    dump = resolve_dump(root, backup_id)
    if dump is None:
        return None
    st = _regular_file(dump)
    if st is None:  # raced with a delete
        return None
    manifest_path = root / f"{backup_id}{MANIFEST_SUFFIX}"
    manifest = parse_manifest(manifest_path)
    has_cron = _regular_file(root / f"{backup_id}{CRON_SUFFIX}") is not None

    problems: list[str] = []
    if manifest is None:
        status = STATUS_INCOMPLETE if _regular_file(manifest_path) is None else STATUS_CORRUPT
        problems.append("manifest_missing" if status == STATUS_INCOMPLETE else "manifest_invalid")
        manifest = {}
    else:
        status = STATUS_COMPLETED
        if not manifest.get("sha256"):
            status = STATUS_CORRUPT
            problems.append("manifest_invalid")
        expected_size = _int(manifest.get("size_bytes"))
        if expected_size is not None and expected_size != st.st_size:
            status = STATUS_CORRUPT
            problems.append("size_mismatch")

    checksum = _cache_get(backup_id, st) or "unverified"
    if checksum == "mismatch":
        status = STATUS_CORRUPT
        problems.append("checksum_mismatch")

    trigger = manifest.get("trigger") or (
        "pre-restore" if backup_id.endswith(PRE_RESTORE_SUFFIX) else "unknown"
    )
    quiesced = manifest.get("quiesced")
    seed_path = root / f"{backup_id}{SEED_SUFFIX}"
    seed_st = _regular_file(seed_path)
    has_seed_flag = manifest.get("has_seed") == "1" or seed_st is not None
    seed_size = seed_st.st_size if seed_st is not None else _int(manifest.get("seed_size_bytes"))

    return Backup(
        backup_id=backup_id,
        filename=dump.name,
        status=status,
        created_at=_created_at(manifest, st),
        size_bytes=st.st_size,
        source_db=manifest.get("source_db"),
        schema=manifest.get("schema"),
        server_version_num=_int(manifest.get("server_version_num")),
        pg_dump_version=manifest.get("pg_dump_version"),
        quiesced=None if quiesced is None else quiesced == "1",
        alembic=manifest.get("alembic"),
        cron_jobs=_int(manifest.get("cron_jobs")),
        has_cron_sql=has_cron,
        has_seed=bool(has_seed_flag and seed_st is not None),
        seed_size_bytes=seed_size if seed_st is not None else None,
        trigger=trigger[:32],
        app_version=manifest.get("app_version"),
        app_commit=manifest.get("app_commit"),
        note=manifest.get("note"),
        checksum=checksum,
        problems=problems,
    )


def list_backups(root: Path) -> list[Backup]:
    """Every `<id>.dump` directly inside root (hidden names, symlinks and sub-directories are ignored)."""
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return []
    found: list[Backup] = []
    for name in names:
        if not name.endswith(DUMP_SUFFIX) or name.startswith("."):
            continue
        backup = load_backup(root, name[: -len(DUMP_SUFFIX)])
        if backup is not None:
            found.append(backup)
    found.sort(key=lambda b: (b.created_at or "", b.backup_id), reverse=True)
    return found


# ---- checksum -------------------------------------------------------------------------------------------
def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as fh:
        for chunk in iter(lambda: fh.read(HASH_CHUNK), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_checksum(root: Path, backup_id: str) -> dict[str, Any] | None:
    """Recompute the dump's sha256 and compare with the manifest. None when the backup does not exist."""
    dump = resolve_dump(root, backup_id)
    if dump is None:
        return None
    manifest = parse_manifest(root / f"{backup_id}{MANIFEST_SUFFIX}")
    expected = (manifest or {}).get("sha256")
    st = _regular_file(dump)
    if st is None:
        return None
    actual = sha256_of(dump)
    if not expected:
        result = "no_manifest"
    else:
        result = "ok" if actual == expected else "mismatch"
        _cache_put(backup_id, st, result)
    return {
        "backup_id": backup_id,
        "result": result,
        "expected": expected,
        "actual": actual,
        "size_bytes": st.st_size,
        "checks": ["sha256"],
    }
