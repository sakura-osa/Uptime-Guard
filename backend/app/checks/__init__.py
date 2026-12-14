# app/checks/__init__.py
import importlib
import pkgutil
from pathlib import Path

# ==================== Auto-register all checkers ====================
for _, module_name, _ in pkgutil.iter_modules([str(Path(__file__).parent)]):
    if module_name in ("base", "__init__") or module_name.startswith("_"):
        continue

    try:
        importlib.import_module(f".{module_name}", package=__name__)
        # print(f"✓ Loaded checker module: {module_name}")
    except Exception as e:
        print(f"❌ Failed to import checker module '{module_name}': {e}")
        import traceback

        traceback.print_exc()

# ==================== Expose core interfaces ====================
from .base import (
    CHECKER_REGISTRY,
    BaseChecker,
    register_checker,
)

__all__ = [
    "CHECKER_REGISTRY",
    "BaseChecker",
    "register_checker",
]

print("Registered checkers:", list(CHECKER_REGISTRY.keys()))
