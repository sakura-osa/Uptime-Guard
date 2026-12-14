"""
TEMPORARY diagnostic version — not for permanent use.

Wraps load_entities_history_by_timespan with granular timing so you can see
whether the ~300ms is spent in DB connection/query, row materialization, or
Python-side formatting (compress_blocks / merge_group).

How to use:
1. Drop this function in (or temporarily monkeypatch it in place of the
   real load_entities_history_by_timespan import in the router).
2. Hit the endpoint a few times.
3. Read the [DIAG] log line — it tells you which phase to actually optimize.
4. Remove this file once you have the answer; don't ship ad-hoc timing code.
"""

import time

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logger import get_logger
from app.db.repository import load_history_by_timespan_of_entities
from app.services.entity import (
    _format_entities_history,
    _normalize_history_params,
)

log = get_logger(__name__)


async def load_entities_history_by_timespan_diag(
    db: AsyncSession,
    entity_ids: list[int],
    hours: int,
    max_blocks: int | None = None,
):
    t_start = time.perf_counter()

    hours, max_blocks = _normalize_history_params(hours, max_blocks, entity_ids)
    t_normalize = time.perf_counter()

    # This is the part that actually hits the network/DB. If this alone is
    # ~300ms, the fix is on the SQL/index/connection side, not in Python.
    result = await db.execute(load_history_by_timespan_of_entities(entity_ids, hours))
    t_query = time.perf_counter()

    rows = result.all()
    t_fetch = time.perf_counter()

    data = _format_entities_history(rows, max_blocks)
    t_format = time.perf_counter()

    log.info(
        "[DIAG] entity_ids=%d hours=%s max_blocks=%s rows=%d | "
        "normalize=%.1fms query=%.1fms fetch=%.1fms format=%.1fms total=%.1fms",
        len(entity_ids),
        hours,
        max_blocks,
        len(rows),
        (t_normalize - t_start) * 1000,
        (t_query - t_normalize) * 1000,
        (t_fetch - t_query) * 1000,
        (t_format - t_fetch) * 1000,
        (t_format - t_start) * 1000,
    )

    return data
