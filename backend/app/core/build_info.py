"""Build identity of the running image (what was built) versus what the operator configured.

Two sources, deliberately kept apart:

* ``build-info.json`` - written into the image at build time (see the Dockerfile). Immutable, so it
  always describes the image that is actually running.
* environment variables (``APP_VERSION``, ``BUILD_TIME``, ``BUILD_GIT_*``) - may come from the
  image's ``ENV`` *or* be overridden at run time by compose / ``.env``. A stale ``.env`` therefore
  used to make an upgraded image keep reporting its old version.

``resolve_build_info`` merges them (environment wins for ``version`` / ``build_time`` so an
operator can still override on purpose) and records where each value came from and whether an
override disagrees with the image, so the System Information page can say so.
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

from app.core.env_provider import EnvProvider, get_env_provider

BUILD_INFO_FILENAME = "build-info.json"

# field -> environment variables that may carry it (first non-blank wins)
_ENV_KEYS: dict[str, tuple[str, ...]] = {
    "version": ("APP_VERSION", "VERSION"),
    "build_time": ("BUILD_TIME",),
    "git_branch": ("BUILD_GIT_BRANCH", "GIT_BRANCH", "BUILD_BRANCH"),
    "git_commit": ("BUILD_GIT_COMMIT", "GIT_COMMIT", "BUILD_COMMIT"),
    "git_tag": ("BUILD_GIT_TAG", "GIT_TAG", "BUILD_TAG"),
    "git_dirty": ("BUILD_GIT_DIRTY",),
    "i18n_check": ("BUILD_I18N_CHECK",),
}
_PLACEHOLDER = re.compile(r"^\{\{.*\}\}$")  # an unrendered template value such as {{build_time}}
_UNSET_WORDS = {"", "none", "null", "unknown"}


def clean(value: Any) -> str:
    """Normalise an env / JSON value; unset, 'null' and unrendered ``{{x}}`` placeholders become ''."""
    raw = str(value if value is not None else "").strip()
    if raw.lower() in _UNSET_WORDS or _PLACEHOLDER.match(raw):
        return ""
    return raw


def parse_flag(value: Any) -> bool | None:
    raw = clean(value).lower()
    if raw in {"1", "true", "yes", "dirty"}:
        return True
    if raw in {"0", "false", "no", "clean"}:
        return False
    return None


def default_build_info_path(env: EnvProvider | None = None) -> Path:
    e = env or get_env_provider()
    override = clean(e.get("BUILD_INFO_FILE"))
    if override:
        return Path(override)
    # app/core/build_info.py -> parents[2] is the application root (/app in the image)
    return Path(__file__).resolve().parents[2] / BUILD_INFO_FILENAME


@lru_cache(maxsize=8)
def _read_file(path: str) -> tuple[str, dict[str, str]]:
    """Return (status, values); status is ok | missing | invalid. Cached: the file never changes."""
    p = Path(path)
    if not p.is_file():
        return "missing", {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "invalid", {}
    if not isinstance(data, dict):
        return "invalid", {}
    return "ok", {k: clean(v) for k, v in data.items() if isinstance(k, str)}


def read_image_build_info(
    path: Path | str | None = None, env: EnvProvider | None = None
) -> tuple[str, dict[str, str]]:
    return _read_file(str(path or default_build_info_path(env)))


def _from_env(e: EnvProvider, field: str) -> str:
    for name in _ENV_KEYS[field]:
        value = clean(e.get(name))
        if value:
            return value
    return ""


def resolve_build_info(
    env: EnvProvider | None = None, path: Path | str | None = None
) -> dict[str, Any]:
    e = env or get_env_provider()
    status, image = read_image_build_info(path, e)

    out: dict[str, Any] = {"image_info_status": status}
    overrides: list[dict[str, str]] = []

    for field in ("version", "build_time"):
        from_env, from_image = _from_env(e, field), image.get(field, "")
        if from_env:
            out[field], out[f"{field}_source"] = from_env, "environment"
            if from_image and from_image != from_env:
                overrides.append({"field": field, "environment": from_env, "image": from_image})
        elif from_image:
            out[field], out[f"{field}_source"] = from_image, "image"
        else:
            out[field] = "0.0.0-dev" if field == "version" else ""
            out[f"{field}_source"] = "default"

    # Git / i18n facts are only ever stamped at build time: the image file is authoritative,
    # the (baked) environment is the fallback for source checkouts and older images.
    for field in ("git_branch", "git_commit", "git_tag", "i18n_check"):
        out[field] = image.get(field, "") or _from_env(e, field)
    out["git_dirty"] = parse_flag(image.get("git_dirty") or _from_env(e, "git_dirty"))

    out["image"] = {"version": image.get("version", ""), "build_time": image.get("build_time", "")}
    out["overrides"] = overrides
    return out
