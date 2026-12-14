"""Regression tests for ChangeDetection real-change gate and notification context."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.checks.change_detection import ChangeDetection, _valid_change_key
from app.core.models.check_result import CheckResult
from app.core.notifications.context import build_context
from app.enums.change_type import ChangeType
from app.enums.status_type import Status


def _item(
    *,
    last_change_key: str | None = "old-key",
    criteria: list | None = None,
) -> dict:
    return {
        "id": 42,
        "entity_id": 42,
        "url": "https://example.com/page",
        "name": "example",
        "last_change_key": last_change_key,
        "criteria_type": "REGEX",
        "criteria": criteria
        or [{"name": "body", "regex": r"version=(\S+)", "expected": None}],
        "check_enabled": True,
        "notify_enabled": True,
    }


@pytest.fixture
def checker(tmp_path, monkeypatch):
    c = ChangeDetection()
    # Keep alert state off the real filesystem
    monkeypatch.setattr(c, "STATE_DIR", tmp_path / "change_detection")
    c.STATE_DIR.mkdir(parents=True, exist_ok=True)
    c.RETRY_COUNT = 1
    c.RETRY_DELAY = 0
    # Avoid real recovery/failure side effects in unit tests
    monkeypatch.setattr(c, "on_success", lambda *a, **k: False)
    monkeypatch.setattr(c, "on_failure", lambda *a, **k: False)
    return c


def test_real_change_emits_change_detected_with_keys(checker):
    """Valid previous + different extracted key -> CHANGE_DETECTED and data keys."""
    item = _item(last_change_key="v1")
    session = MagicMock()

    async def fake_fetch(*args, **kwargs):
        return ("body version=v2", "matched", "v2")

    async def scenario():
        with (
            patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
            patch.object(checker, "post_status", new_callable=AsyncMock),
        ):
            return await checker.check(session, item)

    result = asyncio.run(scenario())

    assert result is not None
    assert result.status == Status.CHANGE_DETECTED
    assert result.triggered is True
    assert result.event == ChangeType.CHANGE_DETECTION
    assert result.data["last_change_key"] == "v1"
    assert result.data["current_change_key"] == "v2"
    assert result.data["last_change_key"]  # non-empty
    assert result.data["current_change_key"]


def test_bootstrap_no_previous_is_not_change(checker):
    """First valid key is baseline only — never CHANGE_DETECTED."""
    item = _item(last_change_key=None)
    session = MagicMock()

    async def fake_fetch(*args, **kwargs):
        return ("body version=v1", "matched", "v1")

    async def scenario():
        with (
            patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
            patch.object(checker, "post_status", new_callable=AsyncMock),
        ):
            return await checker.check(session, item)

    result = asyncio.run(scenario())

    assert result is not None
    assert result.status == Status.NORMAL
    assert result.triggered is False
    assert "last_change_key" not in (result.data or {})
    assert "current_change_key" not in (result.data or {})


def test_empty_extracted_key_is_not_change(checker):
    """Empty / whitespace extraction must not produce CHANGE_DETECTED."""
    item = _item(last_change_key="v1")
    session = MagicMock()

    async def fake_fetch(*args, **kwargs):
        # content present but key empty after strip -> treated as failed extraction
        return ("body", "matched", "   ")

    async def scenario():
        with (
            patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
            patch.object(checker, "post_status", new_callable=AsyncMock),
        ):
            return await checker.check(session, item)

    result = asyncio.run(scenario())

    assert result is not None
    assert result.status != Status.CHANGE_DETECTED
    assert result.status == Status.ABNORMAL
    assert "current_change_key" not in (result.data or {})


def test_none_extracted_key_is_not_change(checker):
    """None extracted key must not produce CHANGE_DETECTED."""
    item = _item(last_change_key="v1")
    session = MagicMock()

    async def fake_fetch(*args, **kwargs):
        return ("body", "matched", None)

    async def scenario():
        with (
            patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
            patch.object(checker, "post_status", new_callable=AsyncMock),
        ):
            return await checker.check(session, item)

    result = asyncio.run(scenario())

    assert result is not None
    assert result.status != Status.CHANGE_DETECTED
    assert result.status == Status.ABNORMAL


def test_empty_previous_key_is_not_change(checker):
    """Whitespace-only previous key is treated as bootstrap, not a change."""
    item = _item(last_change_key="   ")
    session = MagicMock()

    async def fake_fetch(*args, **kwargs):
        return ("body version=v2", "matched", "v2")

    async def scenario():
        with (
            patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
            patch.object(checker, "post_status", new_callable=AsyncMock),
        ):
            return await checker.check(session, item)

    result = asyncio.run(scenario())

    assert result is not None
    assert result.status != Status.CHANGE_DETECTED
    assert result.status == Status.NORMAL


def test_unchanged_key_is_not_change(checker):
    """Same previous and extracted key -> NORMAL, no change notification."""
    item = _item(last_change_key="v1")
    session = MagicMock()

    async def fake_fetch(*args, **kwargs):
        return ("body version=v1", "matched", "v1")

    async def scenario():
        with (
            patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
            patch.object(checker, "post_status", new_callable=AsyncMock),
        ):
            return await checker.check(session, item)

    result = asyncio.run(scenario())

    assert result is not None
    assert result.status == Status.NORMAL
    assert result.triggered is False


def test_valid_change_key_helper():
    assert _valid_change_key("abc") is True
    assert _valid_change_key("  x  ") is True
    assert _valid_change_key("") is False
    assert _valid_change_key("   ") is False
    assert _valid_change_key(None) is False
    assert _valid_change_key(0) is False
    assert _valid_change_key([]) is False


def test_build_context_exposes_latest_previous_for_real_change():
    """context.py must surface non-None latest/previous from a real change result."""
    entity = {"id": 1, "name": "watch", "url": "https://example.com"}
    result = CheckResult(
        triggered=True,
        status=Status.CHANGE_DETECTED,
        event=ChangeType.CHANGE_DETECTION,
        message="Change Detected",
        data={
            "last_change_key": "prev",
            "current_change_key": "next",
            "title": "Change Detected",
            "content": "prev → next",
        },
    )
    ctx = build_context(entity, result)
    assert ctx["latest"] == "next"
    assert ctx["previous"] == "prev"
    assert ctx["latest"] is not None
    assert ctx["previous"] is not None


def test_build_context_none_when_keys_absent():
    """Without data keys, latest/previous stay None (non-change path)."""
    entity = {"id": 1, "name": "watch", "url": "https://example.com"}
    result = CheckResult(
        triggered=False,
        status=Status.NORMAL,
        event="content_match",
        message="ok",
        data={"title": None, "content": None},
    )
    ctx = build_context(entity, result)
    assert ctx["latest"] is None
    assert ctx["previous"] is None
