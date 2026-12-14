"""Regression: every registered checker must be a BaseChecker subclass.

A mis-placed @register_checker (e.g. decorating a helper function instead of
the checker class) puts a callable that is not a class into CHECKER_REGISTRY.
Watcher then does ``checker = checker_class()`` and blows up with:

    TypeError: _json_value_text() missing 1 required positional argument: 'value'

That exact failure shipped on CONTENT_MATCH when the decorator was left on
_json_value_text. These tests lock the contract so it cannot happen again for
any registered type.
"""

from __future__ import annotations

import inspect

import pytest

# Importing the package runs auto-registration for every checker module.
import app.checks  # noqa: F401
from app.checks.base import CHECKER_REGISTRY, BaseChecker
from app.enums.check_type import CheckType
from app.services.watcher import Watcher


def test_registry_is_populated():
    assert CHECKER_REGISTRY, "no checkers registered — auto-import failed"


def test_every_registry_entry_is_a_basechecker_subclass():
    bad = []
    for key, value in sorted(CHECKER_REGISTRY.items(), key=lambda kv: str(kv[0])):
        if not (isinstance(value, type) and issubclass(value, BaseChecker)):
            bad.append(
                f"{key!r} -> {value!r} "
                f"(type={type(value).__name__}, isclass={inspect.isclass(value)})"
            )
    assert bad == [], (
        "CHECKER_REGISTRY must map check types to BaseChecker subclasses; "
        "a non-class entry means @register_checker was applied to the wrong object:\n  "
        + "\n  ".join(bad)
    )


def test_content_match_registers_content_checker_class():
    """The specific regression: CONTENT_MATCH must be ContentChecker, not a helper."""
    from app.checks.content_checker import ContentChecker

    registered = CHECKER_REGISTRY.get(CheckType.CONTENT_MATCH.value)
    assert registered is ContentChecker
    assert isinstance(registered, type)
    assert issubclass(registered, BaseChecker)


def test_watcher_can_instantiate_every_registered_checker():
    """Mirrors watcher.check_target: checker_class() must not raise TypeError."""
    watcher = Watcher()
    failures = []
    for check_type in list(CHECKER_REGISTRY.keys()) + [None, "HTTP", "CONTENT_MATCH"]:
        item = {"id": 1, "name": "registry-smoke", "check_type": check_type, "interval": 60}
        checker_class, resolved = watcher._resolve_checker(item)
        try:
            instance = checker_class()
        except TypeError as e:
            failures.append(f"check_type={check_type!r} resolved={resolved!r}: {e}")
            continue
        if not isinstance(instance, BaseChecker):
            failures.append(
                f"check_type={check_type!r} resolved={resolved!r}: "
                f"instance is {type(instance).__name__}, not BaseChecker"
            )
    assert failures == [], "Watcher could not instantiate registered checkers:\n  " + "\n  ".join(
        failures
    )


@pytest.mark.parametrize("check_type", [ct.value for ct in CheckType])
def test_known_check_types_resolve_to_instantiable_classes(check_type):
    """Every CheckType enum member either has a real checker or falls back cleanly."""
    watcher = Watcher()
    item = {"id": 1, "name": "enum-smoke", "check_type": check_type, "interval": 60}
    checker_class, _ = watcher._resolve_checker(item)
    assert isinstance(checker_class, type)
    assert issubclass(checker_class, BaseChecker)
    instance = checker_class()
    assert isinstance(instance, BaseChecker)
