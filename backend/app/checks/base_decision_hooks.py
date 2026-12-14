"""Attach last_decision / last_recovery / last_state onto BaseChecker after register_*.

Imported once from the watcher so every checker instance exposes decisions
for the notification_event recorder without rewriting base.py.

Also remaps ContentChecker.STATE_DIR onto alert_state_root() (large module).
"""

from __future__ import annotations

from app.checks.alert_state import alert_state_root
from app.checks.base import BaseChecker

_patched = False


def apply_decision_hooks() -> None:
    global _patched
    if _patched:
        return

    _orig_failure = BaseChecker.on_failure
    _orig_success = BaseChecker.on_success
    _orig_init = BaseChecker.__init__

    def __init__(self, *args, **kwargs):
        _orig_init(self, *args, **kwargs)
        self.last_decision = None
        self.last_recovery = None
        self.last_gate = None
        self.last_state = None

    def on_failure(self, state, item, in_dnd=False, in_maintenance=False):
        send = _orig_failure(self, state, item, in_dnd, in_maintenance)
        self.last_decision = state.get("_last_decision")
        self.last_state = state
        return send

    def on_success(self, state, item, in_dnd=False, in_maintenance=False):
        announce = _orig_success(self, state, item, in_dnd, in_maintenance)
        self.last_recovery = state.get("_last_recovery")
        self.last_state = state
        return announce

    BaseChecker.__init__ = __init__  # type: ignore[method-assign]
    BaseChecker.on_failure = on_failure  # type: ignore[method-assign]
    BaseChecker.on_success = on_success  # type: ignore[method-assign]

    # content_checker.py is large; remap STATE_DIR without rewriting the file.
    try:
        from app.checks.content_checker import ContentChecker

        ContentChecker.STATE_DIR = alert_state_root() / "content_check"
    except Exception:
        pass

    _patched = True
