"""Unit tests for status-segment mutation policy (no DB)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.enums.status_type import Status
from app.services.ingest_service import decide_segment_mutation

TZ = timezone(timedelta(hours=8))


def _t(h, m=0, s=0, us=0):
    return datetime(2026, 11, 27, h, m, s, us, tzinfo=TZ)


def test_first_sample_opens_segment():
    d = decide_segment_mutation(
        open_status=None,
        open_start=None,
        open_end=None,
        point_status=Status.NORMAL.value,
        point_time=_t(13, 50, 38),
        latest_closed_end=None,
    )
    assert d.action == "open_first"


def test_no_open_stale_vs_closed_timeline_ignored():
    """Closed segment ends at 13:50:50; delayed 13:50:45 must not open."""
    d = decide_segment_mutation(
        open_status=None,
        open_start=None,
        open_end=None,
        point_status=Status.NORMAL.value,
        point_time=_t(13, 50, 45),
        latest_closed_end=_t(13, 50, 50),
    )
    assert d.action == "ignore_stale"


def test_no_open_at_closed_end_boundary_opens():
    """Half-open: new segment may start exactly at previous end."""
    end = _t(13, 50, 50)
    d = decide_segment_mutation(
        open_status=None,
        open_start=None,
        open_end=None,
        point_status=Status.NORMAL.value,
        point_time=end,
        latest_closed_end=end,
    )
    assert d.action == "open_first"


def test_no_open_after_closed_end_opens():
    d = decide_segment_mutation(
        open_status=None,
        open_start=None,
        open_end=None,
        point_status=Status.ABNORMAL.value,
        point_time=_t(13, 51, 0),
        latest_closed_end=_t(13, 50, 50),
    )
    assert d.action == "open_first"


def test_same_status_extends_forward_only():
    open_end = _t(13, 50, 38)
    d = decide_segment_mutation(
        open_status=Status.NORMAL.value,
        open_start=_t(13, 50, 0),
        open_end=open_end,
        point_status=Status.NORMAL.value,
        point_time=_t(13, 50, 50),
    )
    assert d.action == "extend"

    stale = decide_segment_mutation(
        open_status=Status.NORMAL.value,
        open_start=_t(13, 50, 0),
        open_end=open_end,
        point_status=Status.NORMAL.value,
        point_time=_t(13, 50, 30),
    )
    assert stale.action == "ignore_stale"


def test_same_status_same_timestamp_merges():
    ts = _t(13, 50, 38)
    d = decide_segment_mutation(
        open_status=Status.NORMAL.value,
        open_start=ts,
        open_end=ts,
        point_status=Status.NORMAL.value,
        point_time=ts,
    )
    assert d.action == "merge_same_ts"


def test_stale_status_change_does_not_rotate():
    d = decide_segment_mutation(
        open_status=Status.NORMAL.value,
        open_start=_t(13, 50, 38),
        open_end=_t(13, 50, 50),
        point_status=Status.ABNORMAL.value,
        point_time=_t(13, 50, 45),
    )
    assert d.action == "ignore_stale"


def test_in_order_status_change_rotates_and_clamps_end():
    d = decide_segment_mutation(
        open_status=Status.ABNORMAL.value,
        open_start=_t(13, 48, 37),
        open_end=_t(13, 50, 30),
        point_status=Status.NORMAL.value,
        point_time=_t(13, 50, 38),
    )
    assert d.action == "rotate"
    assert d.close_end_time == _t(13, 50, 38)


def test_status_change_at_exact_end_rotates_without_overlap():
    end = _t(13, 50, 50)
    d = decide_segment_mutation(
        open_status=Status.ABNORMAL.value,
        open_start=_t(13, 48, 37),
        open_end=end,
        point_status=Status.NORMAL.value,
        point_time=end,
    )
    assert d.action == "rotate"
    assert d.close_end_time == end


def test_same_timestamp_status_change_rotates_last_writer():
    """Documented policy: point_time == open_end with different status rotates.

    Concurrent conflicting statuses at the same timestamp therefore follow
    last-writer-wins under the parent-row lock (not first-writer-wins).
    """
    end = _t(13, 50, 38)
    d = decide_segment_mutation(
        open_status=Status.NORMAL.value,
        open_start=end,
        open_end=end,
        point_status=Status.ABNORMAL.value,
        point_time=end,
    )
    assert d.action == "rotate"
    assert d.close_end_time == end

    # After first rotate, open is ABNORMAL at same end; another status at
    # the same timestamp still rotates (last writer).
    d2 = decide_segment_mutation(
        open_status=Status.ABNORMAL.value,
        open_start=end,
        open_end=end,
        point_status=Status.NORMAL.value,
        point_time=end,
    )
    assert d2.action == "rotate"


# ---- staleness placeholder (an UNKNOWN segment with no samples, fabricated up to the sweep's `now`) -------------


def test_placeholder_yields_to_a_real_sample_inside_its_span():
    """A slow check that finishes after the sweep but is stamped before it must not be dropped."""
    d = decide_segment_mutation(
        open_status=Status.UNKNOWN.value,
        open_start=_t(13, 0),
        open_end=_t(14, 0),
        point_status=Status.NORMAL.value,
        point_time=_t(13, 59, 40),
        open_is_placeholder=True,
    )
    assert d.action == "rotate"
    assert d.close_end_time == _t(13, 59, 40), "the placeholder is cut back to the real sample"


def test_placeholder_before_its_start_is_still_stale():
    d = decide_segment_mutation(
        open_status=Status.UNKNOWN.value,
        open_start=_t(13, 0),
        open_end=_t(14, 0),
        point_status=Status.NORMAL.value,
        point_time=_t(12, 59),
        open_is_placeholder=True,
    )
    assert d.action == "ignore_stale"


def test_placeholder_with_a_sample_after_its_end_rotates_like_any_segment():
    d = decide_segment_mutation(
        open_status=Status.UNKNOWN.value,
        open_start=_t(13, 0),
        open_end=_t(14, 0),
        point_status=Status.NORMAL.value,
        point_time=_t(14, 2),
        open_is_placeholder=True,
    )
    assert d.action == "rotate"
    assert d.close_end_time == _t(14, 2)


def test_a_real_segment_is_never_cut_back_by_an_older_sample():
    """Only the placeholder is soft: a segment that holds real samples keeps its observed span."""
    d = decide_segment_mutation(
        open_status=Status.ABNORMAL.value,
        open_start=_t(13, 48, 37),
        open_end=_t(13, 50, 50),
        point_status=Status.NORMAL.value,
        point_time=_t(13, 50, 38),
        open_is_placeholder=False,
    )
    assert d.action == "ignore_stale"
