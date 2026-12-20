# Uptime Guard Final User Guide

## Quick start

If you just want to run the app from published images, do this:

```bash
cd bundle
cp .env.example .env
# edit .env and set UPTIME_GUARD_IMAGE, UPTIME_GUARD_WEB_IMAGE, DB_MODE, PG_DB, PG_USER, PG_PASS
# generate API_AUTH_TOKEN with: openssl rand -hex 32
# for external DB also set PG_HOST and PG_PORT
docker compose up -d
```

For local development and source-based builds, use the project root workflow instead of this bundle workflow.

This guide is for end users who run Uptime Guard from pre-built container images. It is intentionally separate from the developer workflow.

This document does not replace the developer-oriented setup. For local development and source-based builds, continue to use the project root workflow and the dev compose files.

## Final-user operation sequence

Use this exact order when you receive the full bundle directory:

1. Copy `bundle/.env.example` to `bundle/.env`
2. Set `UPTIME_GUARD_IMAGE`, `UPTIME_GUARD_WEB_IMAGE`, `DB_MODE`, `PG_DB`, `PG_USER`, and a strong `PG_PASS`
3. Generate and set `API_AUTH_TOKEN` with `openssl rand -hex 32`; set `CORS_ALLOWED_ORIGINS` to the exact browser origin
4. If a parent page needs to embed the UI, set `FRAME_ANCESTORS` to its exact origin; otherwise leave it empty
5. If `DB_MODE=external`, also fill `PG_HOST` and `PG_PORT`
6. Run `docker compose up -d`
7. If you need only a mode switch without moving data, run `./dbctl.sh use container` or `./dbctl.sh use external`, then `./dbctl.sh init` (the backend stays stopped until `init` has prepared the database)
8. If you need to move data between DBs, run `./dbctl.sh to-container` or `./dbctl.sh to-external`
9. Run `./dbctl.sh status` and `./dbctl.sh verify` to confirm the target is healthy

This is the final-user workflow. Do not use the project root developer scripts for the normal end-user deployment flow.

## Scope

This guide covers:

- running the app from published container images
- configuring the runtime with a `.env` file
- switching between external PostgreSQL and the bundled PostgreSQL container
- migrating data between the two database modes safely

## Important boundary

There are two different workflows in this project:

1. Developer workflow
   - source-based development
   - local builds and debug flows
   - local source Compose and `make build-dev` / `make build-release` workflow

2. Final-user workflow
   - pre-built images only
   - runtime configuration in a bundle directory
   - no local source build required

Do not mix the two.

The final-user path should be used only with the bundle directory and published images.

## Final-user runtime layout

Use the runtime bundle under the `bundle/` directory:

- `bundle/compose.yml`
- `bundle/.env.example`
- `bundle/dbctl.sh` (optional command-line helper; the backup tool it runs is inside the application image)
- `bundle/README.md`

Set `api_base_url` in `.env` to the URL under which your browser reaches the backend API (this server's address and `API_PORT`); the web container applies it when it starts. In container mode the bundled database is also published on the host for pgAdmin/psql (`DB_BIND_ADDRESS`, `DB_PUBLISH_PORT`, local-only by default): see `bundle/README.md`, section "Connecting pgAdmin, psql or other tools".

The runtime bundle expects image references in the environment, for example:

- `UPTIME_GUARD_IMAGE`
- `UPTIME_GUARD_WEB_IMAGE`

## Step 1: create your runtime environment

Copy the example file:

```bash
cd bundle
cp .env.example .env
```

Then edit `.env` and set the required values:

- `UPTIME_GUARD_IMAGE`
- `UPTIME_GUARD_WEB_IMAGE`
- `DB_MODE`
- `PG_DB`
- `PG_USER`
- `PG_PASS`

For external database mode, also set:

- `PG_HOST`
- `PG_PORT`

## Step 2: start the stack

From the bundle directory:

```bash
docker compose up -d
```

This starts the app and, when enabled, the bundled PostgreSQL container.

## Database modes

### external mode

Use your own PostgreSQL server.

Configuration:

- `DB_MODE=external`
- `PG_HOST=<your-db-host>`
- `PG_PORT=<your-db-port>`
- `PG_DB=<database-name>`
- `PG_USER=<database-user>`
- `PG_PASS=REPLACE_WITH_DATABASE_PASSWORD`

In external mode, the application connects directly to the PostgreSQL server at `PG_HOST:PG_PORT`.

### container mode

Use the bundled PostgreSQL container that ships with the app.

Configuration:

- `DB_MODE=container`
- `PG_DB=<database-name>`
- `PG_USER=<database-user>`
- `PG_PASS=REPLACE_WITH_DATABASE_PASSWORD`

In container mode:

- the app connects to `db:5432` inside the Docker network
- `PG_HOST` and `PG_PORT` are ignored by the application
- the bundled database container is started only when the compose profile matches the selected mode

## DB mode switching

Important: do not manually modify DB behavior by guessing at values.

Use the bundled DB helper:

```bash
./dbctl.sh status
./dbctl.sh use container
./dbctl.sh use external
```

### `use` commands

`use` changes the DB_MODE value in `.env`, stops the backend, and (for container mode) starts the bundled database. It does not move any data and does not start the backend again: run `./dbctl.sh init` afterwards to create the schema and required data in the new, usually empty, database.

Use it when:

- you are switching modes without moving data
- you are deploying a new environment and want to choose a DB target first

### `to-*` commands

Use these when you need to migrate data between databases:

```bash
./dbctl.sh to-container
./dbctl.sh to-external
```

These commands are intended for data migration and mode switching together.

## Example: migrate from external PostgreSQL to the bundled container database

This is the typical production scenario when you want to stop managing a separate PostgreSQL server and use the bundled database instead.

Example setup before migration:

```env
DB_MODE=external
PG_HOST=db.example.invalid
PG_PORT=5432
PG_DB=stats_db
PG_USER=app_user
PG_PASS=REPLACE_WITH_SOURCE_DATABASE_PASSWORD
```

Safe sequence:

```bash
cd bundle
./dbctl.sh status
./dbctl.sh backup --name prod-before-to-container
./dbctl.sh to-container -y
./dbctl.sh status
./dbctl.sh verify
```

What happens during `to-container`:

1. The current external database is treated as the source.
2. The script copies all data into the bundled `db` container.
3. The app is stopped while the copy runs.
4. `DB_MODE` is changed to `container` in `.env`.
5. The backend is restarted against the bundled database.

If the target bundled database already contains data, use:

```bash
./dbctl.sh to-container --force -y
```

This performs a copy with a backup-first pattern so the original source remains untouched and rollback is still possible.

Use `./dbctl.sh use container` only when you are not moving data, for example when creating a new environment and selecting the target database first.

## Example: migrate from the bundled container database to an external PostgreSQL

This is the reverse case: you are moving away from the bundled Postgres container and want to keep the same data on your own PostgreSQL server.

Example setup before migration:

```env
DB_MODE=container
PG_DB=stats_db
PG_USER=admin
PG_PASS=REPLACE_WITH_SOURCE_DATABASE_PASSWORD
```

Also make sure the target external database is already reachable and writable:

```env
PG_HOST=db.example.invalid
PG_PORT=5432
PG_DB=stats_db
PG_USER=app_user
PG_PASS=REPLACE_WITH_TARGET_DATABASE_PASSWORD
```

The target values must still be valid for the external database you want to receive the data.

Safe sequence:

```bash
cd bundle
./dbctl.sh status
./dbctl.sh backup --name bundled-before-to-external
./dbctl.sh to-external -y
./dbctl.sh status
./dbctl.sh verify
```

What happens during `to-external`:

1. The bundled database is treated as the source.
2. The script copies the full database to the external PostgreSQL target.
3. The backend is stopped while the copy runs.
4. `DB_MODE` is changed to `external` in `.env`.
5. The backend is restarted to connect to `PG_HOST:PG_PORT`.

If the external database already contains data, use:

```bash
./dbctl.sh to-external --force -y
```

This will back up the target first and then replace it, so you still have a recovery path.

Use `./dbctl.sh use external` only when you want a mode switch without data movement.

## Safe migration workflow

When moving data from one database to another, follow this order:

1. Back up the current database
2. Confirm the target database is ready
3. Validate database credentials and permissions
4. Run the correct `to-*` migration command
5. Confirm the application can connect and the schema is correct
6. If needed, roll back to the original database

Never treat a DB switch as a simple config tweak without a backup and verification step.

## Recommended operating pattern

For production or final-user deployment:

- keep the runtime in the `bundle/` directory
- keep the config in `bundle/.env`
- use the bundled `dbctl.sh` for DB mode changes and migration
- do not rely on the root developer workflow for user deployments

## Registry and image publishing

Image publishing is separate from runtime usage.

The publishing flow is handled by the release script and the developer build configuration:

- `scripts/release-images.sh`
- `deploy/build-vars.json` and the ignored `deploy/build-vars.local.json`

This is an engineering/release concern. End users should normally only consume the published image tag in the bundle configuration.

## Summary

The final-user workflow is intentionally simple:

1. Configure bundle `.env`
2. Point to the image tag
3. Start the stack with Docker Compose
4. Use `bundle/dbctl.sh` to switch DB mode or migrate data safely

This keeps the developer workflow and the end-user workflow cleanly separated.
