"""
Rollout adapter for the shared aggregation kernel (aggregation.py).

Goal: introduce merge_group/compress_blocks into the existing display and
storage code paths WITHOUT risking the currently-working legacy behavior.

Three modes, meant to be stepped through in order over the rollout:

  "legacy"    - old implementation only (new code path never runs). Default.
  "shadow"    - old implementation's result is what gets returned to the
                caller (zero user-facing risk); the new implementation also
                runs, and any difference is logged for offline review via
                parity_check.py. Use this to build confidence before anyone
                sees the new output.
  "shared_v2" - new implementation is authoritative. Any exception in it
                falls back to legacy automatically and is logged loudly --
                this should never silently degrade to a blank/broken bar.

Mode is read per-call (e.g. from a config service / feature flag / percentage
rollout keyed by target_id) so different targets or environments can be at
different rollout stages simultaneously.
"""

from __future__ import annotations

# import logging
from enum import Enum
from typing import Any

from app.core.logger import get_logger
from app.services import aggregation as shared

# `legacy_aggregation` is whatever module currently holds your existing
# compress_blocks/merge_group implementation. Keep it around, unmodified,
# for the duration of the rollout -- do not delete it until "shared_v2" has
# been the active mode in production for a full rollout window with no
# unexplained parity diffs.
from app.services import entity as legacy_aggregation

log = get_logger(__name__)


class RolloutMode(str, Enum):
    LEGACY = "legacy"
    SHADOW = "shadow"
    SHARED_V2 = "shared_v2"


SHARED_V2_TARGET_IDS = {11}
SHADOW_TARGET_IDS = {11}


def get_rollout_mode(target_id: int | None = None) -> RolloutMode:
    """
    Replace this with your actual feature-flag / config lookup (env var,
    DB-backed config table, percentage-of-target_id rollout, etc). Kept as a
    single choke point so the rollout can be adjusted without touching call
    sites.
    """
    # if target_id in SHADOW_TARGET_IDS:
    #     log.debug(f"About to use new compress")
    #     return RolloutMode.SHADOW

    return RolloutMode.SHARED_V2
    # return RolloutMode.LEGACY


def _diff_summary(
    legacy_result: list[dict[str, Any]], new_result: list[dict[str, Any]]
) -> dict[str, Any] | None:
    """
    Compare two compress_blocks outputs and classify the difference. Returns
    None if outputs are equivalent for display purposes.
    """
    log.debug(f"len(legacy_result)={len(legacy_result)}, len(new_result)={len(new_result)}")
    if len(legacy_result) != len(new_result):
        return {
            "kind": "length_mismatch",
            "legacy_len": len(legacy_result),
            "new_len": len(new_result),
        }

    diffs = []
    for i, (old_b, new_b) in enumerate(zip(legacy_result, new_result)):
        if old_b.get("status") != new_b.get("status"):
            diffs.append(
                {
                    "index": i,
                    "is_last_block": i == len(legacy_result) - 1,
                    "legacy_status": old_b.get("status"),
                    "new_status": new_b.get("status"),
                }
            )
    if not diffs:
        return None

    # Heuristic classification: a status diff confined to the LAST block is
    # very likely the intentional trailing-run protection fix, not a bug.
    unexpected = [d for d in diffs if not d["is_last_block"]]
    return {
        "kind": "status_diff",
        "total_diffs": len(diffs),
        "diffs": diffs,
        "likely_expected": len(unexpected) == 0,
    }


def compress_blocks_safe(
    blocks: list[dict[str, Any]],
    max_blocks: int,
    *,
    target_id: int | None = None,
) -> list[dict[str, Any]]:

    # log.debug(f"------------------------------------")
    mode = get_rollout_mode(target_id)

    if mode == RolloutMode.LEGACY:
        return legacy_aggregation.compress_blocks(blocks, max_blocks)

    if mode == RolloutMode.SHADOW:
        log.debug(f"-------------[{target_id}] [{mode}]")

        legacy_result = legacy_aggregation.compress_blocks(blocks, max_blocks)
        log.debug("Got legacy_result")
        try:
            new_result = shared.compress_blocks(blocks, max_blocks)
            log.debug("Got new_result")

            diff = _diff_summary(legacy_result, new_result)
            if diff is not None:
                log.info(
                    "aggregation_shadow_diff",
                    extra={"target_id": target_id, "diff": diff},
                )
        except Exception:
            log.exception("aggregation_shadow_new_impl_raised", extra={"target_id": target_id})
        return legacy_result  # user-facing output unchanged in shadow mode

    # mode == SHARED_V2
    try:
        return shared.compress_blocks(blocks, max_blocks)
    except Exception:
        log.exception("aggregation_shared_v2_fallback_to_legacy", extra={"target_id": target_id})
        return legacy_aggregation.compress_blocks(blocks, max_blocks)


def merge_group_safe(
    group: list[dict[str, Any]],
    *,
    target_id: int | None = None,
) -> dict[str, Any]:
    mode = get_rollout_mode(target_id)

    if mode == RolloutMode.LEGACY:
        return legacy_aggregation.merge_group(group)

    if mode == RolloutMode.SHADOW:
        legacy_result = legacy_aggregation.merge_group(group)
        try:
            new_result = shared.merge_group(group)
            if new_result.get("status") != legacy_result.get("status"):
                log.info(
                    "aggregation_shadow_diff_merge_group",
                    extra={
                        "target_id": target_id,
                        "legacy_status": legacy_result.get("status"),
                        "new_status": new_result.get("status"),
                    },
                )
        except Exception:
            log.exception("aggregation_shadow_new_impl_raised", extra={"target_id": target_id})
        return legacy_result

    try:
        return shared.merge_group(group)
    except Exception:
        log.exception("aggregation_shared_v2_fallback_to_legacy", extra={"target_id": target_id})
        return legacy_aggregation.merge_group(group)
