# app/db/database.py
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from app.core.env_provider import get_env_provider
from app.db.url import build_database_url

env = get_env_provider()

APP_DB_APPLICATION_NAME = "uptime-guard-app"


# ========== 1. Engine ==========
DATABASE_URL = build_database_url()

# engine = create_async_engine(
#     DATABASE_URL,
#     echo=False,                    # Set to True during development to inspect SQL
#     pool_pre_ping=True,            # Check connection validity before use
# )
engine = create_async_engine(
    DATABASE_URL,
    echo=False,
    pool_pre_ping=True,
    pool_size=env.get_int("DB_ENGINE_POOL_SIZE", 10),
    max_overflow=20,
    pool_recycle=1800,
    pool_timeout=30,
    # Lets the data-management worker identify (and, before a restore, terminate) this app's sessions.
    connect_args={"server_settings": {"application_name": APP_DB_APPLICATION_NAME}},
)

# ========== 2. Session factory ==========
AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,  # Keep this as-is after writing
    autoflush=False,
)


# ========== 3. Base (model base class) ==========
class Base(DeclarativeBase):
    pass


# ========== 4. FastAPI dependency injection ==========
async def get_db() -> AsyncSession:
    async with AsyncSessionLocal() as session:
        try:
            yield session
            await (
                session.commit()
            )  # Depending on your preference, you may choose not to commit here
        except Exception:
            await session.rollback()
            raise


# Read-only session: no commit, no rollback needed since no writes are expected.
# Use this for GET/query endpoints to avoid the extra commit round-trip.
async def get_read_db() -> AsyncSession:
    async with AsyncSessionLocal() as session:
        yield session


# commit will be done by endpoints API layer
async def get_notification_db() -> AsyncSession:
    async with AsyncSessionLocal() as session:
        try:
            yield session
        except Exception:
            await session.rollback()
            raise
