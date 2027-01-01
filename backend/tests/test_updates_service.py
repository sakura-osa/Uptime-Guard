"""Update-check service: prefs/state normalization and version compare."""

from __future__ import annotations

from app.core.settings_defaults import default_settings
from app.updates.service import (
    is_newer_version,
    normalize_prefs,
    normalize_state,
)


def test_defaults_include_update_check_policy_and_state():
    ui = default_settings()["ui"]
    assert "update_check" in ui
    assert "update_check_state" in ui
    assert ui["update_check"]["mode"] == "cron"
    assert ui["update_check"]["cron"] == "0 2 * * *"
    assert ui["update_check"]["toast_enabled"] is True
    assert ui["update_check_state"]["last_attempt_at"] == 0
    assert ui["update_check_state"]["latest"]["tag"] == ""


def test_normalize_prefs_clamps_and_defaults():
    p = normalize_prefs({"mode": "cron", "cron": "*/15 * * * *"})
    assert p["mode"] == "cron"
    assert p["cron"] == "*/15 * * * *"
    p = normalize_prefs({"mode": "nope", "interval_unit": "hours", "interval_value": 500})
    assert p["mode"] == "cron"
    assert p["interval_value"] == 168
    p = normalize_prefs({"mode": "clock", "interval_unit": "days", "interval_value": 40})
    assert p["mode"] == "cron"
    assert p["interval_value"] == 30
    p = normalize_prefs({"toast_enabled": "false"})
    assert p["toast_enabled"] is False
    p = normalize_prefs({"toast_enabled": "yes"})
    assert p["toast_enabled"] is True
    p = normalize_prefs(None)
    assert p["mode"] == "cron"
    assert p["clock_time"] == "10:30"


def test_normalize_state_shapes_latest():
    s = normalize_state(
        {
            "last_attempt_at": "100",
            "last_error": "boom",
            "latest": {"tag": "v1.2.3", "html_url": "https://example/x", "fetched_at": 5},
        }
    )
    assert s["last_attempt_at"] == 100
    assert s["last_error"] == "boom"
    assert s["latest"]["tag"] == "v1.2.3"
    assert s["latest"]["fetched_at"] == 5
    assert normalize_state(None)["latest"]["tag"] == ""


def test_is_newer_version():
    assert is_newer_version("1.0.0", "1.0.1") is True
    assert is_newer_version("1.0.0", "v1.0.1") is True
    assert is_newer_version("1.2.3", "1.2.3") is False
    assert is_newer_version("2.0.0", "1.9.9") is False
    assert is_newer_version("0.0.6", "0.0.7") is True
    assert is_newer_version("1.0.0-dev", "1.0.1") is True
