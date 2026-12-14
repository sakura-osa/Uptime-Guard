"""
Gap handling at READ time, applied to the block list returned by
query_service.get_status_blocks / batch_query_service.get_status_blocks_batch
before it's handed to compress_blocks().

Two distinct situations, handled differently:

1. Small gap between adjacent segments (on the order of one check
   interval): this is NOT missing data -- it's the inherent ambiguity of
   point-sampling. The real transition happened somewhere in that window,
   we just don't know exactly when. Stitched: the earlier segment's
   displayed end is extended to the next segment's start_time, so the
   timeline reads as continuous. The underlying stored end_time is NOT
   modified -- it remains the true "last confirmed observation" for
   latency/audit purposes; only the returned block dict's "time" field is
   adjusted for display.

2. Large gap (checks genuinely stopped for longer than this entity's own
   staleness threshold -- see staleness.staleness_threshold_seconds):
   synthesized as a virtual UNKNOWN block for display purposes, without
   writing anything to entity_status_segment. This gives the same visual
   result as a background staleness sweep would, without needing one.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from app.enums.status_type import Status
from app.services.staleness import staleness_threshold_seconds


def stitch_and_flag_gaps(
    blocks: list[dict[str, Any]],
    interval_seconds: float | None,
) -> list[dict[str, Any]]:
    """
    blocks must be sorted ascending by start_time/time already (true for
    both query_service.get_status_blocks and the batch variant).
    """
    if len(blocks) < 2:
        return blocks

    threshold = timedelta(seconds=staleness_threshold_seconds(interval_seconds))
    result: list[dict[str, Any]] = [blocks[0]]

    for prev, curr in zip(blocks, blocks[1:]):
        prev_end = prev.get("time")
        curr_start = curr.get("start_time") or curr.get("time")
        gap = curr_start - prev_end if (prev_end and curr_start) else timedelta(0)

        if gap <= timedelta(0):
            pass  # no gap, or overlapping/adjacent -- nothing to do
        elif gap < threshold:
            # Small, expected sampling gap: stitch by extending the
            # PREVIOUS block already appended to `result` up to curr_start.
            result[-1] = {**result[-1], "time": curr_start}
        else:
            # Genuine staleness: synthesize a display-only UNKNOWN block.
            # Not persisted -- purely a read-time reconstruction so the
            # timeline doesn't render as a misleading blank/absent span.
            result.append(
                {
                    "status": Status.UNKNOWN.value,
                    "start_time": prev_end,
                    "time": curr_start,
                    "event_time": prev_end,
                    "message": "No check recorded in this window (synthesized)",
                    "count": 0,
                    "latency_avg_ms": None,
                    "latency_max_ms": None,
                    "latency_last_ms": None,
                }
            )

        result.append(curr)

    return result
