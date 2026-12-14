import asyncio
from logging.config import fileConfig

from sqlalchemy import pool, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import async_engine_from_config

import app.db.models  # noqa: F401
from alembic import context
from app.db.models import Base
from app.db.url import build_database_url

TABLE_SCHEMA = "uptime_monitor"

config = context.config


if config.config_file_name is not None:
    fileConfig(config.config_file_name)


target_metadata = Base.metadata


def get_database_url() -> str:
    return build_database_url()


def run_migrations_offline() -> None:
    url = get_database_url()

    context.configure(
        url=url,
        target_metadata=target_metadata,
        include_schemas=True,
        literal_binds=True,
        version_table_schema=TABLE_SCHEMA,
        include_object=include_object,
        dialect_opts={
            "paramstyle": "named",
        },
        compare_type=True,
        compare_server_default=True,  # TODO: should be True after initial schema migration
    )

    with context.begin_transaction():
        context.run_migrations()


def include_object(object, name, type_, reflected, compare_to):
    if type_ == "table":
        return object.schema == TABLE_SCHEMA

    if type_ == "index":
        table = object.table
        return table is not None and table.schema == TABLE_SCHEMA

    return True


def do_run_migrations(connection: Connection) -> None:
    # alembic_version lives in TABLE_SCHEMA, and Alembic reads/creates it BEFORE the
    # first revision runs, so the baseline's own CREATE SCHEMA is too late on an
    # empty database. Idempotent; commits so the schema exists for the migration txn.
    connection.execute(text(f"CREATE SCHEMA IF NOT EXISTS {TABLE_SCHEMA}"))
    connection.commit()

    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        include_schemas=True,
        version_table_schema=TABLE_SCHEMA,
        include_object=include_object,
        compare_type=True,
        compare_server_default=True,  # TODO: should be True after initial schema migration
    )

    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    configuration = config.get_section(
        config.config_ini_section,
        {},
    )

    configuration["sqlalchemy.url"] = get_database_url()

    connectable = async_engine_from_config(
        configuration,
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    async with connectable.connect() as connection:
        await connection.run_sync(do_run_migrations)

    await connectable.dispose()


def run_migrations_online() -> None:
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
