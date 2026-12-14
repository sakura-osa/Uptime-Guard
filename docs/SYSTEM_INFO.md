# System Information

`http://<web>/system.html` (API: `GET /api/v1/system`) answers "what exactly is running, and is it healthy?" for
two audiences, shown as two tabs:

| Tab | For | Contents |
|---|---|---|
| **Overview** | operators, end users | health summary and issues; application (version, build time, uptime, time zone, web UI version); monitoring (targets, groups, last check, interval, maintenance / Do-Not-Disturb now); data retention; database (connection, latency, version, size, schema state); storage and logs; ports |
| **Developer** | developers, support | API image build (git branch / commit / tag / dirty, i18n check, where the shown version comes from, overrides); web image build; runtime (Python, OS, container, uid); libraries; database internals (driver, user, pool); container proxy variables; UI language and config |

**Copy diagnostics** puts an English Markdown report of both tabs on the clipboard, with UTC timestamps. It excludes
credentials, but may include internal hostnames, paths, and infrastructure details; review it before sharing.

## Where each value comes from

| Kind | Value | Source | Can go stale? |
|---|---|---|---|
| Build time (image) | version, build time, git facts, i18n check | `build-info.json` written into the image by the Dockerfile | No: it cannot be shadowed by `.env` |
| Operator-supplied | `APP_VERSION` / `BUILD_TIME` overrides | environment (`.env`) | Yes. Wins over the image **and is flagged** when it differs |
| Runtime | uptime, db connection / size / schema, counts, last check, windows | probed per request | No |
| Deployment | ports, host folders | `.env` values | They describe configuration, not what is bound |

Resolution order for version / build time: environment override → image `build-info.json` → `0.0.0-dev`. Git facts only
ever come from the image (or, for source runs, the `BUILD_GIT_*` environment).

### Build pipeline

```
scripts/common/build-meta.sh  ->  BUILD_TIME, BUILD_GIT_*, BUILD_I18N_CHECK   (UTC, dirty flag, not-run when deps missing)
        |                              make build-meta   prints them
        v
docker build --build-arg ...   (release-images.sh, with-build-metadata.sh / make *, compose.* build.args)
        |
        +-- backend/Dockerfile  RUN python -c ...  -> /app/build-info.json      + OCI labels
        +-- web/Dockerfile      RUN node -e ...    -> /usr/share/nginx/html/build-info.json (+ ENV for config.json)
```

Compose files must **not** pass `APP_VERSION: ${APP_VERSION:-}` to a container's `environment:` — that injects an *empty*
value which overrides what the image carries. Only build args pass these values.

nginx serves `/config.json` and `/build-info.json` with `Cache-Control: no-store` and answers 404 (not `index.html`)
when they are missing.

## Issues the page reports

| Code | Level | Meaning / what to do |
|---|---|---|
| `db_unreachable` | error | The API cannot query the database. Check the DB container and the credentials in `.env`. |
| `migration_behind` | error | Schema older than this version expects. Restart the app so migrations run. |
| `migration_ahead` | warning | Schema newer than this build understands: an older image is running against a newer database. |
| `migration_not_initialised` | warning | No Alembic version table yet. |
| `version_override` | warning | `.env` pins a version / build time different from the image. Remove it from `.env`. |
| `web_api_version_mismatch` | warning | Web and API images differ (half-finished upgrade). Pull and restart both. |
| `no_recent_checks` | warning | Targets are being checked but nothing was recorded for > 3 intervals (min 10 min): scheduler stalled. |
| `no_checks_recorded` / `no_targets` | info | Fresh install. |
| `maintenance_active` / `dnd_active` | info | A window is active right now. |
| `build_info_missing` | info | Development build without stamped metadata. |

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `SYSTEM_INFO_DETAIL` | `standard` | `minimal` drops the Developer section, host paths and the database host from the API response. |
| `BUILD_INFO_FILE` | `<app root>/build-info.json` | Alternative location of the image build info (tests, custom images). |

The endpoint requires the shared `API_AUTH_TOKEN` bearer token (except the public config bootstrap endpoint and
`/healthz`), and browser origins must be explicitly listed in `CORS_ALLOWED_ORIGINS`. The response excludes
credentials (no passwords, connection URL, or raw environment; proxy URLs are stripped of credentials), but
hostnames, paths, and library versions are still operational details. Use `SYSTEM_INFO_DETAIL=minimal` when those
details are not needed.

## API response (schema_version 2)

```
{ schema_version, generated_at,
  status:   { level: ok|warning|error, issues: [{ code, level, params }] },
  overview: { application, monitoring, database{ migration{current, head, state} }, storage, network },
  developer: { build, runtime, packages, database, environment } | null }
```
Issues are codes with parameters; the UI owns the wording, so they are translated.

## Tests

`backend/tests/test_build_info.py`, `backend/tests/test_system_info.py` (including the non-superuser and timeout cases),
`web/tests/system.page.test.mjs` (language switching, loading / error states, escaping, diagnostics bundle),
`web/tests/repo.hygiene.test.mjs` (imports resolve; nothing the build needs is git-ignored).
