"""Manual recheck API: group route registration order + watcher/repository hooks.

These tests intentionally stay import-light so they run even when heavy
deps (sqlalchemy, async runtime) are not installed in the unit-test env.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CHECKERS_PY = ROOT / "app" / "api" / "v1" / "checkers.py"
WATCHER_PY = ROOT / "app" / "services" / "watcher.py"
REPO_PY = ROOT / "app" / "db" / "repository.py"
BASE_PY = ROOT / "app" / "checks" / "base.py"


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def test_group_route_is_declared_before_target_ids_route():
    """/{group_ids}/group must appear before /{target_ids} in source."""
    src = _read(CHECKERS_PY)
    group_idx = src.find('@router.get("/{group_ids}/group")')
    targets_idx = src.find('@router.get("/{target_ids}")')
    assert group_idx >= 0, "missing group recheck route"
    assert targets_idx >= 0, "missing target recheck route"
    assert group_idx < targets_idx, "group route must be registered before target_ids"


def test_check_groups_handler_calls_watcher():
    src = _read(CHECKERS_PY)
    assert "async def check_groups" in src
    assert "check_groups(" in src
    assert "Watcher(" in src


def test_watcher_defines_check_groups():
    src = _read(WATCHER_PY)
    assert "async def check_groups(self, group_ids" in src
    assert "get_watch_targets_by_group_ids" in src


def test_repository_defines_get_watch_targets_by_group_ids():
    src = _read(REPO_PY)
    assert "def get_watch_targets_by_group_ids(group_ids" in src
    assert "Entity.group_id.in_(group_ids)" in src


def test_base_checker_exposes_get_watch_targets_by_group_ids():
    src = _read(BASE_PY)
    assert "get_watch_targets_by_group_ids" in src
    assert "async def get_watch_targets_by_group_ids" in src


def test_checkers_module_parses():
    tree = ast.parse(_read(CHECKERS_PY))
    funcs = {
        n.name
        for n in tree.body
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
    }
    assert "check_all" in funcs
    assert "check_groups" in funcs
    assert "check_targets" in funcs
