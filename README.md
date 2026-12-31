# Uptime Guard

## Documentation map

This project supports two main audiences:

- End-user deployment: use the bundle-based flow and the end-user docs in [docs/FINAL_USER_GUIDE.md](docs/FINAL_USER_GUIDE.md)
- Developer / ops: use the source-based workflow and the repository docs in [docs/DB_MODES.md](docs/DB_MODES.md), [docs/IMAGE_RELEASE.md](docs/IMAGE_RELEASE.md), and [docs/Notification-Howto.md](docs/Notification-Howto.md)

For the full documentation index and classification, see [docs/README.md](docs/README.md).

## Workflow split

There are two supported workflows:

- Developer workflow: source-based local development using the repo root and `compose.yml`.
- Final-user workflow: pre-built images and the bundle runtime directory.

## Final-user quick start

See [docs/FINAL_USER_GUIDE.md](docs/FINAL_USER_GUIDE.md) for the end-user deployment guide.

For the runtime bundle itself, see [bundle/README.md](bundle/README.md).

## Developer quick start

Use `make build-dev` for local development. Use `make build-release` for a no-cache release build without publishing; it does not start containers unless `START=1`. `PRODUCTION_MODE` follows the build mode (`build-dev`: Development, `build-release`: Production).

## Version, build, and release

App version is defined in the root **`VERSION`** file (single source of truth).

| Intent | Command |
|--------|---------|
| Write `VERSION` into `deploy/build-vars.json` | `make sync-version` |
| Local compose build (stamps `APP_VERSION` from `VERSION`) | `make build-dev` |
| Clean release build, no push (clean first, then build) | `make build-release` |
| Promote a version and print next-step instructions | `make promote-version VERSION=x.y.z` |
| Publish to GHCR + Docker Hub and create the release/tag | `make publish-all` |
| Publish one registry, then create the release/tag | `make release-ghcr-full` / `make release-dockerhub-full`, then `make release-tag` |

- **Build** (local): `make build-dev` / `make build-release` — no registry push.
- **Release** (registry): `make release-ghcr` / `make release-dockerhub` — optional `SYNC=1` runs `sync-version` first.
- Standard release order: promote, update `CHANGELOG.md`, run `make release-prep`, commit release metadata, then publish. See [docs/IMAGE_RELEASE.md](docs/IMAGE_RELEASE.md).

Full dependency order, checklists, and CI notes: **[docs/IMAGE_RELEASE.md](docs/IMAGE_RELEASE.md)**.

Runtime and registry secrets (tokens, DB password, registry credentials) belong in **`deploy/build-vars.local.json`** (git-ignored), which is the last layer and overrides `deploy/build-vars.json` (tracked non-secret settings, defaults and version). The image publisher reads the same merged JSON (environment variables win) and never treats `.env` as configuration. See [deploy/SECRETS.md](deploy/SECRETS.md).

## i18n

Locales live in `web/src/locales/`. Runtime: `web/src/js/i18n.js` (i18next-compatible).

```bash
cd web
npm run check:i18n          # coverage + interpolation
npm run check:i18n:strict   # treat missing keys as errors
npm run check:i18n:ci       # strict + source scan
```

## 1. Bundle `.env` generated from template

| File | Role |
|------|------|
| `bundle/.env.template` | Source template (only `UPTIME_GUARD_*` image references are rendered, from tracked `deploy/build-vars.json`; everything else is a literal end-user default) |
| `bundle/.env.example` | Generated example (run `make bundle-env`); `make build-release` fails when it is stale |
| `scripts/render-bundle-env.sh` | Render script |
| `Makefile` | `bundle-env` target; `bundle-zip` depends on it |
| `release.sh` | Shared local development (`dev`) and clean release-build (`release`) entry point |

```bash
make sync-version
make bundle-env                 # → bundle/.env.example
bash scripts/render-bundle-env.sh --env   # optional local bundle/.env
make bundle-zip
```
