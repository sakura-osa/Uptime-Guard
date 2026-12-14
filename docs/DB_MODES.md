# Database Modes, Initialization, Backup, Restore, and Migration

## Two usage paths

| | End users (released product) | Local source build (this repository) |
|---|---|---|
| Entry point | `bundle/`: `compose.yml` + `.env` + `dbctl.sh` | `make build-dev` / `make build-release` + `deploy/` + `make db-*` |
| Image | **`image:`**, configured in `.env` with `UPTIME_GUARD_IMAGE` and `UPTIME_GUARD_WEB_IMAGE` | `build:` (root `compose.yml` builds from source) |
| Configuration source | User-maintained `.env` (copied from `bundle/.env.example`) | `deploy/build-vars.json` + local override → `.env` rendered from `.env.template` |
| Database operations | `./dbctl.sh <command>` | `deploy/db_ctl.sh <command>` (a thin wrapper around `bundle/dbctl.sh`) |
| Switching modes | `dbctl.sh` rewrites only the `DB_MODE` line in `.env` | Also writes the mode to `deploy/build-vars.local.json` (git-ignored), so the next build preserves it |

Both paths use **the same set of `.env` keys** and the same `dbctl.sh`: `deploy/` only renders these keys; it does not implement a second set of logic. End-user documentation is `bundle/README.md` (English). `make bundle-zip` packages `bundle/` as a release archive.

Local development and clean release builds use the same root `compose.yml`. After production images are published, end users deploy those images from `bundle/`. `make build-release` performs a no-cache build (by default it builds without starting services; with `START=1`, it runs `down -v` before starting). It does not select the production runtime database; runtime `DB_MODE` is still determined by the `.env` in the deployment directory.

## Database modes

There is only one switch: `DB_MODE`.

| `DB_MODE` | Services | Backend connection | Data location |
|---|---|---|---|
| `external` | backend + web | `PG_HOST:PG_PORT` (an existing standalone PostgreSQL server) | Standalone PostgreSQL server |
| `container` (current default for the repository and bundle) | backend + web + `db` | Fixed `db:5432` | Host directory (`DB_DATA_DIR`) |

- **In container mode, `PG_HOST` / `PG_PORT` are ignored** (they may remain in `.env`): `backend/app/db/url.py` always uses `db:5432` when `DB_MODE=container`. `PG_DB` / `PG_USER` / `PG_PASS` are always required; in container mode they are also the credentials used to create the bundled database. This is documented in the root `compose.yml`, `bundle/compose.yml`, `.env.template`, `bundle/.env.example`, and `bundle/README.md`.
- `COMPOSE_PROFILES=db-${DB_MODE}` in `.env` must remain unchanged (Compose supports dotenv interpolation): it ensures that `db` starts only in container mode. `dbctl.sh` checks this line by evaluating which services would start if `DB_MODE=<target mode>`; a hard-coded value such as `db-external` is rejected.
- There are no in-code defaults for any `PG_*` variables. If a required variable is missing, backend, Alembic, `migrate.py`, and `db_admin` fail immediately with `Required environment variable(s) missing: ...`. `url.py` is the single source for connection URL generation (special characters in passwords are escaped correctly).
- The service/host name `db` appears in `url.py`, the Compose files, and `dbctl.sh` (`DB_SERVICE`). `dbctl.sh` verifies that the service exists in Compose.

## Initialization (no manual table creation required)

The backend container entrypoint (`docker-entrypoint.sh`) runs `migrate.py` before starting uvicorn:

| Database state | Behavior |
|---|---|
| No application tables (a fresh container database or an existing empty database) | `alembic upgrade head`: baseline `36ffff93fbdd` creates the schema and required data, then applies subsequent migrations |
| `alembic_version` already exists | `alembic upgrade head` |
| Application tables exist but `alembic_version` does not | Refuse to proceed; first confirm which revision matches the schema, then run `alembic stamp <revision>` manually |

Therefore, end users complete initialization with `docker compose up -d`. `dbctl.sh init` is the explicit initialization path: it performs preflight checks (connectivity, `CREATE` permission on the database, and availability of `btree_gist`), does not depend on the application starting, and finishes with a readiness check. It is safe to run repeatedly. An existing database only needs to be empty, with an account that has `CREATE` permission.

Seed data is divided into two layers:

1. **Required data** (built-in group 1000 `Non-Grouped`, `app_config`, `config_meta`, default `system_settings`, and maintenance / do-not-disturb windows): written by the baseline and sufficient to run the application after `init`. **These settings and time windows equal the code defaults** (`app/core/settings_defaults.py`) and contain no personal configuration. `SEED_SETTINGS` in the baseline is a frozen literal; `tests/test_baseline_seed.py` fails if it differs from the defaults. If code defaults change before release, update the baseline as well. After release, changing defaults requires an explicit data migration; do not modify the baseline.
2. **Optional seed snapshot** (JSON containing settings + time_windows): use `init --seed FILE` or `seed-import`, with mode `merge` (default; add missing records only), `replace`, or `empty`. Business data such as monitored targets and history is not included in the seed; move it through backup/restore or migration.

## Commands

```bash
# End users (from bundle/)                  Development/release (repository root)
./dbctl.sh status                           make db-status
./dbctl.sh init [--seed F] [--seed-mode M]  make db-init [SEED=F SEED_MODE=M]
./dbctl.sh verify                           make db-verify
./dbctl.sh backup [--name N]                make db-backup [NAME=N]
./dbctl.sh restore FILE [--force]           make db-restore FILE=... [FORCE=1]
./dbctl.sh seed-export F / seed-import F    make db-seed-export / db-seed-import FILE=...
./dbctl.sh use external|container           make db-use MODE=container
./dbctl.sh to-container | to-external       make db-to-container | db-to-external [FORCE=1]
./dbctl.sh psql                             make db-psql
```

All commands that modify a database pass `-y` to skip confirmation. Only `--force` permits overwriting an existing `uptime_monitor` schema in the target database; back up the target database before overwriting it.

| Command | Purpose |
|---|---|
| `init` | Preflight → `alembic upgrade head` → default settings → optional seed → readiness check |
| `verify` | Read-only: schema revision = code HEAD, `btree_gist`, exclusion constraint, built-in group 1000, `app_config` / `config_meta`, and non-empty `system_settings` |
| `backup` | Full backup to files, with a manifest (checksums, table/sequence/constraint/cron inventory) and pg_cron jobs |
| `restore` | Restore a backup file into the **currently active database**, then validate it against the manifest |
| `use` | Switch only `DB_MODE`; does not move data (for a new deployment) |
| `to-container` / `to-external` | Move all data to the other mode and switch only after the move succeeds |

## Backup, restore, and migration (`backend/tools/db-migrate.sh`, shipped with the application image and run inside the `dbtool` container)

`dbctl.sh` mounts the tool script and backup directory into the `dbtool` container (the application image). End users therefore need only `bundle/compose.yml`, `.env`, and this directory; no other repository files are required. A backup consists of `<name>.dump`, `<name>.dump.manifest`, and `<name>.dump.cron.sql` (when pg_cron jobs exist).

1. **Preflight (changes nothing):** both endpoints must be reachable; the backup/source major version must be ≤ the target major version; an existing target schema is rejected by default; if pg_cron jobs exist, verify that the target can support them; warn about other schemas that are not included.
2. `restore` / `to-*` stop the backend first. If the operation fails, the backend is restarted in its original state.
3. Before restoring, validate the backup file's SHA-256 checksum and readability. With `--force`, first back up the target database's existing schema and its cron jobs.
4. Run `CREATE EXTENSION btree_gist` in the target database.
5. **`DROP SCHEMA` and restore run in the same transaction:** either the target is replaced completely, or it remains unchanged.
6. Recreate pg_cron jobs. The owner of every job is the database user performing the restore (`PG_USER`); roles from the source database are not preserved. Older generated `.cron.sql` files are rewritten in the same way during restore.
7. **Validation (against the manifest):** table inventory, constraint/index counts, Alembic revision, and pg_cron jobs. For `to-*` and the safety backup taken before a restore (with the backend stopped), also validate row counts for every table and sequence positions. A `backup` taken from a **live database** does not record row counts in its manifest, so restore validates structure only.
8. Only after `to-*` succeeds does the tool write `DB_MODE` and recreate the backend. The source database remains read-only throughout; rollback means migrating in the opposite direction. After switching to `external`, `db` is stopped and its data directory is retained as a final fallback.

### pg_cron and images

- **The application itself does not depend on pg_cron.** History / Stat data cleanup is handled by backend background tasks. Time windows in the Schedule UI and any future cron-expression scheduling are also application-side logic and are unrelated to the database's `cron.job`.
- The bundled database uses the official image `DB_IMAGE=postgres:16` by default. Compose **does not** set `shared_preload_libraries=pg_cron`: the official image does not include that library, and setting it would prevent startup. `TZ` / `PGTZ` are still configured through environment variables (default `Asia/Shanghai`).
- The backup tool (`dbtool`) uses the PostgreSQL client included in the application image (the same one used by the Web UI's dm-worker, `PG_CLIENT_MAJOR`, default 18), not `DB_IMAGE`. `pg_restore` cannot read archives created by a newer `pg_dump`; this client can connect to any server whose major version is not higher than its own. Restore/migration requires the target database major version to be at least that of the backup/source (otherwise preflight rejects the operation without damaging data).
- pg_cron is an **optional** capability. The toolchain still supports import/export (when jobs exist, it writes `.dump.cron.sql`; jobs are recreated only if the target supports the capability). Jobs live in the `cron` schema and are not included by `pg_dump -n uptime_monitor`. If the target cannot support pg_cron, restore/migration of the job portion is **rejected** rather than silently dropping jobs. Add `--skip-cron` only when intentionally discarding them.

#### Optional: enable database-side pg_cron

Use this only when the image has pg_cron installed (custom or third-party) and you need to create `cron.job` inside the database. Save the following as an override file (for example, `compose.db-cron.yml`). **Do not** add the following `command` to the default Compose file:

```yaml
# compose.db-cron.yml — only with an image that provides pg_cron
services:
  db:
    image: ${DB_IMAGE:?set DB_IMAGE to a pg_cron-capable image}
    command:
      - postgres
      - -c
      - shared_preload_libraries=pg_cron
      - -c
      - cron.database_name=${PG_DB:-stats_db}
```

```bash
# .env
DB_IMAGE=my-registry/postgres-with-pg-cron:16   # must include the extension

# Local source build (repository root)
docker compose -f compose.yml -f compose.db-cron.yml up -d
# End-user deployment (put the override file in bundle/ first, then run from bundle/)
cd bundle
docker compose -f compose.yml -f compose.db-cron.yml up -d
```

`cron.database_name` must match `PG_DB` (the application database). After enabling it, run `CREATE EXTENSION IF NOT EXISTS pg_cron;` in that database and use `cron.schedule(...)`. Without the override, the official default image is sufficient to run the complete application.

## External tool connections (pgAdmin / psql)

In container mode, the bundled database is **published on a host port**, allowing direct connections from pgAdmin, DBeaver, and psql for testing and maintenance:

| Setting | Value |
|---|---|
| Host | The deployment server (use `127.0.0.1` for a connection from the same machine) |
| Port | `DB_PUBLISH_PORT` (bundle default `15432`; local source-build default `15433`) |
| Database / user / password | `PG_DB` / `PG_USER` / `PG_PASS` (application data is in schema `uptime_monitor`) |

- **By default, it listens only on the local machine:** `DB_BIND_ADDRESS=127.0.0.1`. From another machine, use an SSH tunnel (`ssh -L 15432:127.0.0.1:15432 user@server`), or set `DB_BIND_ADDRESS=0.0.0.0` in `.env` to allow network access. In the latter case, use a strong `PG_PASS` and restrict source addresses with a firewall. `PG_PASS` takes effect only when the bundled database is first created; changing it in `.env` later does not change the database user's password.
- **Port conflicts:** if another service on the same host already occupies the port (including a standalone database container's published port), `docker compose up` fails with `address already in use`. Change `DB_PUBLISH_PORT` in `.env`. `dbctl.sh` displays this hint when the bundled database fails to start. The local source-build default is supplied by `deploy/build-vars.json` (15433).
- **The application does not use this port:** the backend always connects to `db:5432` over the Docker network; `dbtool` does too. To avoid publishing a port entirely, remove `ports:` from the `db` service in Compose.
- **Where this is reported:** (1) backend startup logs (`Bundled database ... is published on host ...`; WARNING when network-accessible or using a weak password); (2) output from `dbctl.sh status|use|init|to-container` (reads the actual container port mapping, so it cannot disagree with Compose, and includes the same warning); (3) comments beside `ports:` in `bundle/README.md`, `.env.example`, and the Compose files. **The db container's own startup log is not modified** (that would require replacing the image entrypoint).
- Prerequisite: the default official `postgres` image uses the standard `pg_hba.conf` (remote password authentication follows the official defaults). Test an actual connection with pgAdmin / psql first.

## Image and web `api_base_url`

End users configure images in `.env` (`bundle/compose.yml` uses `${UPTIME_GUARD_IMAGE:?...}`; Compose reports an error immediately if it is missing). The repository's `build:` configuration is used only for development and the release pipeline.

The web frontend requests `/config.json` in the browser to obtain `api_base_url`; previously, this value was fixed at build/release time. With prebuilt images, users must be able to change it in `.env`, so the web image adds `docker-entrypoint.d/40-runtime-config.sh`: when the container starts, it writes the environment variables `api_base_url` and `production_mode` (the existing lowercase keys in `.env`) into `config.json`, leaving other values as built. Empty variables do not change the file. In the existing release process, these two values already match the baked-in values, so behavior is unchanged. **I have not verified this image change by building it in Docker** (the script itself has been tested separately).

## Development / release pipeline

```
deploy/build-vars.json          Shared defaults (including db_mode / db_image / db_user / db_pass / db_data_dir, version)
deploy/build-vars.json          Non-secret overrides for local builds (ports, db_mode, log level, etc.)
deploy/build-vars.local.json    Local override layer (git-ignored): deploy/db_ctl.sh writes db_mode here after switching modes
        │  deploy/common/db.sh: render_env_file (.env.template → .env)
        ▼
.env   DB_MODE / COMPOSE_PROFILES=db-${DB_MODE} / DB_IMAGE / PG_HOST / PG_PORT / PG_DB / PG_USER / PG_PASS
```

- `make build-dev` and `make build-release` use the same shared configuration/rendering path and the same `compose.yml`; only the clean-first, no-cache behavior of `build-release` differs.
- Registry publishing (`make release-ghcr-full` / `make release-dockerhub-full`) uses the same production Dockerfiles and build metadata, then tags and pushes the images. It does not depend on the local dev runtime being started.
- `COMPOSE_PROFILES=db-${DB_MODE}` in `.env.template` must remain unchanged. `PG_HOST/PG_PORT` always identify the standalone database (ignored by the application in container mode, but required by `to-container` / `to-external`); `PG_USER/PG_PASS` use `{{db_user}}/{{db_pass}}`.
- Automatic validation after rendering (`db_assert_env_consistent`) exits with an error if placeholders remain unresolved, `DB_MODE` disagrees with build vars, or `COMPOSE_PROFILES` has been hard-coded.
- Use the local override layer rather than editing `build-vars.json`: `deploy/build-vars.local.json` is for machine-local secrets and database-mode overrides.
- Backups from local source builds are stored in `database/backups/`; the bundled database data location is determined by `DB_DATA_DIR`.

## Key design decisions

- **Use a bind mount for data, not a named volume:** recreating development containers does not delete the database directory or backups.
- **Isolate `db` / `dbtool` with a Compose profile:** they do not exist in `external` mode. The backend's `depends_on ... required: false` requires Docker Compose ≥ 2.20.
- **Publish the db port on the host, bound to localhost by default:** see “External tool connections” above. `dbctl.sh psql` does not use this port.
- **Parse `.env` consistently:** `dbctl.sh` reads `.env` the same way Compose does (environment variables take precedence; supports `export`, quotes, spaces, and inline comments introduced by `#`).

## Known limitations

1. The backend is stopped during migration/restore; duration is proportional to the size of the `history` table. Back up first and run during off-peak hours.
2. The backup directory is written by root (the `dbtool` container runs as root); cleanup requires sudo.
3. Only the `uptime_monitor` schema and pg_cron jobs are moved; other schemas in the database generate a warning only.
4. Online backups do not record row counts. To validate row counts table by table, stop the backend before backing up, or use `to-*`.
5. Keep the local `.env.example` and `.env.template` synchronized. The bundle's `.env.example` is rendered from its own template; end-user deployment uses only files in `bundle/`.
