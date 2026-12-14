"""A change key must be a real value: JSON null / empty must never become a change.

Root cause covered here: a JSON null went through str() during extraction and became
the text "None" (a valid-looking key), which then produced bogus CHANGE_DETECTED
events such as "v1 -> None" and "None -> v2" with None in the notification context.
"""

from __future__ import annotations

import asyncio
import itertools
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.checks.change_detection import ChangeDetection, _valid_change_key
from app.checks.content_checker import ContentChecker
from app.core.models.check_result import CheckResult
from app.core.notifications.context import build_context
from app.enums.criteria_type import CriteriaType
from app.enums.status_type import Status


def _extract(body, rule):
    """Run the real extraction layer and return the change key it hands to the checker."""
    checker = ContentChecker.__new__(ContentChecker)
    checker.log = MagicMock()
    text = body if isinstance(body, str) else json.dumps(body)
    return asyncio.run(
        checker._check_multiple_criteria(text, CriteriaType.JSON, [rule], {"name": "t"})
    )[2]


# --------------------------------------------------------------------------
# Extraction layer
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "transform",
    [[], ["trim"], ["lower"], ["upper"], ["remove_prefix:v"], ["trim", "lower"]],
)
def test_json_null_is_no_key_with_or_without_transforms(transform):
    rule = {"name": "tag", "jsonpath": "$.tag_name", "transform": transform}
    assert _extract({"tag_name": None}, rule) is None


def test_json_null_inside_a_join_is_json_null_not_python_none():
    key = _extract({"v": [None, "a"]}, {"name": "v", "jsonpath": "$.v[*]", "join": ","})
    assert key == "null,a"
    assert "None" not in key


def test_json_null_inside_an_all_list_stays_faithful_json():
    assert _extract({"v": [None]}, {"name": "v", "jsonpath": "$.v[*]", "all": True}) == "[null]"


@pytest.mark.parametrize(
    "body, rule, expected",
    [
        ({"v": " 1.2.3 "}, {"name": "v", "jsonpath": "$.v", "transform": ["trim"]}, "1.2.3"),
        ({"v": "v1.2"}, {"name": "v", "jsonpath": "$.v", "transform": ["remove_prefix:v"]}, "1.2"),
        ({"v": 0}, {"name": "v", "jsonpath": "$.v"}, "0"),
        ({"v": False}, {"name": "v", "jsonpath": "$.v"}, "False"),
        ({"v": {"b": 1, "a": 2}}, {"name": "v", "jsonpath": "$.v"}, '{"a": 2, "b": 1}'),
        ({"v": ["a", "b"]}, {"name": "v", "jsonpath": "$.v[*]", "join": ","}, "a,b"),
    ],
)
def test_real_values_keep_their_existing_key_format(body, rule, expected):
    """The fix must not change keys of values that are not null (no mass false changes)."""
    assert _extract(body, rule) == expected


# --------------------------------------------------------------------------
# Whole checker: extraction -> check() -> notification context
# --------------------------------------------------------------------------


def _item(previous):
    return {
        "id": 7, "entity_id": 7, "url": "https://api.example/releases", "name": "release",
        "last_change_key": previous, "criteria_type": "JSON",
        "criteria": [{"name": "tag", "jsonpath": "$.tag_name", "transform": ["trim"]}],
        "check_enabled": True, "notify_enabled": True,
    }


@pytest.fixture
def checker(tmp_path, monkeypatch):
    c = ChangeDetection()
    monkeypatch.setattr(c, "STATE_DIR", tmp_path)
    c.RETRY_COUNT, c.RETRY_DELAY = 1, 0
    return c


def _probe(checker, previous, body):
    """One real probe: the JSON body goes through the real extraction layer."""
    posted = []

    async def fake_fetch(session, url, item, criteria_type, criteria):
        return await checker._check_multiple_criteria(json.dumps(body), CriteriaType.JSON, criteria, item)

    async def fake_post(self, session, item, status, *a, **k):
        posted.append((status, k.get("change_key")))

    with (
        patch.object(checker, "_fetch_and_check", side_effect=fake_fetch),
        patch.object(type(checker), "post_status", fake_post),
    ):
        result = asyncio.run(checker.check(MagicMock(), _item(previous)))
    return result, posted


def test_null_value_never_reports_a_change_and_posts_no_key(checker):
    result, posted = _probe(checker, "v1", {"tag_name": None})

    assert result.status != Status.CHANGE_DETECTED
    assert result.data.get("current_change_key") is None
    assert [s for s, _ in posted if s == Status.CHANGE_DETECTED.value] == []
    assert [k for _, k in posted] == [None], "no key may be posted, so the stored key stays"


def test_release_flapping_through_null_yields_exactly_one_real_change(checker):
    """v1 -> (null) -> v1 -> v2 must report v1->v2 once, never 'None' on either side."""
    stored = "v1"
    changes = []
    for body in ({"tag_name": None}, {"tag_name": "v1"}, {"tag_name": None}, {"tag_name": "v2"}):
        result, posted = _probe(checker, stored, body)
        for status, key in posted:
            if key is not None:  # what ingest would store
                stored = key
        if result.status == Status.CHANGE_DETECTED:
            changes.append(result)

    assert len(changes) == 1
    ctx = build_context({"id": 7, "name": "release", "url": "u"}, changes[0])
    assert (ctx["previous"], ctx["latest"]) == ("v1", "v2")


# --------------------------------------------------------------------------
# Invariant over a grid of previous keys x extraction outcomes
# --------------------------------------------------------------------------

_PREVIOUS = [None, "", "   ", "v1", "None"]
_FETCH = [
    ("body", "m", "v2"), ("body", "m", "v1"), ("body", "m", None), ("body", "m", ""),
    ("body", "m", "  "), (None, "m", "v2"), (None, "m", None), "RAISE",
]


def _grid_probe(tmp_path, previous, outcomes, recover, fail):
    c = ChangeDetection()
    c.STATE_DIR = tmp_path
    c.RETRY_COUNT, c.RETRY_DELAY = len(outcomes), 0

    def on_success(state, *a, **k):
        state["recovered_after"] = 1
        return recover

    c.on_success = on_success
    c.on_failure = lambda *a, **k: fail
    feed = iter(outcomes)

    async def fake_fetch(*a, **k):
        value = next(feed)
        if value == "RAISE":
            raise RuntimeError("boom")
        return value

    posted = []

    async def fake_post(self, session, item, status, *a, **k):
        posted.append(status)

    item = _item(previous)
    with (
        patch.object(c, "_fetch_and_check", side_effect=fake_fetch),
        patch.object(type(c), "post_status", fake_post),
    ):
        return asyncio.run(c.check(MagicMock(), item)), posted


def test_change_detected_always_carries_two_distinct_valid_keys(tmp_path):
    for previous in _PREVIOUS:
        for retries in (1, 2):
            for outcomes in itertools.product(_FETCH, repeat=retries):
                for recover, fail in itertools.product((False, True), repeat=2):
                    result, posted = _grid_probe(tmp_path, previous, list(outcomes), recover, fail)
                    is_change = result.status == Status.CHANGE_DETECTED
                    assert is_change == (Status.CHANGE_DETECTED.value in posted)
                    if is_change:
                        old = result.data["last_change_key"]
                        new = result.data["current_change_key"]
                        assert _valid_change_key(old) and _valid_change_key(new) and old != new
