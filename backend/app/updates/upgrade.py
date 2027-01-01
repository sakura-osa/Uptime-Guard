"""Phase 2: one-click container upgrade (not implemented yet).

Reserved module for pull/recreate/health/rollback once the release-check
pipeline is stable in production.
"""

from __future__ import annotations


class UpgradeNotImplementedError(RuntimeError):
    """Raised until container upgrade is implemented."""


async def plan_upgrade() -> dict:
    raise UpgradeNotImplementedError("Container upgrade is not implemented yet (phase 2)")


async def apply_upgrade() -> dict:
    raise UpgradeNotImplementedError("Container upgrade is not implemented yet (phase 2)")
