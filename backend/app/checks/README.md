Without automatic import via __init__.py:

Only when you manually write from app.checks.http import HttpChecker will the @register_checker decorator execute, and the class will be registered.
If you forget to import a checker file (for example, timestamp.py), it will not be registered in CHECKER_REGISTRY.
Result: after startup, CHECKER_REGISTRY may only include part of the checkers, missing other types.

With automatic import via __init__.py:

You only need to write import app.checks (or from app.checks import CHECKER_REGISTRY), and Python will automatically import all checker files.
All @register_checker decorators run, and all checkers are registered automatically.
When you add a new checker in the future, you only need to create the file; no other changes are required.

Summary purpose (in one sentence)
Purpose: let the registration happen automatically at startup so you do not need to manually import every checker file wherever it is used.
Main benefits:

Reduce human error (forgetting to import a checker)
Add a new checker without changing other code
CHECKER_REGISTRY stays complete at all times


