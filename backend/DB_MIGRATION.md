# Database schema lifecycle

Schema changes are managed by Alembic (`backend/alembic`). The schema lives in the
`uptime_monitor` PostgreSQL schema, together with the `alembic_version` table.

## New database

An empty database is initialised by running:

```bash
alembic upgrade head
```

The baseline revision `36ffff93fbdd` creates the schema and the required bootstrap rows,
then the later revisions migrate it to HEAD. The baseline also inserts:

- built-in group `id=1000` (`Non-Grouped`)
- `app_config` singleton `id=1`
- `config_meta` singleton `id=1`, generation `1`
- the code-default `system_settings` snapshot
- the maintenance/DND `time_windows`

The settings and time windows are the application's code defaults (`app/core/settings_defaults.py`), kept in the baseline as the frozen literal `SEED_SETTINGS`; `tests/test_baseline_seed.py` fails when the two differ. Before the first release, update the literal when the code defaults change; after it, ship an explicit data migration instead and never edit the baseline.

The application container does this automatically on start (`docker-entrypoint.sh` runs
`python -m app.db.migrate` before uvicorn):

| Database state | Behaviour |
|---|---|
| no application tables | `alembic upgrade head` |
| has `alembic_version` | `alembic upgrade head` |
| application tables but no `alembic_version` | refuse to start; identify the schema state, then `alembic stamp <revision>` once |

To prepare a database *without* starting the application, and to check that it is ready,
use `dbctl.sh init` / `verify` (end users, `bundle/`) or `deploy/db_ctl.sh init` / `verify`
(dev/release); see `docs/DB_MODES.md`.

## Moving data between databases

Alembic creates the schema and the required rows; it does not copy monitoring entities,
history or notification content. Do not use a data-only `pg_dump` into a freshly migrated
database: the baseline rows (group 1000, `app_config`, ...) collide with the dump.

Use `dbctl.sh backup | restore | to-container | to-external`
(`deploy/db_ctl.sh ...` for the local source build; `docs/DB_MODES.md`): they move the whole `uptime_monitor` schema including
`alembic_version`, atomically, and verify the result.
