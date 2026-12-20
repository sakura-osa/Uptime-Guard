# Local secrets (build-vars)

Do **not** put tokens, passwords, or personal registry credentials in tracked files
(`deploy/build-vars.json`).

## Setup

```bash
cp deploy/build-vars.local.json.example deploy/build-vars.local.json
# edit deploy/build-vars.local.json with real values
```

## Merge order (later wins)

1. `deploy/build-vars.json` — tracked, non-secret settings (defaults, ports, DB mode, log level, hosts) and `version` (from `VERSION` via `make sync-version`)
2. `deploy/build-vars.local.json` — **local secrets and machine overrides** (git-ignored; also holds `db_mode` as written by `db_ctl`)

A generated last layer (`deploy/.build-mode.json`, git-ignored) pins `production_mode` to the build mode: `Development` for `build-dev`, `Production` for `build-release`; the `production_mode` value in the JSON files is only a fallback.

Used by `render_env_file`, `make build-dev` / `make build-release` (`release.sh`) and `scripts/release-images.sh`.

## Application API token

`api_auth_token` protects the application APIs (including entity, configuration, statistics, and system-information
routes and data-management endpoints). Generate a token with `openssl rand -hex 32` and store it only in the ignored `deploy/build-vars.local.json`.
The token must be at least 32 characters. The browser asks for it on first API use and keeps it in that tab's
`sessionStorage`; do not put it in tracked web config or URLs. `data_mgmt_admin_token` is accepted only as a
legacy fallback when `api_auth_token` is unset; new deployments should configure the global token only.

Set `cors_allowed_origins` in the appropriate non-secret build-vars layer to the exact browser origin(s), comma
separated, for example `https://status.example.com`. Do not use `*`. The API and web ports bind to loopback by
default; put a trusted TLS reverse proxy in front for remote access, and do not publish the database port publicly.

For an embedded web UI, set `frame_ancestors` to the exact parent origin(s), comma separated, in the non-secret
build-vars layer. Leave it empty to keep same-origin framing only; do not use `*`.

## Registry publish

`scripts/release-images.sh` reads `REGISTRY_*` and `IMAGE_TAG` from the environment first, then from the merged build vars.
Keep `REGISTRY_TOKEN` / `REGISTRY_PASSWORD` in the git-ignored `deploy/build-vars.local.json` or in the environment, not in tracked JSON.
See [docs/IMAGE_RELEASE.md](../docs/IMAGE_RELEASE.md).

## If secrets were ever committed

1. Revoke GitHub PATs / rotate Bark keys / change DB passwords.
2. Remove values from git history (`git filter-repo` / BFG) if the repo was pushed.
3. Keep only placeholders in tracked JSON going forward.

## Image names (not secrets, but avoid duplicate keys)

| Key | Role |
|-----|------|
| `UPTIME_GUARD_IMAGE` / `UPTIME_GUARD_WEB_IMAGE` | **Runtime** pull refs for the end-user bundle (`.env` → `bundle/compose.yml`). Updated by `make sync-version`. |
| `APP_IMAGE_NAME` / `WEB_IMAGE_NAME` | Short names used when **publishing** (`release-images.sh` builds `registry/ns/name:tag`). |
| `BACKEND_IMAGE` / `WEB_IMAGE` | Optional **publish-only** full overrides, environment variables only — do **not** put them in build-vars. |

## Proxy (single spelling in build-vars)

Use only lowercase in build-vars: `http_proxy`, `https_proxy`, `no_proxy`.  
`.env.template` maps them to `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` for Compose and the app.

