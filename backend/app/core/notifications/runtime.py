from __future__ import annotations

import asyncio

from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
)

from app.core.logger import get_logger
from app.core.notifications.loader import (
    load_notification_runtime,
)
from app.core.notifications.models import NotificationRuntime

log = get_logger(__name__)


class NotificationRuntimeManager:
    def __init__(
        self,
        session_factory: async_sessionmaker[AsyncSession],
    ):
        self._session_factory = session_factory

        self._runtime = None
        self._dirty = True
        self._lock = asyncio.Lock()

    def invalidate(self) -> None:
        """
        Mark runtime as stale.

        The actual DB reload is deferred until
        the next get_runtime() call.
        """

        log.debug("about to change validation status")

        if not self._dirty:
            log.info("Notification runtime invalidated")

        self._dirty = True

    async def get_runtime(
        self,
    ) -> NotificationRuntime:

        log.debug("getting notification runtime data ")

        # Fast path.
        #
        # Most notification calls should end here.
        if self._runtime is not None and not self._dirty:
            log.debug("Using existing notification runtime data")
            return self._runtime

        # Slow path.
        async with self._lock:
            # Another coroutine may have already
            # completed the reload while we were
            # waiting for the lock.
            if self._runtime is not None and not self._dirty:
                return self._runtime

            log.info("Loading notification runtime from DB")

            async with self._session_factory() as session:
                new_runtime = await load_notification_runtime(session)

            # Atomic-ish replacement.
            self._runtime = new_runtime
            self._dirty = False

            log.info("Notification runtime loaded")

            return self._runtime
