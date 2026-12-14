"""checkers.recovery_notify: per-type overrides, validated and replaced as a whole."""

import pytest

from app.core.settings_defaults import (
    default_settings,
    deep_merge,
    flatten_settings,
    merge_namespace,
    normalize_recovery_notify,
    normalize_proxies,
    prepare_checkers_patch,
    unflatten_settings,
)
from app.enums.check_type import CHECK_TYPE_DESCRIPTIONS, CheckType, list_check_types


# ---------- check types served to the admin UI ----------


def test_every_check_type_has_a_description():
    # Fails when a CheckType is added without a line in CHECK_TYPE_DESCRIPTIONS.
    missing = [ct.value for ct in CheckType if not CHECK_TYPE_DESCRIPTIONS.get(ct)]
    assert missing == []


def test_list_check_types_follows_the_enum():
    items = list_check_types()
    assert [i["value"] for i in items] == [ct.value for ct in CheckType]
    assert all(set(i) == {"value", "description"} for i in items)


# ---------- defaults / validation ----------


def test_default_is_no_overrides():
    assert default_settings()["checkers"]["recovery_notify"] == {}


def test_normalize_uppercases_and_dedupes_keys():
    assert normalize_recovery_notify({"http_latency": False, " HTTP ": True}) == {
        "HTTP_LATENCY": False,
        "HTTP": True,
    }


def test_normalize_empty_or_none_means_no_overrides():
    assert normalize_recovery_notify(None) == {}
    assert normalize_recovery_notify({}) == {}


def test_normalize_rejects_unknown_type_and_lists_valid_ones():
    with pytest.raises(ValueError) as e:
        normalize_recovery_notify({"HTTP_LATENCEY": False})
    assert "HTTP_LATENCEY" in str(e.value) and "HTTP_LATENCY" in str(e.value)


@pytest.mark.parametrize("bad", ["false", 0, 1, None, "true"])
def test_normalize_requires_real_booleans(bad):
    with pytest.raises(ValueError):
        normalize_recovery_notify({"HTTP": bad})


@pytest.mark.parametrize("bad", [[], "HTTP", 3])
def test_normalize_requires_an_object(bad):
    with pytest.raises(ValueError):
        normalize_recovery_notify(bad)


# ---------- saving: the list is replaced, so removing a row sticks ----------


def test_removing_a_row_persists():
    current = {"retry_count": 3, "recovery_notify": {"HTTP": False, "TCP_PORT": False}}
    merged = merge_namespace("checkers", current, {"recovery_notify": {"HTTP": False}})
    assert merged["recovery_notify"] == {"HTTP": False}
    assert merged["retry_count"] == 3  # everything else still merges


def test_clearing_all_rows_deletes_every_db_row():
    current = {"recovery_notify": {"HTTP": False}}
    merged = merge_namespace("checkers", current, {"recovery_notify": {}})
    assert merged["recovery_notify"] == {}
    assert not [k for k in flatten_settings({"checkers": merged}) if "recovery_notify" in k]


def test_other_patches_leave_the_list_alone():
    current = {"recovery_notify": {"HTTP": False}}
    merged = merge_namespace("checkers", current, {"retry_count": 5})
    assert merged["recovery_notify"] == {"HTTP": False}


def test_replace_applies_to_checkers_only():
    merged = merge_namespace("ui", {"recovery_notify": {"a": 1}}, {"recovery_notify": {"b": 2}})
    assert merged["recovery_notify"] == {"a": 1, "b": 2}  # normal deep merge elsewhere


def test_overrides_round_trip_through_flat_rows():
    saved = merge_namespace("checkers", {}, {"recovery_notify": {"HTTP_LATENCY": False}})
    flat = flatten_settings({"checkers": saved})
    assert flat["checkers.recovery_notify.HTTP_LATENCY"] is False
    loaded = deep_merge(default_settings(), unflatten_settings(flat))
    assert loaded["checkers"]["recovery_notify"] == {"HTTP_LATENCY": False}


# ---------- proxy settings: stable IDs and optional display names ----------



def test_proxy_normalization_preserves_existing_ids_and_optional_names():
    proxies = normalize_proxies([
        {
            "id": "legacy-proxy-id",
            "name": "  ",
            "url": " http://proxy.example:7890 ",
            "enabled": True,
            "is_default": False,
        }
    ])
    assert proxies == [{
        "id": "legacy-proxy-id",
        "name": "",
        "url": "http://proxy.example:7890",
        "enabled": True,
        "is_default": False,
    }]


def test_proxy_normalization_generates_id_only_when_missing():
    proxies = normalize_proxies([
        {"name": "Proxy", "url": "http://proxy.example:7890"}
    ])
    assert proxies[0]["id"].startswith("px_")
    assert proxies[0]["name"] == "Proxy"
    assert proxies[0]["enabled"] is True
    assert proxies[0]["is_default"] is False


def test_proxy_patch_null_keeps_stored_value_by_omitting_field():
    assert "proxies" not in prepare_checkers_patch({"proxies": None})


def test_proxy_normalization_rejects_duplicate_ids_and_multiple_defaults():
    base = {"id": "same", "url": "http://proxy.example:7890"}
    with pytest.raises(ValueError, match="must be unique"):
        normalize_proxies([base, {**base, "url": "http://other.example:7890"}])
    with pytest.raises(ValueError, match="only one default"):
        normalize_proxies([
            {"id": "one", "url": "http://one.example:7890", "is_default": True},
            {"id": "two", "url": "http://two.example:7890", "is_default": True},
        ])


def test_proxy_normalization_rejects_invalid_url():
    with pytest.raises(ValueError, match="valid scheme and host"):
        normalize_proxies([{"id": "bad", "url": "not-a-url"}])
