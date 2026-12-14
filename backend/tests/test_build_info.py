"""Build identity: the image's build-info.json versus operator-provided environment values."""

from __future__ import annotations

import json

import pytest

from app.core.build_info import clean, parse_flag, resolve_build_info
from app.core.env_provider import EnvProvider
from app.core.meta import get_meta


@pytest.fixture(autouse=True)
def _fresh_cache():
    from app.core import build_info

    build_info._read_file.cache_clear()
    yield
    build_info._read_file.cache_clear()


def write_info(tmp_path, **values):
    path = tmp_path / "build-info.json"
    path.write_text(json.dumps(values), encoding="utf-8")
    return path


def test_clean_drops_blank_null_and_unrendered_placeholders():
    assert clean(None) == "" and clean("  ") == "" and clean("null") == ""
    assert clean("{{build_time}}") == ""
    assert clean(" 1.2.3 ") == "1.2.3"


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("true", True),
        ("1", True),
        ("dirty", True),
        ("false", False),
        ("clean", False),
        ("", None),
        ("maybe", None),
    ],
)
def test_parse_flag(raw, expected):
    assert parse_flag(raw) is expected


def test_image_file_is_used_when_the_environment_is_silent(tmp_path):
    path = write_info(
        tmp_path,
        version="1.2.0",
        build_time="2026-10-01T00:00:00Z",
        git_commit="abc123",
        git_dirty="false",
    )
    info = resolve_build_info(EnvProvider({}), path)
    assert (info["version"], info["version_source"]) == ("1.2.0", "image")
    assert info["build_time"] == "2026-10-01T00:00:00Z"
    assert info["git_commit"] == "abc123" and info["git_dirty"] is False
    assert info["overrides"] == []
    assert info["image_info_status"] == "ok"


def test_environment_overrides_but_a_disagreement_is_reported(tmp_path):
    path = write_info(tmp_path, version="1.2.0", build_time="2026-10-01T00:00:00Z")
    info = resolve_build_info(
        EnvProvider({"APP_VERSION": "1.0.1", "BUILD_TIME": "2026-10-03T00:00:00Z"}), path
    )
    assert (info["version"], info["version_source"]) == ("1.0.1", "environment")
    assert {o["field"] for o in info["overrides"]} == {"version", "build_time"}
    assert info["image"]["version"] == "1.2.0"


def test_environment_equal_to_the_image_is_not_an_override(tmp_path):
    path = write_info(tmp_path, version="1.2.0")
    info = resolve_build_info(EnvProvider({"APP_VERSION": "1.2.0"}), path)
    assert info["overrides"] == []


def test_unrendered_template_values_do_not_mask_the_image(tmp_path):
    path = write_info(tmp_path, version="1.2.0", build_time="2026-10-01T00:00:00Z")
    info = resolve_build_info(
        EnvProvider({"APP_VERSION": "{{version}}", "BUILD_TIME": "{{build_time}}"}), path
    )
    assert (info["version"], info["build_time"]) == ("1.2.0", "2026-10-01T00:00:00Z")
    assert info["overrides"] == []


def test_nothing_known_falls_back_to_a_dev_placeholder(tmp_path):
    info = resolve_build_info(EnvProvider({}), tmp_path / "missing.json")
    assert (info["version"], info["version_source"]) == ("0.0.0-dev", "default")
    assert info["build_time"] == "" and info["image_info_status"] == "missing"


def test_invalid_json_is_reported_not_raised(tmp_path):
    path = tmp_path / "build-info.json"
    path.write_text("{not json", encoding="utf-8")
    assert resolve_build_info(EnvProvider({}), path)["image_info_status"] == "invalid"
    path.write_text("[1, 2]", encoding="utf-8")
    from app.core import build_info

    build_info._read_file.cache_clear()
    assert resolve_build_info(EnvProvider({}), path)["image_info_status"] == "invalid"


def test_git_facts_come_from_the_image_first_then_the_baked_environment(tmp_path):
    path = write_info(tmp_path, git_branch="release")
    info = resolve_build_info(
        EnvProvider({"BUILD_GIT_BRANCH": "dev", "BUILD_GIT_COMMIT": "deadbeef"}), path
    )
    assert info["git_branch"] == "release"  # image file wins
    assert info["git_commit"] == "deadbeef"  # environment fills the gap


def test_get_meta_uses_the_image_when_no_override(tmp_path, monkeypatch):
    path = write_info(tmp_path, version="2.0.0", build_time="2026-10-05T00:00:00Z")
    monkeypatch.setenv("BUILD_INFO_FILE", str(path))
    meta = get_meta(EnvProvider({"BUILD_INFO_FILE": str(path), "PRODUCTION_MODE": "Production"}))
    assert meta == {
        "version": "2.0.0",
        "build_time": "2026-10-05T00:00:00Z",
        "production_mode": "Production",
    }
