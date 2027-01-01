"""Application self-update: release check (phase 1) and container upgrade (phase 2)."""

__all__ = [
    "get_update_status",
    "run_check_if_due",
    "run_forced_check",
]


def __getattr__(name: str):
    if name in __all__:
        from app.updates import service

        return getattr(service, name)
    raise AttributeError(name)
