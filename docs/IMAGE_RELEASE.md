# Build & Image Release Guide

This document covers **local/dev builds** and **registry image releases**, and how the single version source (`VERSION`) ties into both.

Related files:

| File | Role |
|------|------|
| [`VERSION`](../VERSION) | **Single source of truth** for the app version (one line, e.g. `1.2.3`) |
| [`scripts/sync-version.sh`](../scripts/sync-version.sh) | Writes `VERSION` → `deploy/build-vars.json` (`version` + image tags) |
| [`scripts/with-build-metadata.sh`](../scripts/with-build-metadata.sh) | Injects `APP_VERSION` / Git metadata before local builds |
| [`scripts/release-images.sh`](../scripts/release-images.sh) | Build + push images to GHCR / Docker Hub |
| [`deploy/build-vars.json`](../deploy/build-vars.json) / [`deploy/build-vars.local.json.example`](../deploy/build-vars.local.json.example) | Shared settings render to `.env`; local registry credentials stay in the ignored override |
| [`Makefile`](../Makefile) | Convenience targets below |

---

## Version model (read this first)

```text
VERSION                          ← only place you hand-edit the version number
   │
   ├─ make sync-version          → deploy/build-vars.json
   │                                (templates: {{version}}, UPTIME_GUARD_*_IMAGE, …)
   │
   ├─ make build-dev / build-release → APP_VERSION baked via with-build-metadata
   │   (compose / local)            (reads VERSION even if you skip sync)
   │
   └─ make release-ghcr / …      → same APP_VERSION stamped into both images
                                    (build-info.json + OCI labels)
```

**When do you need `sync-version`?**

| Goal | Need `make sync-version`? |
|------|---------------------------|
| Only stamp the version into Docker images (compose build or registry release) | **No** — scripts read `VERSION` directly |
| Render templates / `.env` that use `{{version}}` or `UPTIME_GUARD_*_IMAGE` from build-vars | **Yes** — run sync before render / `make build-dev` |
| CI: ensure JSON has not drifted from `VERSION` | Use `scripts/sync-version.sh --check` |

**Standard release flow** (promote, review/commit, then publish):

```bash
make promote-version VERSION=1.2.3
# Update CHANGELOG.md, then prepare generated release metadata.
make release-prep
git add VERSION deploy/build-vars.json bundle/.env.example CHANGELOG.md
git commit -m "Release v1.2.3"
make publish-all
```

`promote-version` updates `VERSION` and `deploy/build-vars.json` only; it does not commit, tag, or publish. `publish-all` verifies the committed version, publishes both registries, builds the deployment bundle, pushes committed `main` if needed, and creates the GitHub Release/tag. For one registry, run `make release-ghcr-full` or `make release-dockerhub-full`, followed by `make release-tag`.

---

## Services and images (data management)

| Compose service | Image | Started by |
|-----------------|-------|------------|
| `app` | backend image | `make build` / `up` / `docker compose up -d` |
| `dm-worker` | **the same backend image** (entrypoint `python -m app.data_mgmt.worker`) | same commands: `compile_backend.sh` builds **and** starts both |
| `web` | web image | unchanged |

There is no separate worker image. The local Compose build tags two images (`<project>-app`, `<project>-dm-worker`, identical content), which is why `deploy/compile_backend.sh` builds both services: building only `app` would leave `dm-worker` on a stale image.

The backend image carries PostgreSQL client tools (`PG_CLIENT_MAJOR`, default 18; it must be >= your database server's major version). Both Dockerfiles **fail the build** if `app.data_mgmt.worker` or the tools are missing, and `scripts/release-images.sh` re-checks the built image (`docker run ... import app.data_mgmt.worker`, `pg_dump --version`, ...) **before pushing**, so an image that would crash-loop `dm-worker` is never published.

**Bundle consistency.** `bundle/.env.example` takes its image references from build-vars, which can differ from what a release really pushed (`REGISTRY_NAMESPACE`/`IMAGE_TAG`). After building both images, `release-images.sh` therefore re-renders `bundle/.env.example` with exactly the images it built (`REFRESH_BUNDLE_ENV=0` to skip). A bundle `.env` that still says `:latest` while releases are tagged `1.2.3` pulls an OLD image without data management: copy the refreshed `UPTIME_GUARD_IMAGE` / `UPTIME_GUARD_WEB_IMAGE` lines into your `.env`, then `docker compose pull && docker compose up -d`.

**Configuration files that must change together** (`make check-config-sync`, run automatically by `build-dev`, `build-release`, `image-build`, `release-*` and `bundle-zip`; `SKIP_CONFIG_CHECK=1` bypasses it):

| File | Kind |
|------|------|
| `compose.yml`, `bundle/compose.yml` | local source build and end-user image deployment; both define `app` + `dm-worker` |
| `.env.template` | source of the local `.env` (placeholders need shared build-vars) |
| `.env.example` | hand-maintained local example; must name every `.env.template` variable |
| `bundle/.env.template` -> `bundle/.env.example` | rendered by `make bundle-env` |

## Command flow: development, production build, and deployment

| Goal | Command | What it does |
|------|---------|--------------|
| Local development build | `make build-dev` (`make build-dev START=0` for images only) | Uses root `compose.yml`; renders config, builds, and starts services by default |
| Release build | `make build-release` (builds only; `START=1` to clean with `down -v` and start containers) | No-cache build with root `compose.yml` and a fresh `web/dist`; `PRODUCTION_MODE=Production`; never pushes |
| Promote a version | `make promote-version VERSION=x.y.z` | Updates `VERSION` and generated build metadata, then prints commit/publish guidance |
| Prepare a release | `make release-prep` | lint, config check, version sync, and bundle env refresh; does not build or publish images |
| Publish both registries and create release/tag | `make publish-all` | Publishes GHCR + Docker Hub and then creates the GitHub Release/tag |
| Publish one registry | `make release-ghcr-full` / `make release-dockerhub-full` | Runs release prep, builds tagged images, verifies the backend image, and pushes; finish with `make release-tag` |
| Deploy/use the published product | files in `bundle/` | image-based Compose deployment; use `bundle/dbctl.sh` against the deployment `.env` |

`make db-*` operates the local source-build deployment through `deploy/db_ctl.sh` and root `compose.yml`.
For a deployed production instance, run `dbctl.sh` from `bundle/`; both entry points use the same DB control
implementation, with the appropriate Compose file and `.env` for their deployment context.

## 1. Local / developer build

These flows stay on your machine (compose / `release.sh`). They do **not** push to a registry.

### 1.1 Local development (`make build-dev`)

```bash
# Optional: if you changed VERSION and also need build-vars templates updated
make sync-version

# Build and start development services with APP_VERSION + Git metadata
make build-dev

# Build images only, without restarting containers
make build-dev START=0

# Start existing containers without rebuilding
make up
```

- `make build-dev` renders local config, builds the images, and starts app, worker, and web by default.
- `make build-dev` / `make build-release` / `make up` go through `scripts/with-build-metadata.sh`.
- If `APP_VERSION` is unset, it is taken from **`VERSION`**.
- Git branch/commit/tag, build time, and i18n check status are collected automatically.
- With `START=1` (the default of `build-dev`) and `DB_MODE=container`, set `db_pass` in `deploy/build-vars.local.json` before starting services.
  Build-only runs (`make build-dev START=0` and the default `make build-release`) do not start a database and do not require that runtime secret.

Inspect what would be stamped (no Docker required):

```bash
make build-meta
```

### 1.2 Release build: clean first, then build (`make build-release`)

Rebuilds every image with `--no-cache` and refreshes `web/dist`, with `PRODUCTION_MODE=Production`. By default it does **not** touch or start containers. `START=1` first stops and removes the old containers (`docker compose down -v --remove-orphans`) and then starts the services. It never pushes to a registry.

```bash
make build-release            # no-cache rebuild only (default)
make build-release START=1    # clean (down -v), rebuild, start
```

For a registry release, use `make release-ghcr-full` or `make release-dockerhub-full`.

### 1.3 Build checklist (local)

1. Edit `VERSION` only if the product version changed.
2. `make sync-version` if templates / build-vars consumers need the new number.
3. `make build-dev` for local development or `make build-release` for a clean release build.
4. Do **not** put a long-lived `APP_VERSION` in runtime `.env` for end users — the image already carries `build-info.json`; a stale `.env` overrides and is flagged on the System Information page.

---

## 2. Registry release (publish images)

Optional layer: build backend + web images and push to **GHCR** or **Docker Hub**.

### 2.1 One-time setup

```bash
umask 077
cp deploy/build-vars.local.json.example deploy/build-vars.local.json
chmod 600 deploy/build-vars.local.json
# Add registry credentials to the ignored local vars file; set namespace/image settings in build-vars.json.
```

- The developer `.env` is rendered from shared `deploy/build-vars.json` and ignored `deploy/build-vars.local.json`;
  registry credentials are excluded from `.env`.
- Root Compose reads `.env`. The publisher reads merged JSON directly and never reads `.env`, so direct
  `scripts/release-images.sh` invocations cannot use stale rendered settings.
- Persistent settings live in JSON only. Precedence is environment variables (explicit one-shot/CI override)
  > local JSON > shared JSON. Application/runtime secrets are not imported by the publisher.
- The local JSON may override shared keys and also holds secrets plus the DB helper-managed `db_mode` key.
  For example, `make release-dockerhub` explicitly overrides the configured provider for that invocation.

### 2.2 Publish commands

| Command | Meaning |
|---------|---------|
| `make release-ghcr` | Build + push both images to GHCR |
| `make release-dockerhub` | Build + push both images to Docker Hub |
| `make image-build` | Same script; publisher settings come from merged JSON / explicit environment overrides |
| `TARGET=backend` / `TARGET=web` | Only one image |
| `SYNC=1 …` | Run `sync-version` **before** build/push |
| Script `--dry-run` / `--no-push` | Print commands only / build without push |

**Direct image-publish example** (for image-only publishes; use the standard flow above for a versioned release):

```bash
SYNC=1 IMAGE_TAG=1.2.3 make release-ghcr
```

Equivalent explicit steps:

```bash
echo 1.2.3 > VERSION
make sync-version
IMAGE_TAG=1.2.3 make release-ghcr
```

Publish only one component:

```bash
SYNC=1 IMAGE_TAG=1.2.3 make release-ghcr TARGET=backend
SYNC=1 IMAGE_TAG=1.2.3 make release-dockerhub TARGET=web
```

Dry-run / build without push:

```bash
scripts/release-images.sh --dry-run all
scripts/release-images.sh --no-push all
```

### 2.3 What gets stamped into the images

**`APP_VERSION` priority** (first non-empty wins):

1. Environment `APP_VERSION`
2. Root **`VERSION`** file
3. `IMAGE_TAG` with leading `v` stripped (if tag is not `latest`)
4. `deploy/build-vars.json` → `version` (fallback)

Also stamped (via `scripts/common/build-meta.sh`): build time (UTC), Git branch/commit/tag, dirty flag, i18n check. Written to `/app/build-info.json` (API) and `/build-info.json` (web), plus OCI labels. Shown on the System Information page.

**Note:** `IMAGE_TAG` is the **registry tag** (`1.2.3`, `latest`, …). It does not have to equal `APP_VERSION`, but for releases they should stay aligned (bare `VERSION`, **no** leading `v`).

### 2.4 GHCR example

```bash
# set REGISTRY_NAMESPACE in deploy/build-vars.local.json (or export it)
# set REGISTRY_USERNAME and REGISTRY_TOKEN (or REGISTRY_PASSWORD) in deploy/build-vars.local.json

echo 1.2.3 > VERSION
SYNC=1 IMAGE_TAG=1.2.3 make release-ghcr
```

Produces:

```text
ghcr.io/<namespace>/uptime-guard-app:v1.2.3
ghcr.io/<namespace>/uptime-guard-web:v1.2.3
```

### 2.5 Docker Hub example

```bash
# set REGISTRY_NAMESPACE in deploy/build-vars.local.json (or export it)
# set REGISTRY_USERNAME and REGISTRY_PASSWORD in deploy/build-vars.local.json

echo 1.2.3 > VERSION
SYNC=1 IMAGE_TAG=1.2.3 make release-dockerhub
```

Produces:

```text
docker.io/<user>/uptime-guard-app:v1.2.3
docker.io/<user>/uptime-guard-web:v1.2.3
```

### 2.6 Release checklist

1. Promote with `make promote-version VERSION=X.Y.Z`.
2. Update `CHANGELOG.md`, then run `make release-prep`.
3. Review and commit `VERSION`, `deploy/build-vars.json`, `bundle/.env.example`, and `CHANGELOG.md`.
4. Ensure the commit is on a clean `main` branch, with `main` not behind `origin/main`.
5. Set registry auth in `deploy/build-vars.local.json`, environment variables, or `docker login`.
6. Run `make publish-all` to publish both registries and create the GitHub Release/tag.

For a single-registry release, run `make release-ghcr-full` or `make release-dockerhub-full`, then `make release-tag`. Tag creation is centralized in `release-tag`; do not push a Git tag manually as part of this flow. If the image publisher refreshed `bundle/.env.example` with the actual image references, `release-tag` validates and commits that generated file before pushing `main`.

### 2.7 Configuration precedence and safety

- Variables already set in the environment **win** over local JSON and shared JSON; use these as explicit invocation-time overrides, not persisted configuration.
- Only an explicit allowlist of publishing/build settings is imported from merged JSON; application secrets are excluded.
- `.env` is generated for Compose/runtime use and is not an input to image publishing.
- Persist registry credentials only in `deploy/build-vars.local.json`; environment variables or `docker login` are available for explicit one-shot/CI use.
- Registry namespace and image names are lower-cased (GHCR requirement). Placeholder namespaces from the example file are refused.
- Proxy: `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` are forwarded to `docker build` when set.

---

## 3. Command map (build vs release)

### TL;DR — pick one purpose

| 目的 | 命令 | 说明 |
|------|------|------|
| **完整发版**（推荐） | `make publish-all` | 发布 GHCR + Docker Hub，再创建 GitHub Release/tag |
| 仅发版到 GHCR | `make release-ghcr-full`，然后 `make release-tag` | 门禁 + sync → **docker build** → **push**，再创建 Release/tag |
| 仅发版到 Docker Hub | `make release-dockerhub-full`，然后 `make release-tag` | 同上 |
| 预备版本 | `make promote-version VERSION=x.y.z` | 更新版本/build-vars 并打印下一步提交和发布提示 |
| 只做门禁/同步、不推送 | `make release-prep` | lint-i18n、config-sync、sync-version、bundle-env |
| 本地开发构建并启动 | `make build-dev` | compose.yml；`START=0` 只构建不启动 |
| 本地 release 构建（先清理再构建） | `make build-release` | `down -v` + `--no-cache` 构建 + `web/dist`；默认不启动，`START=1` 才清理并启动；不推送 |
| 只对齐版本号到 build-vars | `make sync-version` | 改过根目录 `VERSION` 后跑 |
| 用户侧 bundle zip | `make bundle-zip` | 需已 sync；含 check-config-sync + bundle-env |

```bash
# 标准版本发布流程
make promote-version VERSION=1.2.3
# 更新 CHANGELOG.md 后：
make release-prep
git add VERSION deploy/build-vars.json bundle/.env.example CHANGELOG.md
git commit -m "Release v1.2.3"
make publish-all
```

`make publish-all` 会运行 release-prep、构建并推送两个镜像仓库，再通过共享 `release-tag` 目标创建 GitHub Release/tag。`release-ghcr-full` 和 `release-dockerhub-full` 只发布镜像；单仓库发布后还需运行 `make release-tag`。

---


### 3.0 `START` — build without starting containers

`make build-dev` and `make build-release` (and the underlying `deploy/compile_*.sh` scripts) build and start local containers by default.

| Value | Behavior |
|-------|----------|
| `START=1` (default for `build-dev`) | Build, then `docker compose up -d` (for `build-release`: `down -v` first) |
| `START=0` (default for `build-release`) | Build images only (for `build-release`: no `down -v` and no start). |

```bash
make build-dev                  # build + start
make build-dev START=0          # build only
make build-release              # clean first (down -v), then no-cache build + web/dist + start
make build-release              # no-cache build only (default)
make build-release START=1      # clean (down -v), no-cache build, start
```

`make up` starts existing containers without rebuilding.

### 3.1 Two release paths (do not mix casually)

```text
                         edit VERSION (if needed)
                                   │
                                   ▼
                          make sync-version
                    (VERSION → deploy/build-vars.json)
                                   │
                 ┌─────────────────┴──────────────────┐
                 ▼                                    ▼
        A) LOCAL STACK                         B) REGISTRY PUBLISH
        build-dev / build-release                 release-ghcr / release-dockerhub
        (START=0 supported)                    (needs local registry config + login)
```

- **A** runs the local development stack or creates clean production images and `web/dist`.
- **B** builds and **pushes** images to GHCR or Docker Hub.
- You do **not** need `build-release` before `release-ghcr` (registry script builds its own images).
- You **do** need version/config gates consistent before either path.

### 3.2 Required order before a registry release (`release-ghcr` / `release-dockerhub`)

| Step | Make target | Required? | Why |
|------|-------------|-----------|-----|
| 1 | `lint-i18n` | **Strongly recommended** (gate) | Fail on missing/hardcoded i18n before shipping UI |
| 2 | `check-config-sync` | **Yes** (also auto-run by release targets) | `compose.yml` vs `bundle/compose.yml` and `.env.template` vs `bundle/.env.template` must match apart from the differences declared in `deploy/compose-sync.json` |
| 3 | `sync-version` | **Yes** if `VERSION` changed (or always safe) | Stamps `deploy/build-vars.json` |
| 4 | `render-env` | **Yes** (also run by publish targets) | Renders runtime and release settings to `.env`; credential values stay blank |
| 5 | `bundle-env` | Recommended for product zip consumers | Renders `bundle/.env.example` |
| 6 | `bundle-zip` | Optional | Builds `uptime-guard-bundle.zip` for offline/end-user |
| 7 | `build-meta` | Optional | Prints `BUILD_*` metadata only (no side effects) |
| 8 | `release-ghcr` or `release-dockerhub` | **Yes** | Build + push images (`IMAGE_TAG=…` (bare version)) |

**Not required for registry publish:** `make build-dev`, `make build-release`, or `make up`.

### 3.3 One-shot batch commands

```bash
# Registry: lint + sync + bundle env, then push GHCR with tag v$(VERSION)
make release-ghcr-full

# Same for Docker Hub
make release-dockerhub-full

# Override tag
make release-ghcr-full IMAGE_TAG=1.2.3

# Prep only (no push)
make release-prep

# Clean local release build (no push)
make build-release
```

`release-prep` runs, in order:

1. `lint-i18n`
2. `check-config-sync`
3. `sync-version`
4. `render-env`
5. `bundle-env`

Then `release-*-full` runs the matching publish target with  
`IMAGE_TAG` defaulting to the contents of root `VERSION` (no leading `v`).

Manual equivalent:

```bash
make release-prep
IMAGE_TAG=$(tr -d '[:space:]' < VERSION) make release-ghcr
```

### 3.4 Quick map

```text
                    edit VERSION
                          │
                          ▼
                 make sync-version
                 (optional for pure image stamp;
                  required for build-vars templates)
                          │
          ┌───────────────┴───────────────┐
          ▼                               ▼
   LOCAL BUILD                      REGISTRY RELEASE
   make build-dev / up              make release-ghcr-full
   make build-release               make release-dockerhub-full
   make build-dev START=0           SYNC=1 IMAGE_TAG=$(tr -d '[:space:]' < VERSION) make release-ghcr
```

| Intent | Command |
|--------|---------|
| Align build-vars with `VERSION` | `make sync-version` |
| CI: fail if build-vars drifted | `bash scripts/sync-version.sh --check` |
| Compose build with version stamp | `make build` |
| Local development build (+ start) | `make build-dev` |
| Local development **images only** | `make build-dev START=0` |
| Clean release build and `web/dist` | `make build-release` |
| Full GHCR release (recommended) | `make release-ghcr-full` |
| Full Docker Hub release | `make release-dockerhub-full` |
| Publish to GHCR (semver, manual) | `SYNC=1 IMAGE_TAG=$(tr -d '[:space:]' < VERSION) make release-ghcr` |
| Publish to Docker Hub (semver) | `SYNC=1 IMAGE_TAG=$(tr -d '[:space:]' < VERSION) make release-dockerhub` |
| Publish one image only | add `TARGET=backend` or `TARGET=web` |
| End-user zip after env render | `make bundle-zip` |

---

## 4. Later: public repo + GitHub Actions

Same scripts; only the trigger and secrets change:

1. Keep `VERSION` in git (or derive it from the git tag in CI and write `VERSION` before sync).
2. CI step: `bash scripts/sync-version.sh` or `--check`.
3. CI step: `IMAGE_TAG=$(tr -d '[:space:]' < VERSION) make release-ghcr` with `REGISTRY_*` from GitHub Secrets.
4. Do not commit `deploy/build-vars.local.json` or tokens inside `build-vars.json`.

---

## 5. Example registry settings

```json
{
  "REGISTRY_PROVIDER": "ghcr",
  "REGISTRY_NAMESPACE": "my-org",
  "IMAGE_TAG": "1.2.3",
  "APP_IMAGE_NAME": "uptime-guard-app",
  "WEB_IMAGE_NAME": "uptime-guard-web"
}
```

Put non-secret values in `deploy/build-vars.json` and credentials in the ignored
`deploy/build-vars.local.json` (see [`deploy/build-vars.local.json.example`](../deploy/build-vars.local.json.example)).
