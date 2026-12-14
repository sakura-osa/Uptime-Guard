"""A new database must start with the application's code defaults.

The baseline migration seeds `system_settings` from a frozen literal. When the code defaults in
app/core/settings_defaults.py change before the first release, update the baseline literal; after
the release, ship an explicit data migration instead and adjust this test deliberately.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

from app.core.settings_defaults import default_settings, flatten_settings

BASELINE = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "36ffff93fbdd_baseline.py"


def load_baseline():
    spec = importlib.util.spec_from_file_location("baseline_36ffff93fbdd", BASELINE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _after_schedule_rules_migration(seed: dict) -> dict:
    """The baseline still seeds `time_windows.<kind>.schedules`; migration c4e9a27b51d8 turns them into `rules` (the
    only stored copy). A new database is baseline + migrations, so compare against that."""
    from app.core.schedule_rules import normalize_schedule_block

    out = dict(seed)
    for kind in ("dnd", "maintenance"):
        schedules = out.pop(f"time_windows.{kind}.schedules", None)
        if schedules is not None:
            block = normalize_schedule_block({"enabled": True, "schedules": schedules}, strict=True)
            out[f"time_windows.{kind}.rules"] = [r.to_dict() for r in block.rules]
    return out


def test_baseline_seed_equals_code_defaults():
    seed = _after_schedule_rules_migration(load_baseline().SEED_SETTINGS)
    expected = flatten_settings(default_settings())
    missing = sorted(set(expected) - set(seed))
    extra = sorted(set(seed) - set(expected))
    different = sorted(k for k in set(seed) & set(expected) if seed[k] != expected[k])
    assert not (missing or extra or different), (
        f"baseline seed differs from code defaults: missing={missing} extra={extra} different={different}"
    )


def test_seed_contains_no_personal_schedule():
    seed = load_baseline().SEED_SETTINGS
    for kind in ("dnd", "maintenance"):
        for line in seed[f"time_windows.{kind}.schedules"]:  # the baseline literal, before the rules migration
            assert " " not in line.strip(), f"{kind} schedule restricts days of the week: {line!r}"
