import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.v1.router import api_router
from app.core import ops_state
from app.core.api_auth import parse_cors_allowed_origins, protect_api
from app.core.api_docs import api_docs_kwargs
from app.core.compression import ScopedGZipMiddleware
from app.core.env_provider import get_env_provider
from app.core.logging import reload_log_levels, setup_logging
from app.core.meta import get_meta
from app.core.restart_watch import restart_watch_loop
from app.core.runtime_settings import get_runtime_settings
from app.core.scheduler import is_in_period
from app.core.settings_provider import get_settings_provider
from app.db.database import AsyncSessionLocal
from app.db.url import database_access_notice, resolve_database_target
from app.enums.status_type import Status
from app.tasks.history_cleanup import history_cleanup_task
from app.tasks.notification_event_cleanup import notification_event_cleanup_task
from app.tasks.stat_cleanup import stat_cleanup_task
from app.tasks.watcher_task import watcher_loop
from app.updates.task import update_check_task

setup_logging()

log = logging.getLogger(__name__)

cfg = get_runtime_settings()
env = get_env_provider()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifecycle management."""

    cleanup_task = None
    watcher_task = None

    if ops_state.boot_blocked():
        log.error(
            "Write lock / restore in progress (%s): starting in read-only shell, background tasks NOT started",
            ops_state.default_state().path,
        )
        get_settings_provider().use_defaults_only()
        reload_log_levels()
        shell_watch = asyncio.create_task(restart_watch_loop(), name="restart-watch")
        try:
            yield
        finally:
            shell_watch.cancel()
            try:
                await shell_watch
            except asyncio.CancelledError:
                pass
            log.info("Application shutdown completed (read-only shell)")
        return

    try:
        async with AsyncSessionLocal() as session:
            sp = get_settings_provider()

            await sp.materialize_defaults_if_empty(session)
            await sp.reload_from_db(session)
            reload_log_levels()

            log.info(
                "SettingsProvider ready generation=%s interval=%s",
                sp.generation,
                sp.get("scheduler.interval"),
            )

    except Exception as e:
        log.warning(
            "SettingsProvider bootstrap skipped: %s",
            e,
        )

        get_settings_provider().use_defaults_only()
        reload_log_levels()

    from app.core.schedule_rules import cron_min_interval_minutes
    from app.data_mgmt.config import schedule_min_interval_minutes

    cron_window_floor = cron_min_interval_minutes()
    job_floor = schedule_min_interval_minutes()
    log.info("schedule cron_window min_interval=%dm source=env", cron_window_floor)
    log.info("schedule data_mgmt min_interval=%dm source=env", job_floor)
    if job_floor < 15:
        log.warning(
            "schedule data_mgmt min_interval=%dm allows very frequent backups; each backup reads the whole schema "
            "(high I/O and CPU). Recommended: >= 60", job_floor,
        )

    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)

    interval = cfg.get("interval", 120)

    compose_header()

    for level, message in database_access_notice(resolve_database_target()):
        log.log(level, message)

    log.info("Uptime Guard started")
    log.info("Config loaded successfully")
    log.info(
        "Maintenance: %s | DND: %s | Interval: %ss",
        in_maintenance,
        in_dnd,
        interval,
    )

    aggregated_stat_cleanup_task = None
    update_check_bg_task = None
    cleanup_task = None
    event_cleanup_task = None
    watcher_task = None
    restart_task = None
    try:
        restart_task = asyncio.create_task(restart_watch_loop(), name="restart-watch")

        aggregated_stat_cleanup_task = asyncio.create_task(
            stat_cleanup_task(),
            name="stat-cleanup",
        )

        update_check_bg_task = asyncio.create_task(
            update_check_task(),
            name="update-check",
        )

        cleanup_task = asyncio.create_task(
            history_cleanup_task(
                session_factory=AsyncSessionLocal,
                interval_seconds=env.get_int_min(
                    "TARGET_HISTORY_CLEANUP_INTERVAL_SECONDS", 3600, minimum=1800
                ),
            ),
            name="history-cleanup",
        )

        event_cleanup_task = asyncio.create_task(
            notification_event_cleanup_task(session_factory=AsyncSessionLocal),
            name="notification-event-cleanup",
        )

        from app.services.notification_events import get_event_recorder

        get_event_recorder().start()

        watcher_task = asyncio.create_task(
            watcher_loop(),
            name="watcher",
        )

        yield

    finally:
        log.info("Stopping background tasks")

        for task in (
            cleanup_task,
            event_cleanup_task,
            watcher_task,
            aggregated_stat_cleanup_task,
            update_check_bg_task,
            restart_task,
        ):
            if task is not None:
                task.cancel()

        for task in (
            cleanup_task,
            event_cleanup_task,
            watcher_task,
            aggregated_stat_cleanup_task,
            update_check_bg_task,
            restart_task,
        ):
            if task is not None:
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                except Exception as e:
                    log.error(
                        "Error during shutdown of task %s: %s",
                        task.get_name(),
                        e,
                    )

        # Stop the notification event writer after all watcher work has exited.
        from app.services.notification_events import get_event_recorder

        try:
            await get_event_recorder().stop()
        except Exception as e:
            log.error("Error stopping notification event recorder: %s", e)

        log.info("Application shutdown completed")


app = FastAPI(
    title="Uptime Guard",
    lifespan=lifespan,
    version=get_meta()["version"],
    **api_docs_kwargs(env.get("PRODUCTION_MODE")),
)

_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
_WRITE_GATE_EXEMPT = ("/healthz", "/api/v1/data-mgmt")


@app.middleware("http")
async def write_gate(request, call_next):
    if request.method not in _SAFE_METHODS and not request.url.path.startswith(_WRITE_GATE_EXEMPT):
        lock = ops_state.default_state().snapshot()["write_lock"]
        if lock is not None:
            return JSONResponse(
                status_code=503,
                headers={"Retry-After": "30"},
                content={
                    "detail": {
                        "code": "system_maintenance",
                        "message": "The system is in maintenance; writes are temporarily refused.",
                        "task_id": lock.get("task_id"),
                    }
                },
            )
    return await call_next(request)


app.middleware("http")(protect_api)

app.add_middleware(ScopedGZipMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=parse_cors_allowed_origins(get_env_provider().get("CORS_ALLOWED_ORIGINS")),
    allow_credentials=False,
    allow_methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
)

app.include_router(api_router)


def compose_header():
    env = get_env_provider()
    product_mode = env.get("production_mode", "production")
    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)
    interval = cfg.get("interval", 120)
    version = get_meta(env)["version"]

    db_target = resolve_database_target()
    db_host = db_target.host
    db_port = db_target.port
    db_db = db_target.database

    api_port = env.get_int("API_PORT", 8097)
    web_port = env.get_int("WEB_PORT", 8098)

    RED = "\033[31m"
    RESET = "\033[0m"

    WIDTH = 62
    COLON_POS = WIDTH // 2

    print(" " + "-" * WIDTH + " ")
    print("|" + " " * WIDTH + "|")

    ascii_lines = [
        "   __  __     __  _             _____                 __  ",
        "  / / / /__  / /_(_)_ _  ___   / ___/_ _____ ________/ /  ",
        "  / /_/ / _ \\/ __/ /  ' \\/ -_) / (_ / // / _ `/ __/ _  /   ",
        "  \\____/ .__/\\__/_/_/_/_/\\__/  \\___/\\_,_/\\_,_/_/  \\_,_/    ",
        "      /_/                                                  ",
    ]

    for line in ascii_lines:
        print("|" + line.center(WIDTH) + "|")

    print("|" + " " * WIDTH + "|")

    configs = [
        ("Production Mode", product_mode),
        ("Version", version),
        ("Database Host", db_host),
        ("Database Port", db_port),
        ("Database Name", db_db),
    ]

    for key, value in configs:
        left = key.rjust(COLON_POS - 1)

        if key == "Production Mode":
            line = f"{left}: {value}"
            colored_value = f"{RED}{value}{RESET}"
            line = f"{left}: {colored_value}"
        else:
            line = f"{left}: {value}"

        visible_len = len(f"{left}: {value}")
        padding = WIDTH - visible_len

        print("|" + line + " " * padding + "|")

    print("|" + " " * WIDTH + "|")
    print(" " + "-" * WIDTH + " ")
