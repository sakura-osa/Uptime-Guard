"""The live minutely-statistics threshold: valid values pass through, anything else falls back (and says so once)."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

import app.services.ingest_service as svc
from app.core import runtime_settings

DEFAULT = svc._DEFAULT_MINUTELY_INTERVAL_THRESHOLD_SECONDS


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    svc._reported_threshold_values.clear()
    log = MagicMock()
    monkeypatch.setattr(svc, "log", log)
    return log


def _stored(monkeypatch, value):
    settings = MagicMock()
    if isinstance(value, Exception):
        settings.get.side_effect = value
    else:
        settings.get.return_value = value
    monkeypatch.setattr(runtime_settings, "get_runtime_settings", lambda: settings)
    return settings


@pytest.mark.parametrize(
    ("stored", "expected"),
    [(300, 300.0), (300.0, 300.0), ("900", 900.0), (3600.5, 3600.5), (0, 0.0), ("0", 0.0), (1, 1.0)],
)
def test_valid_values_pass_through_and_zero_disables(monkeypatch, _fresh, stored, expected):
    _stored(monkeypatch, stored)
    assert svc._minutely_interval_threshold_seconds() == expected
    _fresh.warning.assert_not_called()


@pytest.mark.parametrize(
    "stored", [-5, -0.1, "abc", "", float("nan"), float("inf"), float("-inf"), True, False, [], {}, object()]
)
def test_invalid_values_fall_back_to_the_default(monkeypatch, stored):
    _stored(monkeypatch, stored)
    assert svc._minutely_interval_threshold_seconds() == DEFAULT


def test_nan_and_a_stored_true_no_longer_disable_minutely_statistics(monkeypatch):
    for stored in (float("nan"), True):
        _stored(monkeypatch, stored)
        threshold = svc._minutely_interval_threshold_seconds()
        assert threshold > 0 and 120 < threshold, "a 120 s target still gets minutely buckets"


def test_unset_value_is_the_default_without_a_warning(monkeypatch, _fresh):
    _stored(monkeypatch, None)
    assert svc._minutely_interval_threshold_seconds() == DEFAULT
    _fresh.warning.assert_not_called()


def test_unreadable_settings_fall_back_and_warn(monkeypatch, _fresh):
    _stored(monkeypatch, RuntimeError("settings unavailable"))
    assert svc._minutely_interval_threshold_seconds() == DEFAULT
    assert _fresh.warning.call_count == 1


def test_a_persistent_bad_value_is_logged_once_per_distinct_value(monkeypatch, _fresh):
    _stored(monkeypatch, "abc")
    for _ in range(50):  # one ingest per check
        svc._minutely_interval_threshold_seconds()
    assert _fresh.warning.call_count == 1

    _stored(monkeypatch, -1)
    svc._minutely_interval_threshold_seconds()
    assert _fresh.warning.call_count == 2


def test_the_set_of_reported_values_is_bounded(monkeypatch, _fresh):
    for i in range(100):
        _stored(monkeypatch, f"bad-{i}")
        svc._minutely_interval_threshold_seconds()
    assert len(svc._reported_threshold_values) <= 16
