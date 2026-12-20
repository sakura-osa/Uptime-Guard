# Developer Guide

Welcome. This document is the starting point for people who want to work on the **source** of Uptime Guard (build locally, run tests, change code, or prepare releases).

If you only need to **deploy pre-built images**, start with [FINAL_USER_GUIDE.md](FINAL_USER_GUIDE.md) and [bundle/README.md](../bundle/README.md) instead.

For contribution process (PRs, expectations, security reports) see the root [CONTRIBUTING.md](../CONTRIBUTING.md).

---

## Prerequisites

| Tool | Version / notes |
|------|-----------------|
| Python | **3.12** (backend) |
| Node.js + npm | **22** (frontend) |
| Docker Engine + Compose v2 | Required for local stack and image builds |
| PostgreSQL client tools | `psql`, `pg_dump`, `pg_restore` (for DB script tests and some ops) |
| Git | Any recent version |

Optional but useful:

- `jq` (some scripts use it)
- A Python virtual environment tool (venv is fine)

---

## Quick start (local development)

```bash
# 1. Clone
git clone https://github.com/sakura-osa/Uptime-Guard.git
cd Uptime-Guard

# 2. Backend virtualenv + deps
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install --upgrade pip
python3 -m pip install -r backend/requirements-dev.txt

# 3. Frontend deps
cd web && npm install && npm ci && cd ..

# 4. Local secrets / overrides (git-ignored)
umask 077
cp deploy/build-vars.local.json.example deploy/build-vars.local.json
chmod 600 deploy/build-vars.local.json
# Edit deploy/build-vars.local.json and set at least db_pass (and any tokens you need)

# 5. Build and start the local stack (Development mode)
make build-dev
```

`make build-dev` renders config, builds images, and starts containers by default (`START=1`).  
Use `make build-dev START=0` to build only.

After the stack is up:

- Web UI: typically `http://localhost:8088`
- API: typically `http://localhost:8087` (requires `API_AUTH_TOKEN` from your local config)

Stop the stack:

```bash
make down
```

---

## Configuration model (important)

There are **two layers** of non-secret settings and **one ignored secrets layer**:

| File | Tracked? | Role |
|------|----------|------|
| `deploy/build-vars.json` | Yes | Shared defaults + version + image name templates |
| `deploy/build-vars.local.json` | **No** (git-ignored) | Your secrets and personal overrides (last layer wins) |
| Root / bundle `.env` files | Generated | Runtime env for Compose; do not hand-edit tracked examples long-term |

Key rules:

- Put real secrets only in `deploy/build-vars.local.json` or the environment.
- Never commit `deploy/build-vars.local.json`, `.env`, database data, or logs.
- `make check-config-sync` (and every build/release target) verifies that developer and end-user config stay consistent.

See [deploy/SECRETS.md](../deploy/SECRETS.md) and [IMAGE_RELEASE.md](IMAGE_RELEASE.md) for details.

---

## Everyday commands

### Build & run

| Goal | Command |
|------|---------|
| Dev build + start | `make build-dev` |
| Dev build only | `make build-dev START=0` |
| Clean release-style build (no start) | `make build-release` |
| Start existing containers | `make up` |
| Stop | `make down` |
| Logs (app + worker) | `make logs` |

### Tests & quality

| Goal | Command |
|------|---------|
| Backend unit/integration tests | `make test-backend` |
| Frontend tests | `make test-web` |
| Deploy/release script tests (no Docker) | `make test-deploy-scripts` |
| DB migration script tests | `make test-db-scripts` |
| i18n lint (strict) | `make lint-i18n` |
| Config consistency | `make check-config-sync` |
| Enable pre-commit i18n hook | `make install-hooks` |

### Database helpers (local source stack)

See [DB_MODES.md](DB_MODES.md) for the full model.

```bash
make db-status
make db-init
make db-backup
make db-psql
# ... and other targets listed in the Makefile
```

### Version & release (high level)

App version lives in the root **`VERSION`** file.

```bash
make promote-version VERSION=0.0.6
# Update CHANGELOG.md, then prepare and commit the release metadata:
make release-prep
git add VERSION deploy/build-vars.json bundle/.env.example CHANGELOG.md
git commit -m "Release v0.0.6"
# Publish GHCR + Docker Hub and create the GitHub Release/tag:
make publish-all
```

For a single-registry publish, use `make release-ghcr-full` or
`make release-dockerhub-full`, then run `make release-tag`. Full details:
[IMAGE_RELEASE.md](IMAGE_RELEASE.md).

---

## Project layout (high level)

```text
.
├── backend/               # FastAPI app, checkers, services, Alembic
│   ├── app/
│   │   ├── api/           # HTTP routes
│   │   ├── checks/        # Probe implementations
│   │   ├── core/          # Auth, config, logging, …
│   │   ├── services/      # Business logic
│   │   └── ...
│   ├── alembic/           # Migrations
│   └── tests/
├── web/                   # Frontend (vanilla JS + Tailwind + i18n)
│   ├── src/
│   ├── scripts/           # i18n / build helpers
│   └── tests/
├── bundle/                # End-user runtime (images + compose + .env template)
├── deploy/                # Build vars, helpers, secrets guidance
├── scripts/               # Release, render, sync, test harnesses
├── docs/                  # This guide and the rest of the docs
├── compose.yml            # Developer / source-based Compose
├── Makefile               # Primary developer interface
├── VERSION                # Single source of truth for app version
└── CONTRIBUTING.md
```

---

## Documentation map

Start here for deeper topics:

| Topic | Document |
|-------|----------|
| Docs index & audience split | [docs/README.md](README.md) |
| DB modes (container vs external) | [DB_MODES.md](DB_MODES.md) |
| Building & publishing images | [IMAGE_RELEASE.md](IMAGE_RELEASE.md) |
| Checker configuration | [Checkers-Howto.md](Checkers-Howto.md) |
| Operational how-tos | [Howto.md](Howto.md) |
| End-user deployment | [FINAL_USER_GUIDE.md](FINAL_USER_GUIDE.md) |
| Secrets handling | [deploy/SECRETS.md](../deploy/SECRETS.md) |
| Contributing / PRs | [CONTRIBUTING.md](../CONTRIBUTING.md) |
| Security reporting | [SECURITY.md](../SECURITY.md) |

---

## Suggested first tasks for a new developer

1. Get `make build-dev` working and open the UI.
2. Run `make test-web` and `make test-backend` (or the subset relevant to your area).
3. Read [DB_MODES.md](DB_MODES.md) and [IMAGE_RELEASE.md](IMAGE_RELEASE.md) at least once.
4. Make a tiny change (docs, test, or a small UI/string fix) and open a focused PR following [CONTRIBUTING.md](../CONTRIBUTING.md).

---

## Tips

- Prefer the `make …` targets over calling long scripts by hand; they enforce config-sync and consistent environment.
- Frontend i18n is strict in CI (`make lint-i18n` / `npm run check:i18n:ci`). Run it early when you touch UI strings.
- The data-management worker (`dm-worker`) uses the **same backend image** as `app`. Building only one of them leaves the other stale.
- If something about config drifts, `make check-config-sync` usually tells you exactly what to fix.

Happy hacking.
