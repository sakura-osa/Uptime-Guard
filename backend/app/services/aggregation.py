"""
Shared aggregation kernel.

This module is the single source of truth for status priority rules used by:
  - the display-layer compression (compress_blocks, count-based grouping)
  - the storage-layer pre-aggregation (stat_minutely/hourly/daily, time-aligned bucketing)

Both call sites MUST use the same STATUS_PRIORITY / NORMAL_LIKE_STATUSES /
LATENCY_SKIP_STATUSES definitions to avoid the kind of front/back-end priority
drift found during review (frontend previously had ABNORMAL and CHANGE_DETECTED
in the wrong order, and was missing DND entirely).

The JS counterpart (frontend/src/aggregation.js) must be kept in sync manually
with this file until a codegen step is introduced. See DESIGN.md section 5.
"""

from __future__ import annotations

import math
from enum import IntEnum
from typing import Any

from app.enums.status_type import Status

# Order matters: earlier entries win ties against later entries when
# multiple bad statuses appear in the same group/bucket.
_MERGE_STATUS_PRIORITY: tuple[int, ...] = (
    Status.CHANGE_DETECTED.value,
    Status.ABNORMAL.value,
    Status.MAINTENANCE.value,
    Status.PAUSED.value,
    Status.MUTED.value,
    Status.DND.value,
    Status.UNKNOWN.value,
)

_MERGE_STATUS_RANK: dict[int, int] = {code: i for i, code in enumerate(_MERGE_STATUS_PRIORITY)}
_MERGE_STATUS_RANK_DEFAULT: int = len(_MERGE_STATUS_PRIORITY)

# Statuses counted as "normal-like" for KPI purposes even though MUTED also
# ranks as a "bad status" for display-priority purposes (it can still visually
# override NORMAL in a merged block, e.g. to show "checks are muted here").
_MERGE_NORMAL_LIKE_STATUSES: tuple[int, ...] = (Status.NORMAL.value, Status.MUTED.value)

# No real probe happens during these statuses -> exclude from latency stats.
_LATENCY_SKIP_STATUSES: frozenset[int] = frozenset(
    {Status.MAINTENANCE.value, Status.PAUSED.value, Status.UNKNOWN.value}
)


def _block_status(block: dict[str, Any]) -> int:
    return int(block["status"])


def _block_weight(block: dict[str, Any]) -> int:
    """
    Weight MUST be preserved and correctly propagated across every layer of
    aggregation (raw point -> minutely -> hourly -> daily -> display group).
    Resetting weight to 1 on an already-merged block breaks the associativity
    property the whole design depends on. See DESIGN.md section 5.

    A weight of exactly 0 is a legitimate value, not malformed data: it is
    how staleness.py's UNKNOWN gap-placeholder segments represent "zero real
    checks happened during this window" (see staleness.py sweep_stale_targets).
    Only negative values or values that fail to parse are defensive-clamped
    to 1 -- clamping 0 up to 1 would silently inflate `count` for every gap
    segment folded into a stat bucket, corrupting the "number of real checks"
    semantics that abnormal_count/normal_count/count are meant to carry.
    """
    try:
        n = int(block.get("count", block.get("weight", 1)))
    except (TypeError, ValueError):
        return 1
    return n if n >= 0 else 1


def _extract_ms(block: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        value = block.get(key)
        if value is not None:
            try:
                return float(value)
            except (TypeError, ValueError):
                continue
    return None


def merge_group(group: list[dict[str, Any]]) -> dict[str, Any]:
    """
    Collapse a window of points (raw heartbeats OR already-merged blocks) into
    one merged block.

    This function is deliberately input-agnostic: it only relies on the
    generic shape {status, count/weight, time, latency_*, message}, so it can
    be called at any layer:
      - merge_group([raw1, raw2, raw3])                     -> compress raw points
      - merge_group([existing_minutely_bucket, new_raw])    -> incremental upsert
      - merge_group([60 minutely_buckets])                  -> roll up to hourly

    Associativity: as long as `count` is propagated correctly, merging in any
    grouping/order produces identical status/count/latency_avg_ms results.
    Covered by test_aggregation.py::test_associativity.
    """
    if not group:
        raise ValueError("merge_group requires a non-empty group")

    start_time = group[0].get("start_time") or group[0].get("time")
    end_time = group[-1].get("time")

    selected = group[-1]
    selected_rank = _MERGE_STATUS_RANK_DEFAULT

    total_w = 0
    abnormal_w = 0
    cd_w = 0
    normal_w = 0
    maintenance_w = 0
    paused_w = 0

    last_non_empty_message: str | None = None

    avg_samples: list[tuple[float, int]] = []
    max_candidates: list[float] = []
    min_candidates: list[float] = []
    last_ms: float | None = None

    for b in group:
        status = _block_status(b)
        weight = _block_weight(b)

        # --- status priority: single dict lookup, no exceptions on hot path ---
        rank = _MERGE_STATUS_RANK.get(status, _MERGE_STATUS_RANK_DEFAULT)
        if rank < selected_rank:
            selected = b
            selected_rank = rank

        # --- weighted counters (exact, independent of tie-break selection) ---
        #
        # IMPORTANT: when `b` is itself an already-merged block (minutely
        # bucket, hourly bucket, ...), it only carries ONE representative
        # `status` field even though its weight may cover many underlying
        # points of mixed statuses. Deriving abnormal/cd/normal counts from
        # that single status would silently attribute the block's ENTIRE
        # weight to whichever status happened to win tie-break selection at
        # the previous layer -- breaking associativity (a bug caught by
        # test_associativity_status_and_latency during review). Merged
        # blocks must instead carry their precise breakdown forward via the
        # abnormal_count/cd_count/normal_count fields; only raw points
        # (which have no such fields) fall back to deriving from `status`.
        total_w += weight
        if "abnormal_count" in b:
            abnormal_w += b["abnormal_count"]
        elif status == Status.ABNORMAL.value:
            abnormal_w += weight
        if "cd_count" in b:
            cd_w += b["cd_count"]
        elif status == Status.CHANGE_DETECTED.value:
            cd_w += weight
        if "normal_count" in b:
            normal_w += b["normal_count"]
        elif status in _MERGE_NORMAL_LIKE_STATUSES:
            normal_w += weight
        if "maintenance_count" in b:
            maintenance_w += b["maintenance_count"]
        elif status == Status.MAINTENANCE.value:
            maintenance_w += weight
        if "paused_count" in b:
            paused_w += b["paused_count"]
        elif status == Status.PAUSED.value:
            paused_w += weight

        # --- message fallback: last non-empty message seen in the window ---
        message = b.get("message")
        if isinstance(message, str) and message.strip():
            last_non_empty_message = message

        # --- latency: skip statuses with no real probe ---
        # A merged bucket can have a skip-status representative while still
        # containing real probes (e.g. NORMAL + MAINTENANCE). Use the precise
        # status breakdown carried by merged blocks instead of the
        # representative status in that case. Raw points still use status.
        if "normal_count" in b or "abnormal_count" in b or "cd_count" in b:
            eligible_count = (
                b.get("normal_count", 0) + b.get("abnormal_count", 0) + b.get("cd_count", 0)
            )
            if eligible_count <= 0:
                continue
        elif status in _LATENCY_SKIP_STATUSES:
            continue

        avg_v = _extract_ms(b, "latency_avg_ms", "response_time_ms", "latency_last_ms")
        max_v = _extract_ms(b, "latency_max_ms", "response_time_ms", "latency_avg_ms")
        min_v = _extract_ms(b, "latency_min_ms", "response_time_ms", "latency_avg_ms")
        last_v = _extract_ms(b, "latency_last_ms", "response_time_ms", "latency_avg_ms")
        if avg_v is not None:
            avg_samples.append((avg_v, weight))
        if max_v is not None:
            max_candidates.append(max_v)
        if min_v is not None:
            min_candidates.append(min_v)
        if last_v is not None:
            last_ms = last_v  # chronological last among eligible samples

    status = _block_status(selected)

    message = selected.get("message")
    if not (isinstance(message, str) and message.strip()):
        message = last_non_empty_message

    event_time = selected.get("event_time") or selected.get("time") or end_time

    latency_avg_ms = None
    latency_max_ms = None
    latency_min_ms = None
    latency_last_ms = None
    if avg_samples:
        wsum = sum(w for _, w in avg_samples) or 1
        latency_avg_ms = round(sum(ms * w for ms, w in avg_samples) / wsum, 1)
    if max_candidates:
        latency_max_ms = round(max(max_candidates), 1)
    if min_candidates:
        latency_min_ms = round(min(min_candidates), 1)
    if last_ms is not None:
        latency_last_ms = round(last_ms, 1)
    if latency_avg_ms is not None:
        if latency_max_ms is None:
            latency_max_ms = latency_avg_ms
        if latency_min_ms is None:
            latency_min_ms = latency_avg_ms
        if latency_last_ms is None:
            latency_last_ms = latency_avg_ms

    out: dict[str, Any] = {
        "status": status,
        "start_time": start_time,
        "time": end_time,
        "event_time": event_time,
        "message": message,
        "count": total_w,
        "abnormal_count": abnormal_w,
        "cd_count": cd_w,
        "normal_count": normal_w,
        "maintenance_count": maintenance_w,
        "paused_count": paused_w,
    }
    if latency_avg_ms is not None:
        out["latency_avg_ms"] = latency_avg_ms
        out["latency_max_ms"] = latency_max_ms
        out["latency_min_ms"] = latency_min_ms
        out["latency_last_ms"] = latency_last_ms
        out["response_time_ms"] = int(latency_last_ms)
    return out


def compress_blocks(blocks: list[dict[str, Any]], max_blocks: int) -> list[dict[str, Any]]:
    """
    Display-layer compression: split into `max_blocks` groups by COUNT, not by
    time span. Appropriate for evenly-spaced raw points rendered on a fixed
    number of screen columns. Do NOT reuse this bucketing strategy for
    storage-layer pre-aggregation -- see bucket_floor() / time-aligned
    bucketing below, which storage aggregation must use instead.

    Trailing-run protection: the most recent contiguous run of same-status
    blocks is always kept on its own side of a hard split boundary, never
    merged with older, different-status data. Without this, priority-merge
    (higher priority statuses like PAUSED/ABNORMAL win ties) causes a real
    UX bug -- e.g. a target resuming from PAUSED shows the bar still reading
    "paused" for a while after the user resumed monitoring, because the
    trailing fresh samples get grouped together with the much larger paused
    history and lose the tie-break.

    Budget for each side of the split is allocated PROPORTIONALLY to how
    many underlying points each side covers, not fixed at "tail gets
    exactly 1 block". A fixed 1-block tail causes its own problem: if the
    current status has been stable for a long time (no recent transition),
    the entire stable run collapses into a single oversized block (e.g.
    300+ samples in one block vs ~20 in every other block) instead of
    rendering with the same granularity as the rest of the bar. Proportional
    budgeting keeps block sizes roughly uniform across the whole timeline
    while still guaranteeing the transition boundary itself is never
    diluted (head and tail are never merged into the same merge_group call,
    regardless of how many blocks each side is split into).
    """
    if not blocks:
        return []

    total = len(blocks)
    if total <= max_blocks:
        return [merge_group([block]) for block in blocks]

    if max_blocks <= 1:
        return [merge_group(blocks)]

    last_status = _block_status(blocks[-1])
    split = total
    for i in range(total - 1, -1, -1):
        if _block_status(blocks[i]) == last_status:
            split = i
        else:
            break
    head, tail = blocks[:split], blocks[split:]

    if not head:
        # Entire window shares one status; no transition to protect.
        group_size = math.ceil(total / max_blocks)
        result = []
        for i in range(0, total, group_size):
            result.append(merge_group(blocks[i : i + group_size]))
        return result

    # Proportional budget: each side gets a share of max_blocks roughly
    # matching its share of the total points, with both sides guaranteed
    # at least 1 block.
    tail_budget = round(max_blocks * len(tail) / total)
    tail_budget = max(1, min(tail_budget, max_blocks - 1))
    head_budget = max_blocks - tail_budget

    result = []
    for chunk, budget in ((head, head_budget), (tail, tail_budget)):
        group_size = math.ceil(len(chunk) / budget)
        for i in range(0, len(chunk), group_size):
            result.append(merge_group(chunk[i : i + group_size]))
    return result


# ---------------------------------------------------------------------------
# Storage-layer bucketing: time-aligned, NOT count-based.
# ---------------------------------------------------------------------------


class Granularity(IntEnum):
    MINUTE = 60
    HOUR = 3600
    DAY = 86400


def bucket_floor(epoch_seconds: float, granularity: Granularity) -> int:
    """
    Floor a unix timestamp to the start of its bucket, aligned to natural
    clock boundaries (so 60 minutely buckets always roll up cleanly into
    exactly 1 hourly bucket, etc). This is intentionally distinct from the
    count-based grouping used in compress_blocks.
    """
    step = int(granularity)
    return int(epoch_seconds // step) * step
