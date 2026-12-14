# System Information · Services Tab Design

**Project:** Uptime Guard  
**Scope:** Add a dedicated **Services** tab to the `system.html` / System Information module  
**Goal:** Show the **health** and **reachability** of each Compose service  
**Constraints:** Do **not** mount `docker.sock` by default; perform application-level probes; keep i18n and styling consistent with the existing DaisyUI / System page  
**Document version:** 1.0  
**Date:** 2026-10-18  

---

## 1. Background and goals

### 1.1 Background

System Information currently has two tabs:

| Tab | Responsibility |
|---|---|
| **Overview** | Operations view: version, monitoring scale, database, storage paths, and ports |
| **Developer** | Development/support details: git, runtime, container facts, connection pool, and proxy (can be hidden by `SYSTEM_INFO_DETAIL=minimal`) |

Users need to see at a glance whether **app / dm-worker / web / db** are healthy and reachable from the application's perspective, without introducing resource graphs or requiring the Docker API.

### 1.2 Goals

1. Add a dedicated **Services** tab between Overview and Developer.
2. Primarily use a table to show each service's:
   - Identity (id and role description)
   - Health (application-level health)
   - Reachability (whether the probe connected successfully)
   - Latency, details, and most recent probe time
3. Perform probes in the **backend**; the frontend only renders the report.
4. Route all UI text through i18n (`N_()` / `t()`) and align styling with existing System cards and DaisyUI.
5. **Do not depend on** `docker.sock`; do not present Docker's `healthy/unhealthy` state as if it were an official application status.

### 1.3 Non-goals

- CPU / memory time-series charts (separate proposal).
- Replacing external monitoring (Prometheus, etc.).
- Proving that the browser's network can reach the Web UI (the page can show configuration guidance and service-side probes only).
- Exposing additional sensitive host paths in `minimal` mode.

---

## 2. Existing implementation details (must be respected)

### 2.1 Frontend

| File | Responsibility |
|---|---|
| `web/src/system.html` | Shell: `#system-info-tabs`, `#system-info-content`, refresh / copy |
| `web/src/js/system/page.js` | `state` → `render()`; `renderTabs` / `renderCards` |
| `web/src/js/system/model.js` | `TABS`, `buildView`, card rows, issue text |
| `web/src/js/system/format.js` | Duration, byte, and date formatting |

Existing tab definition:

```js
export const TABS = [
  { id: "overview", title: N_("Overview") },
  { id: "developer", title: N_("Developer") },
];
```

The existing card rendering pattern is a rounded, bordered section with `<dl>` rows. The Services tab should be **table-oriented**. Reuse the same outer section container class and use an inner `<table>` to preserve the visual hierarchy.

### 2.2 Backend

| Capability | Current implementation |
|---|---|
| `GET /api/v1/system` | Diagnostic snapshot; includes database connectivity and latency |
| `GET /healthz` | App liveness |
| `tasks.worker_status(backup_dir)` | dm-worker heartbeat (`.dm/worker.json`) |
| Compose service names | `app`, `dm-worker`, `web`, `db` (profile) |

### 2.3 Mounts and network (bundle)

- app: `DB_BACKUP_DIR` → `/backups` (read-only) plus `.dm` (writable audit state); **the worker heartbeat is readable**.
- Services in the same Compose project share a network by default. The app can probe `web` and `db` by service name (the database already has a more complete probe).

---

## 3. Concepts

### 3.1 Health vs. Reachability

| Term | Meaning | Suggested UI values |
|---|---|---|
| **Health** | Whether the component is functioning correctly from a business/application perspective | `ok` / `degraded` / `down` / `unknown` |
| **Reachability** | Whether this probe, initiated by app, successfully connected | `reachable` / `unreachable` / `not_applicable` / `skipped` |

Keep these as independent fields. Do not collapse “TCP is reachable but the application is unhealthy” into a single boolean.

### 3.2 Status enumeration (stable API contract)

**`status` (combined status, useful for sorting and badge colors):**

| Value | Meaning |
|---|---|
| `ok` | Healthy and reachable when reachability applies |
| `degraded` | Reachable but abnormal (for example, high latency, stale worker heartbeat, or a connected database with migration issues) |
| `down` | Explicit failure |
| `inactive` | Not enabled in the current deployment (for example, no bundled `db` container when `DB_MODE=external`) |
| `unknown` | Not probed, or missing permissions/configuration |

**`level` (aligned with existing issues; optionally included in the global banner):**

- `error` | `warning` | `info`

### 3.3 Probe perspective (must be explained in a UI footnote)

Except for the app self-check, all probes are initiated **from inside the app container**:

- They reflect reachability and service heartbeat **inside the Docker / Compose network**.
- They do **not guarantee** the path from an end user's browser to the host's `WEB_PORT` / `API_PORT`. That information continues to be covered by the Overview port and `API_BASE_URL` guidance.

Example footnote key: `Probes run from the API container on the Compose network. They do not prove browser reachability from your device.`

---

## 4. Probe specifications by service

### 4.1 `app`

| Item | Specification |
|---|---|
| Health | If the process responds, report `ok`; optionally include `config_loaded` and the Maintenance flag (reuse `/healthz` semantics) |
| Reachability | `not_applicable` (self) or always reachable |
| Latency | Optional: duration of the internal health call (normally negligible) |
| Implementation | Construct the result directly, or use `httpx` / `aiohttp` to call `http://127.0.0.1:8000/healthz` |

### 4.2 `db`

| Item | Specification |
|---|---|
| Health | Reuse the database probe from `system_info`: `connected`, migration heads, and an optional latency threshold |
| Reachability | `connected == true` → reachable |
| Latency | Existing `latency_ms` |
| Inactive | Not applicable: both external and container modes require a database; only the topology differs. If the bundled container is not running and the connection fails, report `down`, not `inactive` (unless a database-free mode is supported in the future) |
| Detail fields | `mode`, `server_version`, and a migration summary (consistent with Overview; no secrets) |

### 4.3 `dm-worker`

| Item | Specification |
|---|---|
| Health | `tasks.worker_status(backup_dir)["alive"]` |
| Reachability | Heartbeat file is readable and not stale → reachable; missing/stale file → unreachable |
| Details | `last_seen` / age in seconds; optionally the latest task state if inexpensive to obtain |
| Path | Same as data management: `DATA_MGMT_BACKUP_DIR` or `/backups` |
| Note | This is **not** the literal Docker healthcheck. Use the label “Worker heartbeat.” |

Suggested threshold: use semantics consistent with the existing healthcheck (for example, heartbeat older than N seconds means down). N can be configurable; default should align with the worker's `BEAT` logic (read the existing constant or environment variable during implementation).

### 4.4 `web`

| Item | Specification |
|---|---|
| Health | HTTP 2xx (suggested `GET http://web/` or a lightweight path); this cannot distinguish “nginx is healthy but static assets are outdated” |
| Reachability | Connection succeeds and the HTTP status is acceptable |
| Latency | TTFB / total duration in ms |
| Inactive | If the `web` service name cannot be resolved and it is explicitly not deployed, report `unknown` / `skipped` (an uncommon API-only, single-container deployment) |
| Configuration | `SYSTEM_SERVICES_WEB_URL`, default `http://web/`; timeout default 2s |
| Note | Do not probe the user's `API_BASE_URL` hostname; that is a browser-side path |

### 4.5 Overall timeout and isolation

- Each probe is independent. A single probe timeout (suggested 2s) must not block the entire page.
- Use `asyncio.gather` overall and `asyncio.wait_for` for each probe.
- A failure affects only its own row; other services must still be returned normally.

---

## 5. API design

### 5.1 Recommended approach

**Recommended: extend the existing `GET /api/v1/system` report with a `services` section.**

Reasons:

- The System page already retrieves the full report in one `load()`; switching tabs requires no second request.
- The database probe result can be shared with Overview, avoiding duplicate database queries.
- The Services dataset is small (approximately four rows).

Alternative: a separate `GET /api/v1/system/services` endpoint, only if `/system` must remain strictly unchanged; the frontend would then need parallel requests.

This document describes **embedding the data in the result of `collect_system_info`**.

### 5.2 Response shape (`services` section)

```json
{
  "schema": 2,
  "overview": { "...": "unchanged" },
  "developer": { "...": "optional" },
  "issues": [],
  "services": {
    "generated_at": "2026-10-18T12:00:00Z",
    "probe_from": "app",
    "items": [
      {
        "id": "app",
        "role": "api",
        "status": "ok",
        "health": "ok",
        "reachability": "not_applicable",
        "latency_ms": 1,
        "detail_code": null,
        "detail_params": {},
        "checked_at": "2026-10-18T12:00:00Z"
      },
      {
        "id": "db",
        "role": "database",
        "status": "ok",
        "health": "ok",
        "reachability": "reachable",
        "latency_ms": 3,
        "detail_code": "db_connected",
        "detail_params": {
          "mode": "container",
          "server_version": "16.x"
        },
        "checked_at": "2026-10-18T12:00:00Z"
      },
      {
        "id": "dm-worker",
        "role": "data_management_worker",
        "status": "down",
        "health": "down",
        "reachability": "unreachable",
        "latency_ms": null,
        "detail_code": "worker_heartbeat_stale",
        "detail_params": {
          "age_seconds": 120
        },
        "checked_at": "2026-10-18T12:00:00Z"
      },
      {
        "id": "web",
        "role": "web_ui",
        "status": "ok",
        "health": "ok",
        "reachability": "reachable",
        "latency_ms": 5,
        "detail_code": "http_ok",
        "detail_params": {
          "http_status": 200
        },
        "checked_at": "2026-10-18T12:00:00Z"
      }
    ]
  }
}
```

### 5.3 `detail_code` (machine-readable; translated by the UI)

Use the same philosophy as the existing `issues`: **the backend returns code + params; the frontend uses `t()` to produce the sentence**.

| detail_code | Suggested English source text (`N_()`) | params |
|---|---|---|
| `self_ok` | API process is running | — |
| `db_connected` | Database is connected | mode, server_version? |
| `db_disconnected` | Database is not reachable | error? (redacted) |
| `db_migration_pending` | Database schema is not at head | — |
| `worker_alive` | Data-management worker heartbeat is fresh | age_seconds? |
| `worker_heartbeat_stale` | Data-management worker heartbeat is stale | age_seconds |
| `worker_heartbeat_missing` | Data-management worker heartbeat not found | — |
| `http_ok` | HTTP probe succeeded | http_status |
| `http_bad_status` | HTTP probe returned {{status}} | status |
| `http_unreachable` | HTTP probe failed | — |
| `skipped_not_deployed` | Service is not part of this deployment | — |
| `probe_timeout` | Probe timed out | — |
| `probe_error` | Probe failed | — |

### 5.4 Integration with global `issues` (recommended)

After sampling, service issues may be appended to `issues`. Deduplicate them when needed to avoid repeating an issue already shown in Overview.

| Condition | level | Example code |
|---|---|---|
| db down | error | `service_db_down` |
| worker down | warning or error | `service_worker_down` |
| web unreachable | warning | `service_web_unreachable` |

If Overview already reports an equivalent database issue, merge them or keep only one code.

### 5.5 `SYSTEM_INFO_DETAIL=minimal`

- **Continue returning `services`**, containing only status enums and latency. Do **not** add any new host paths.
- Developer tab behavior remains unchanged.

---

## 6. Backend implementation design

### 6.1 Module responsibilities

| Module | Responsibility |
|---|---|
| `app/core/service_probes.py` (new) | Pure probe functions: `probe_app` / `probe_db` / `probe_worker` / `probe_web` |
| `app/core/system_info.py` | Gather probes at the end of `collect_system_info` and populate `services` |
| Reuse | Map the existing DB session probe result directly to avoid a second query |

### 6.2 Pseudocode flow

```text
async def collect_services(...):
    db_part = map_from_existing_db_probe(...)
    app_part = probe_app()
    worker_part = probe_worker(backup_dir)   # sync file IO → asyncio.to_thread
    web_part = await probe_web(url, timeout)

    items = order([app_part, dm-worker, web, db_part])
    return {
      "generated_at": iso_utc(now),
      "probe_from": "app",
      "items": items,
    }
```

### 6.3 Configuration (optional environment variables)

| Variable | Default | Description |
|---|---|---|
| `SYSTEM_SERVICES_WEB_URL` | `http://web/` | HTTP probe target for web |
| `SYSTEM_SERVICES_PROBE_TIMEOUT_SECONDS` | `2` | Per-probe timeout |
| `SYSTEM_SERVICES_ENABLED` | `true` | When disabled, return `services: null` or empty items |

### 6.4 Tests

Suggested file: `backend/tests/test_service_probes.py`

- worker: write fresh / stale / missing heartbeat files in a temporary directory
- web: `aiohttp` mocks for 200 / 500 / connection refused / timeout
- db: reuse the existing fake-session pattern
- `collect_system_info` integration: assert stable `services.items` length and id set

---

## 7. Frontend implementation design

### 7.1 Register the tab

In `model.js`:

```js
export const TABS = [
  { id: "overview", title: N_("Overview") },
  { id: "services", title: N_("Services") },
  { id: "developer", title: N_("Developer") },
];
```

Extend `buildView`:

```js
tabs: {
  overview: overviewCards(...),
  services: true,  // or buildServicesView(report)
  developer: report.developer ? developerCards(...) : null,
}
```

Hash routing: the existing `page.js` already supports `#overview` and similar hashes, so `#services` should work naturally.

### 7.2 Rendering strategy

**Do not** force Services into the `dl` list rendered by `renderCards`; its column structure is unsuitable.

In `page.js`:

```text
function render():
  if state.tab === "services":
    renderServicesPanel(view / report)
  else:
    renderCards(view)
```

Suggested new file: `web/src/js/system/services.js`

- `buildServicesRows(report)`: convert API items into view rows
- `renderServicesHtml(rows, t, locale)`: return an HTML string
- `describeServiceDetail(code, params, t)`: translate detail text

### 7.3 UI structure (aligned with existing styles)

Reuse the outer Overview card container:

```html
<section class="rounded-xl border border-base-content/10 bg-base-100/40 p-4">
  <h2 class="text-title font-semibold mb-2">...</h2>
  <!-- Optional description -->
  <p class="text-caption text-muted mb-3">...</p>
  <div class="overflow-x-auto">
    <table class="table table-sm w-full">
      <thead>...</thead>
      <tbody>...</tbody>
    </table>
  </div>
</section>
```

**Suggested columns:**

| Column | Content |
|---|---|
| Service | Translatable name + secondary monospace `id` |
| Status | Badge: `badge-success` / `badge-warning` / `badge-error` / `badge-ghost` |
| Health | Short text, or merge with Status (reduce the column count if merged) |
| Reachability | Icon or short text |
| Latency | `formatNumber` + `ms`, or `—` |
| Detail | `describeServiceDetail` |

**Badge mapping (DaisyUI, consistent with alert colors):**

| status | Suggested class |
|---|---|
| ok | `badge badge-success badge-soft` (use `badge-success` if the project version does not support soft badges) |
| degraded | `badge badge-warning` |
| down | `badge badge-error` |
| inactive | `badge badge-ghost` |
| unknown | `badge badge-ghost` |

Check which classes already exist in the current CSS / DaisyUI version. Prefer badge patterns already used in Admin/System; do not introduce a new color palette.

### 7.4 Empty states and fallback behavior

| Condition | UI |
|---|---|
| `report.services` is missing (older backend) | Show: Services data is not available on this API version. |
| Items are empty | Show: No services reported. |
| Some items are unknown | Display unknown in those rows; do not block the whole table |

### 7.5 Refresh

Reuse the page-header **Refresh** action: call `GET /api/v1/system` again so all tabs update together. No Services-specific polling is required (optional future enhancement: refresh every 30s while the tab is visible).

### 7.6 Copy diagnostics

Add a Services section to `toDiagnosticsMarkdown` so users can include it in support requests:

```markdown
## Services
- app: ok (1 ms)
- db: ok (3 ms) — container
- dm-worker: down — heartbeat stale (120s)
- web: ok (5 ms)
```

---

## 8. i18n

### 8.1 Principles

- Define all user-visible strings with `N_("...")` and translate at runtime with `t()`.
- **Do not hard-code Chinese in the frontend; do not return already-translated long sentences from the backend** (except for historical compatibility).
- Keep the three locale files synchronized: `web/src/locales/en.json`, `zh-CN.json`, and `zh-TW.json`.
- Run the existing i18n checks before committing: `npm run lint:i18n` / `check-i18n`.

### 8.2 Copy inventory (must be added to the locale files)

**Tab / headings**

| Source key |
|---|
| `Services` |
| `Service` |
| `Status` |
| `Health` |
| `Reachability` |
| `Latency` |
| `Detail` |
| `Service status` (optional section heading) |

**Status terms**

| Key |
|---|
| `OK` |
| `Degraded` |
| `Down` |
| `Inactive` |
| `Unknown` |
| `Reachable` |
| `Unreachable` |
| `Not applicable` |
| `Skipped` |

**Service display names**

| Key |
|---|
| `API` |
| `Database` |
| `Data-management worker` |
| `Web UI` |

**Footnote / empty states**

| Key |
|---|
| `Probes run from the API container on the Compose network. They do not prove browser reachability from your device.` |
| `Services data is not available on this API version.` |
| `No services reported.` |

**Complete `detail_code` sentences** (with `{{param}}` interpolation, following the same style as `describeIssue`): see the table in §5.3.

### 8.3 Translation reference

Implementation translations belong in `zh-CN` / `zh-TW`; this design document intentionally keeps the reference in English:

| English | Meaning |
|---|---|
| Services | Service components |
| Data-management worker | Worker for data-management tasks |
| Reachable | Can be reached |
| Unreachable | Cannot be reached |
| Not applicable | Does not apply |
| Degraded | Operating with reduced health |
| Down | Unavailable |
| Probes run from the API container... | Probes originate inside the API container on the Compose network; this does not guarantee that a browser on the user's device can connect. |

The `zh-TW` translations should follow the project's existing terminology.

---

## 9. Style and UX consistency checklist

- [ ] Tabs use the existing `tab` / `tab-active` / `tab-disabled` classes.
- [ ] Sections use `rounded-xl border border-base-content/10 bg-base-100/40 p-4`.
- [ ] Headings use `text-title font-semibold`; supporting text uses `text-caption text-muted`.
- [ ] Tables use DaisyUI `table table-sm`; small screens use `overflow-x-auto`.
- [ ] IDs and version-like values use `font-mono`.
- [ ] Status colors match the success / warning / error semantics used by banners.
- [ ] Accessibility: tables have `<th>`; badges do not rely on color alone (include text).
- [ ] Language switching calls only `render()`; do not retain stale translated DOM strings or other dirty state.

---

## 10. File change list

| Path | Change |
|---|---|
| `backend/app/core/service_probes.py` | **New:** probe implementation |
| `backend/app/core/system_info.py` | Assemble `services`; optionally append issues |
| `backend/tests/test_service_probes.py` | **New** |
| `backend/tests/test_system_info.py` | Assert that services are included |
| `web/src/js/system/model.js` | `TABS` + Markdown/services helpers |
| `web/src/js/system/page.js` | `renderServicesPanel` branch |
| `web/src/js/system/services.js` | **New:** view model and HTML |
| `web/src/locales/en.json` | New keys |
| `web/src/locales/zh-CN.json` | New keys |
| `web/src/locales/zh-TW.json` | New keys |
| `web/tests/system.page.test.mjs` | Extend tab tests if the file exists |
| `CHANGELOG.md` | Unreleased entry |

**Normally, no change to the** `system.html` **structure is needed** (the tabs/content containers are already sufficient).

---

## 11. Implementation phases

### Phase A — Backend (1–1.5 days)

1. Implement `service_probes.py`: map app / worker / web / db.
2. Integrate it into `collect_system_info`.
3. Add unit tests and manually inspect `services` by curling `/api/v1/system` under local Compose.

**Acceptance:** JSON is stable; stopping web makes its row down/unreachable; missing worker heartbeat reports down.

### Phase B — Frontend tab (1–1.5 days)

1. Add TABS + `services.js` + the `page.js` branch.
2. Add the table, badges, and footnote.
3. Add all three locale translations.
4. Include Services in copied Markdown.

**Acceptance:** switching between Services and Overview works; Refresh updates the status; switching between Chinese and English leaves no hard-coded English text (except monospace IDs).

### Phase C — Polish (0.5 day)

1. Deduplicate integration with issues.
2. Regression-test minimal mode.
3. Update CHANGELOG.

---

## 12. Definition of Done

1. System Information contains a **Services** tab in this order: Overview → **Services** → Developer.
2. The default deployment shows four rows: **app, db, dm-worker, web** (or provides a reasonable explanation for inactive/unknown).
3. After stopping `dm-worker` and refreshing, its row reports down / heartbeat failure (a delay of up to one sampling interval is acceptable).
4. It works without modifying Compose (**no socket**).
5. The `en` / `zh-CN` / `zh-TW` keys are complete and the i18n check passes.
6. Visual styling is consistent with Overview cards, tabs, and alert colors.
7. The frontend does not render a blank page when an older API does not return `services`.

---

## 13. Risks and mitigations

| Risk | Mitigation |
|---|---|
| The web service name is not `web` | Use `SYSTEM_SERVICES_WEB_URL` |
| Users assume this means “my computer can open it” | Always show the fixed footnote explaining the probe perspective |
| Worker heartbeat differs from Docker health | Use only the term heartbeat; do not mention Docker |
| Probes slow down `/system` | Strict per-probe timeouts + parallel execution |
| Duplicate information with the data-management overview | Services shows only a one-line summary; details remain in Data Management |

---

## 14. Optional future work (not required by this design)

- Automatically refresh every 30s while the Services tab is visible.
- Add a second probe for host-published ports (requires care and involves `DB_BIND_ADDRESS`, etc.).
- Summarize “N services down” in the Overview banner.
- Revisit navigation if a resource-metrics tab is added.

---

## 15. Summary

| Question | Conclusion |
|---|---|
| Can this be a separate Services tab? | **Yes** |
| Is `docker.sock` required? | **No** |
| Core approach | App self-check + reuse DB probe + worker heartbeat file + internal web HTTP probe |
| UI | New tab + DaisyUI table + same outer container as existing System cards |
| i18n | Codes/params + three locale files + existing validation pipeline |

Implement in the order **Phase A → B → C**.
