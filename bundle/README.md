# Uptime Guard - deployment

This directory is the final-user runtime path. It is for running Uptime Guard from pre-built images.

For the developer workflow and source-based build flow, use the project root files instead. For the end-user guide, see `../docs/FINAL_USER_GUIDE.md`.

Everything is configured in `.env`; the application runs from pre-built images with `docker compose`.

Requirements: Docker with Compose v2 (2.20 or newer) and bash (for `dbctl.sh`).

## Quick start

```bash
cp .env.example .env        # then edit it
docker compose up -d
```

In `.env` set at least:

| Variable | Meaning |
|---|---|
| `UPTIME_GUARD_IMAGE`, `UPTIME_GUARD_WEB_IMAGE` | the backend and web images to run |
| `DB_MODE` | `container` (bundled PostgreSQL) or `external` (your own PostgreSQL) |
| `PG_DB`, `PG_USER`, `PG_PASS` | database name and credentials. In container mode the bundled database is created with them |
| `PG_HOST`, `PG_PORT` | address of your PostgreSQL. **Only used when `DB_MODE=external`; ignored in container mode** (the application then always connects to the bundled `db:5432`) |
| `API_BASE_URL` | URL under which your **browser** reaches the backend API, e.g. `http://my-server:8087` (applied by the web container at start) |
| `API_PORT`, `WEB_PORT` | published ports of the backend API and the web UI |
| `API_AUTH_TOKEN` | required shared bearer token for application APIs; generate with `openssl rand -hex 32` and keep private |
| `CORS_ALLOWED_ORIGINS` | comma-separated exact browser origins allowed to call the API; do not use `*` |
| `FRAME_ANCESTORS` | optional comma-separated exact origins allowed to embed the web UI; empty keeps same-origin framing only |
| `API_BIND_ADDRESS`, `WEB_BIND_ADDRESS` | published interface for API and web (default `127.0.0.1`; use a trusted reverse proxy for remote access) |

| `DB_BIND_ADDRESS`, `DB_PUBLISH_PORT` | container mode only: host address and port on which the bundled database is published for pgAdmin/psql (default `127.0.0.1:15432`, see below) |

Generate `API_AUTH_TOKEN` with `openssl rand -hex 32` before starting the application. The browser prompts for it
when first using the API and keeps it only in the current tab. The API and web ports bind to `127.0.0.1` by
default; use a trusted TLS reverse proxy for remote access and configure `CORS_ALLOWED_ORIGINS` to the exact
browser origin. Do not use `*`.

The web UI sends `frame-ancestors 'self'` by default. To allow a trusted parent page to embed it, set
`FRAME_ANCESTORS` to that page's exact origin, including scheme and port, for example
`FRAME_ANCESTORS=http://192.168.79.10:3000`. Do not include a path or use `*`. When configured, the web
server adds these origins to the CSP allowlist and omits `X-Frame-Options` (which cannot express a
cross-origin allowlist); all other security headers remain enabled. This setting is separate from API CORS.

Leave `COMPOSE_PROFILES=db-${DB_MODE}` exactly as written: it starts the bundled database only in container mode.

## The database

**The schema is created automatically** the first time the backend starts: an empty database (a new bundled one, or an empty database on your own server) gets all tables and the required data, and later versions migrate it on start. You do not run any SQL by hand. With `DB_MODE=external` the database must exist and the user needs `CREATE` on it.

If you prefer to prepare it explicitly, or want a readiness report:

```bash
./dbctl.sh init                       # create schema + required data, then start the backend
./dbctl.sh init --seed seed.json      # ...and import a settings/time-window snapshot first
./dbctl.sh verify                     # read-only check that the database is ready
```

## Connecting pgAdmin, psql or other tools (container mode)

For testing and maintenance the bundled database is **published on the host**. Connect with:

| Setting | Value |
|---|---|
| Host | this server (`127.0.0.1` when the tool runs on the same machine) |
| Port | `DB_PUBLISH_PORT` (default `15432`) |
| Database | `PG_DB` |
| Username / password | `PG_USER` / `PG_PASS` |

The application data lives in the schema `uptime_monitor`. Make a backup (`./dbctl.sh backup`) before changing anything by hand.

- **Local only by default.** `DB_BIND_ADDRESS=127.0.0.1` accepts connections from this machine only. From another machine use an SSH tunnel (`ssh -L 15432:127.0.0.1:15432 user@server`), or set `DB_BIND_ADDRESS=0.0.0.0` in `.env` to accept network connections - then use a strong `PG_PASS` and restrict access with a firewall. `PG_PASS` is set when the bundled database is first created; changing it later in `.env` does not change the database user's password.
- **Pick a free port.** If the port is taken (for example by another PostgreSQL), `docker compose up` fails with "address already in use": set another `DB_PUBLISH_PORT` in `.env`.
- **Where this is reported.** The backend startup log prints the published address (and a warning when the database is reachable from the network or the password is weak), and `./dbctl.sh status|use|init|to-container` print it too.
- The application does not use this port: it always talks to the database over the Docker network. To publish nothing, delete the `ports:` lines of `db` in `compose.yml`.

## Backup, restore, export, import

```bash
./dbctl.sh backup [--name before-upgrade] [--note TEXT] [--quiesce]   # schema backup into ./backups
./dbctl.sh restore backups/NAME.dump [--force] [-y]   # restore into the ACTIVE database
./dbctl.sh seed-export seed.json            # settings (incl. Maintenance / DND rules) as JSON
./dbctl.sh seed-import seed.json [--mode merge|replace|empty]
```

A backup is a set of files that belong together: `NAME.dump`, `NAME.dump.manifest` (checksum and contents) and, when pg_cron jobs exist, `NAME.dump.cron.sql`. Restore checks the checksum, replaces the schema in a single transaction (all or nothing; `--force` is required to replace an existing schema, which is backed up first), then verifies the result.
A backup taken while the application is running verifies the structure on restore; for a row-count check use `./dbctl.sh backup --quiesce` (it stops the backend for the duration and starts it again, also when the backup fails).

## Data management API (read-only)

List, verify and download backups through the API. These endpoints use the same global `API_AUTH_TOKEN` as the
rest of the API:

    API_AUTH_TOKEN=<output of openssl rand -hex 32>

    curl -H "Authorization: Bearer $TOKEN" http://HOST:8087/api/v1/data-mgmt/overview
    curl -H "Authorization: Bearer $TOKEN" http://HOST:8087/api/v1/data-mgmt/backups
    curl -X POST -H "Authorization: Bearer $TOKEN" http://HOST:8087/api/v1/data-mgmt/backups/<id>/verify
    curl -H "Authorization: Bearer $TOKEN" -o backup.dump http://HOST:8087/api/v1/data-mgmt/backups/<id>/download

Without a valid token the API rejects requests. The backup directory is mounted into the app read-only; only `backups/.dm`
(audit log `audit.jsonl`) is writable, and **downloads are refused while the audit log cannot be written**. Backups
contain everything in the schema (including notification credentials), so keep the token secret and use the API over
a trusted network or behind TLS.

Creating and deleting backups through the API is done by the `dm-worker` service (started by `docker compose up -d`, same image as `app`). Send an `Idempotency-Key` header with every create/delete so that a retry never makes a second task:

    curl -X POST -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $(uuidgen)" \
         -H "Content-Type: application/json" -d '{"note":"before upgrade","quiesce":true}' \
         http://HOST:8087/api/v1/data-mgmt/backups
    curl -H "Authorization: Bearer $TOKEN" http://HOST:8087/api/v1/data-mgmt/tasks/<task_id>

`quiesce` pauses monitoring and API writes while the dump runs, so row counts are recorded and verified on restore; without it the backup runs while the system stays live. If the worker is not running the API answers 503 `worker_unavailable`. Optional `.env` settings: `DM_BACKUP_TIMEOUT_SECONDS` (default 3600), `DM_QUIESCE_WAIT_SECONDS` (30), `DM_TASK_RETENTION` (200 finished tasks kept).

Manual Maintenance without editing the schedule: `POST /api/v1/data-mgmt/state/maintenance` with `{"enabled": true, "note": "..."}` (and `false` to end it) pauses all probes and alerts immediately; `GET /api/v1/data-mgmt/state` shows what is in effect. During a restore, the system additionally refuses writes with HTTP 503 (`system_maintenance`) and a restarted app stays in a read-only shell until the restore is finished.

In the web UI: open the admin page, tab **Data**, enter the token. From there you can see the state of the backup set, create a backup (optionally pausing monitoring while it runs), verify, download and delete backups, follow tasks and read the audit log. Restoring is not available in the UI yet (use `./dbctl.sh restore`).

Troubleshooting `dm-worker`:

- `No module named 'app.data_mgmt'` (the container restarts in a loop): the image in `UPTIME_GUARD_IMAGE` predates data management. Check that `.env` names a release that includes it (the tag a release prints at the end, also written to `.env.example` by the release), then `docker compose pull && docker compose up -d`. An image tag such as `:latest` is only as new as the last time someone pushed it.
- `pg_dump: error: aborting because of server version mismatch`: the database server is newer than the PostgreSQL client inside the image (`PG_CLIENT_MAJOR` at image build time). Use an image built with a client at least as new as your server.
- API answers 503 `worker_unavailable`: `docker compose ps dm-worker` and `docker compose logs dm-worker`.

Safety behaviour worth knowing:

- **A backup exists only when its `.manifest` exists.** Files are written to `backups/.partial/` and renamed into place, the manifest last, so an interrupted backup never leaves a usable-looking `.dump`. A backup name is never overwritten.
- **Backup files are readable by their owner only** (`BACKUP_UMASK`, default `077`), because they contain everything in the schema, including notification credentials. Set `BACKUP_UMASK=027` or `022` if another host user must read them.
- **Only one database operation at a time**: a restore, copy or second backup that finds a restore running stops immediately (lock file `backups/.dm/locks/db.lock`).
- **Restore exit status.** `0` = restored and verified. `1` = failed before the database was touched; the backend is restarted. `3` (or any other non-zero status that is not `1`) = the schema was replaced but a later step failed, or the outcome is unknown: the backend is left **stopped** so nothing runs on a doubtful database; the message says how to continue.
- `RESTORE_LOCK_TIMEOUT=<seconds>` makes a restore give up (and roll back) instead of waiting indefinitely for long-running sessions.

## Switching between your own PostgreSQL and the bundled one

```bash
./dbctl.sh to-container     # copy all data from your PostgreSQL to the bundled one, then switch DB_MODE
./dbctl.sh to-external      # copy all data from the bundled one back, then switch DB_MODE
./dbctl.sh use container    # switch DB_MODE WITHOUT moving data (new deployment), then run: ./dbctl.sh init
```

The source database is never modified, so switching back is always possible. The backend is stopped during the copy. The commands edit only the `DB_MODE` line of `.env`. `to-container` / `to-external` use `PG_HOST` / `PG_PORT` as the address of your own PostgreSQL, so keep them filled in. Add `--force` when the target already contains data (the target is backed up first).

pg_cron jobs of the database are copied too when present. The target must be able to run pg_cron (optional: use a pg_cron-capable `DB_IMAGE` and a compose override — see docs/DB_MODES.md); otherwise the command refuses, or use `--skip-cron` to copy without the jobs. The application itself does not require pg_cron.

## Updating and rolling back

```bash
./dbctl.sh backup --name before-update          # always: the update migrates the database
docker compose pull && docker compose up -d     # the new image migrates the database on start
```

The migration runs once, inside one transaction, in the container entrypoint (`alembic upgrade head`). If it fails the database is left as it was and the container refuses to start; the message says why.

**Rolling back.** Some updates change how data is stored (for example, Maintenance / DND schedules are now stored only as `rules`, and the old `time_windows` table is gone). Go back in this order:

```bash
# 1. with the NEW image still configured, step the database back one revision
docker compose run --rm app alembic downgrade -1
# 2. then point compose.yml / .env at the OLD image tag and start it
docker compose up -d
```

What a downgrade does for the schedules: time-window rules are restored to the old format, and **Cron rules are removed** because the old version cannot express them (each one is listed in the output of step 1).

If you only switch back to the old image without step 1, the old image's start-up fails with `Can't locate revision ...` instead of silently running with wrong data; run step 1 with the new image first. The backup taken before the update is the other way back: restore it with `./dbctl.sh restore` (or the Data page) after starting the old image.

## Scheduled backups and cleanup

Both are Cron schedules (Data page -> Schedule & retention): "every day at 02:00" is `0 2 * * *`, "Sundays at 03:00" is `0 3 * * 0`; month end is `0 0 L * *`; the first Friday is `0 0 * * 5#1`. Times use the server time zone (`TZ`). If the worker was down at the time, a missed run still happens when it is at most the "make up a missed run" minutes late; otherwise it waits for the next time. A change of schedule never makes up the past.

> **Important: scheduled backups are a heavy database operation.** Each backup reads the whole schema (disk I/O and CPU), and a quiesced backup blocks writes while it runs. `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES` (default 60) is the shortest gap you may configure; lowering it makes the load higher and "the previous run is still going when the next is due" more likely. Choose it carefully: keep the interval at least 3 times a backup's real duration (the Data page shows each run's duration) and do not go below 60 minutes unless you have measured. The worker logs `run_finished`, `overrun` (the run takes more than 80% of the interval), `coalesced`, `skipped_misfire` and `backlog` lines (logger `data_mgmt.scheduler`) so a schedule that is too tight shows up quickly, and the Data page shows a warning for it.

## Notes

- Data of the bundled database is stored in `DB_DATA_DIR` (default `./data/postgres`), a host directory that `docker compose down -v` does not remove. Back it up with `./dbctl.sh backup`, not by copying files.
- `DB_IMAGE` (default `postgres:16`, official image) provides the bundled database. pg_cron is optional and not enabled by default. The backup tools (`./dbctl.sh backup / restore / migrate`) run from the application image, whose PostgreSQL client is the same one the web UI uses, so a dump made in the UI restores from the command line and the other way round. That client reads any server up to its own major version.
- `./dbctl.sh psql` opens a psql session inside the bundled database without using the published port.
- `dbctl.sh` needs only `docker compose`, `compose.yml` and `.env` in this directory: the backup/restore tool (`db-migrate.sh`) is part of the application image, so the web UI and the command line always run the same version of it.
