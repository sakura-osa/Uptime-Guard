"""checkers.log.module_levels: replaced as a whole, DB value wins over defaults."""

import copy

import pytest

from app.core.settings_defaults import (
    apply_db_settings,
    default_settings,
    flatten_settings,
    merge_namespace,
    normalize_module_levels,
    prepare_checkers_patch,
)

DEFAULTS = default_settings()["checkers"]["log"]["module_levels"]


# ---------- saving: removing a row sticks ----------


def test_removing_a_module_persists():
    current = {"log": {"console": {"level": "DEBUG"}, "module_levels": {"app": "DEBUG", "uvicorn": "WARNING"}}}
    data = {"log": {"module_levels": {"app": "DEBUG"}}}
    merged = merge_namespace("checkers", current, data)
    assert merged["log"]["module_levels"] == {"app": "DEBUG"}
    assert merged["log"]["console"] == {"level": "DEBUG"}  # siblings still merge


def test_other_log_patches_leave_module_levels_alone():
    current = {"log": {"module_levels": {"app": "DEBUG"}}}
    merged = merge_namespace("checkers", current, {"log": {"console": {"level": "INFO"}}})
    assert merged["log"]["module_levels"] == {"app": "DEBUG"}
    assert merged["log"]["console"] == {"level": "INFO"}


def test_replace_applies_to_checkers_only():
    merged = merge_namespace("ui", {"log": {"module_levels": {"a": 1}}}, {"log": {"module_levels": {"b": 2}}})
    assert merged["log"]["module_levels"] == {"a": 1, "b": 2}


# ---------- loading: the stored dict replaces the default dict ----------


def test_db_value_replaces_defaults_instead_of_merging():
    assert "uvicorn" in DEFAULTS  # precondition: a default key the admin can remove
    stored = {k: v for k, v in DEFAULTS.items() if k != "uvicorn"}
    flat = flatten_settings({"checkers": {"log": {"module_levels": stored}}})
    loaded = apply_db_settings(default_settings(), flat)
    assert loaded["checkers"]["log"]["module_levels"] == stored
    assert "uvicorn" not in loaded["checkers"]["log"]["module_levels"]


def test_without_a_db_row_defaults_apply():
    loaded = apply_db_settings(default_settings(), {})
    assert loaded["checkers"]["log"]["module_levels"] == DEFAULTS


def test_other_values_still_merge_over_defaults():
    flat = {"checkers.log.console.level": "ERROR"}
    loaded = apply_db_settings(default_settings(), flat)
    assert loaded["checkers"]["log"]["console"]["level"] == "ERROR"
    assert loaded["checkers"]["log"]["file"] == default_settings()["checkers"]["log"]["file"]
    assert loaded["checkers"]["log"]["module_levels"] == DEFAULTS


def test_dotted_logger_names_survive_the_round_trip():
    stored = {"sqlalchemy.engine": "ERROR", "app.services.ingest": "WARNING"}
    flat = flatten_settings({"checkers": {"log": {"module_levels": stored}}})
    assert flat["checkers.log.module_levels"] == stored  # one JSONB value, keys intact
    assert apply_db_settings(default_settings(), flat)["checkers"]["log"]["module_levels"] == stored


# ---------- normalisation ----------


def test_normalize_flattens_strips_and_uppercases():
    assert normalize_module_levels({" app.db ": "debug", "sqlalchemy": {"engine": "warning"}}) == {
        "app.db": "DEBUG",
        "sqlalchemy.engine": "WARNING",
    }


def test_normalize_is_lenient_about_levels_and_drops_blank_names():
    # Unknown levels are not rejected here (runtime falls back to INFO); rejecting
    # would block saving unrelated Checkers settings that carry the stored value.
    assert normalize_module_levels({"app": "verbose", "  ": "INFO"}) == {"app": "VERBOSE"}


def test_normalize_none_means_not_provided():
    assert normalize_module_levels(None) is None
    assert normalize_module_levels({}) == {}


@pytest.mark.parametrize("bad", [[], "app", 3])
def test_normalize_requires_an_object(bad):
    with pytest.raises(ValueError):
        normalize_module_levels(bad)


# ---------- patch preparation ----------


def test_prepare_drops_null_module_levels_and_does_not_mutate_input():
    data = {"retry_count": 3, "log": {"console": {"level": "INFO"}, "module_levels": None}}
    before = copy.deepcopy(data)
    out = prepare_checkers_patch(data)
    assert "module_levels" not in out["log"] and out["log"]["console"] == {"level": "INFO"}
    assert data == before


def test_prepare_normalises_module_levels_and_validates_recovery_notify():
    out = prepare_checkers_patch({"log": {"module_levels": {"app": "info"}}, "recovery_notify": {"http": False}})
    assert out["log"]["module_levels"] == {"app": "INFO"}
    assert out["recovery_notify"] == {"HTTP": False}
    with pytest.raises(ValueError):
        prepare_checkers_patch({"recovery_notify": {"NOPE": True}})


def test_prepare_leaves_unrelated_patches_untouched():
    data = {"retry_count": 3}
    assert prepare_checkers_patch(data) == {"retry_count": 3}
