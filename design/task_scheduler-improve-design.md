# Uptime Guard: Add Cron Scheduling Support to ScheduleEditor
## v3 — Single Store + Unified Scheduling with data_mgmt

- **Status:** v3.1, **implemented as described here** (incremental changes on top of branch `dev-cron`; implementation differences are listed in §17). All v1, v2, and v3 decisions have been confirmed, including N4 support for `L` / `#` and N11 renaming and Cron Trigger terminology. This is still in development; no complex compatibility layer is required for existing development data. The focus is smooth Alembic upgrades/downgrades after release and a single, consistent source of data.
- **Scope:** ScheduleEditor, Maintenance/DND scheduling, backend scheduling engine, configuration persistence, Seed Data, Admin overview, dashboard display, localization, and themes.
- **Principles:** Preserve existing behavior and reuse the current architecture; implement only after design approval; work in phases with minimal diffs.
- **Changes in v2 compared with v1:** All v1 goals and constraints remain. Based on a file-by-file audit of the current code, v2 (1) corrected assumptions that did not match the code, (2) resolved the v1 eight “decisions to confirm” wherever code and experiments provided an answer, (3) covered read/write paths omitted from v1 (dashboard, `/time-windows` API, Seed merge semantics, `current_period`, etc.), (4) provided directly implementable data structures, algorithms, APIs, and a file-level change list, and (5) incorporated decisions confirmed on 2026-10-24: Tags display Cron rules; rules may be empty (frontend validation applies when enabled); the minimum trigger interval is configured through an environment variable (default 1 minute); dashboard tooltips show complete rules and support multiple lines and styling. See Appendix A for experimental data and Appendix B for code references.

## 0. Audit conclusions (read this section first)

**Two new conclusions in v3 (based on an audit of the `dev-cron` implementation):**

- **The `time_windows` table has no irreplaceable role in the settings path:** the runtime engine never reads it. It is only written as a mirror; reads are used solely to overwrite the JSON in `system_settings`, and the table cannot represent Cron. `system_settings` has always been the actual source of truth. The v2 design wrote the same data to three places (`rules`, `schedules`, and table rows), violating the single-source requirement. v3 stores **only `rules` in `system_settings`** and uses **one** Alembic migration to convert the data, remove the old duplicate, and drop the `time_windows` table in the same revision. The migration has a complete `downgrade()` (§3.4, §5.3).
- **Cron is fundamentally a “trigger point”:** the same expression means “trigger = open a window lasting N minutes” in Maintenance / DND, but “trigger = execute one backup or cleanup operation” in data_mgmt. Therefore, all three can share rule validation, preview, and evaluation modules; only the interpretation of a trigger differs (§16).

**Existing v2 conclusions:**

The current code makes Cron **easier to integrate than v1 expected, but also easier to get wrong**:

1. **The scheduling API is already centralized.** All callers (watcher, notification gate, status endpoints, health checks) obtain values through a set of functions in `app/core/scheduler.py`, and configuration has one read entry point, `_schedule_config()`. The engine can therefore be replaced as a unit without requiring callers to distinguish rule types.
2. **The storage layer is the real risk in this design.** The same Time Window data currently has three read/write paths: `time_windows.<kind>.schedules` (a JSON list) in `system_settings`, the `time_windows` relational table, and the `/time-windows` REST API, which is not used by the frontend. During loading, the relational table **overwrites** the JSON `schedules` (`SettingsProvider._load_time_windows`). The v1 “source of truth” decision (Decision 5) must be settled first; otherwise Cron data may be overwritten or discarded by the old path.
3. **The existing engine has three defects that Cron will amplify** (all reproduced; see §3.3): intervals are generated only from one day before to eight days after the anchor date, so `transitions_between` silently misses transitions when the range exceeds about two days; `current_period` returns a start time for overlapping intervals that differs from `previous_transition`; and every query reparses the entire configuration, with transition detection parsing it twice more for each candidate point.
4. **A v1 UI requirement conflicts with the current implementation.** v1 required “leave Tags completely unchanged and add only one summary line below,” but Tags are currently generated from the old `schedules` text. With Cron-only configuration, Tags would show “No schedules” while the summary shows “2 schedules · 2 Cron.” **Confirmed: Tags will display Cron rules as well**, without changing layout or styling (§9.3).
5. **The dashboard home page also displays `schedules`** (through `maintenanceSchedulesText` in `dashboardStats.js`), which v1 did not cover. **Confirmed: the home page will display all rules in full.** The existing tooltip also does not support line breaks or styling; see §9.5 for the cause and fix.
6. **The library choice is settled:** `cronsim` (pure Python, zero dependencies, strict validation, clearly defined DST behavior) is preferable to `croniter` (`croniter` triggers twice for a “fixed time every day” during the autumn clock rollback, requires `python-dateutil`, and reports impossible dates only when iterating). See Appendix A for experiments.

## 1. Background and goals

Schedules currently use Time Window strings such as `09:00-17:00 MON, TUE`. Add Cron rules: **each time a Cron expression fires, start an active window with a specified duration**.

Goals:

1. Time Windows and Cron rules can coexist in the same Maintenance configuration or the same DND configuration.
2. Maintenance and DND remain separate configurations; their rules are not copied between them.
3. If any rule in a configuration is active, the configuration is active (OR); the backend merges overlapping or adjacent intervals.
4. Preserve existing Time Window weekday selection, start/end times, overnight semantics, and string format.
5. Keep the existing Admin overview layout and add only one summary line (see §9.3 for how Tags are handled).
6. Reuse the existing UI framework, i18next locale resources, theme management, and semantic colors.
7. Cron must survive configuration APIs, runtime settings, historical status calculations, and Seed Data import/export.

## 2. Scope constraints

- Keep the existing Admin overview layout (Tags container on the left, Edit icon on the right), styling, order, truncation/wrapping, and interactions unchanged.
- The Edit icon continues to open ScheduleEditor.
- Do not change existing Time Window semantics or disguise Cron as an old Time Window string.
- Do not change the existing status priority: `CHANGE_DETECTED > ABNORMAL > MAINTENANCE > PAUSED > MUTED > DND`.
- Preserve the semantics already implemented in `design/scheduler-maintenance-dnd-review.md`: half-open intervals `[start, end)`; exact-boundary checks (a check at START belongs to the pre-transition state, while a check at END belongs to the post-transition state); and event ordering for Maintenance status segments.
- Do not modify code or the database during the design phase.

**Out of scope for this release** (to prevent scope creep): per-target / per-group schedules, second-level Cron, extended syntax such as `L` / `W` / `#` / `?` and `@daily`, a visual Cron wizard, per-rule time zones, and holiday calendars.

## 3. Audit of the current implementation

### 3.1 Data flow

```
Frontend form (settingsApp)                   Backend
textarea[name=time_windows.maintenance.schedules]  PATCH /api/v1/config/settings/time_windows
  (data-value-type="lines", read-only value holder) ───► settings_admin.patch_settings_namespace
ScheduleEditor renders Tags + Edit icon beside it      ├─ deep_merge(current, data)       (lists replaced as a whole)
                                                       ├─ flatten → system_settings row  (list is a JSONB leaf)
                                                       ├─ sync_time_window_rows() → time_windows table (row-by-row mirror)
                                                       └─ bump_generation + reload_from_db
Read: SettingsProvider.reload_from_db
  ├─ system_settings → settings tree                  (including time_windows.*.schedules)
  └─ _load_time_windows: enabled table rows overwrite schedules  ← relational table wins here
Runtime: RuntimeSettings.get_maintenance() → {enabled, schedules}  ← exposes only these two fields
Engine: scheduler._parse_periods(config, anchor) → intervals → is_in_period_at / next_transition / ...
```

### 3.2 Differences from the v1 assumptions

| v1 statement | What the current code actually does | Impact |
|---|---|---|
| "`TimeWindow` relational table cannot represent Cron" | Correct; however, the table also **overwrites** JSON `schedules` (but only when enabled rows exist) | Specify that relational-table overrides are ignored whenever `rules` exists |
| "`runtime_settings.py` returns only `enabled` and `schedules`" | Correct; when the DB is not ready or both keys are absent, the function **implicitly returns `None`** (the caller in `scheduler` masks this with `or {}`) | The new facade must always return a complete structure |
| "Seed Snapshot contains both the settings tree and legacy `time_windows` rows" | Correct. The exported settings tree is a **post-override** snapshot; during import, replace/empty rebuilds the table from the snapshot's `time_windows` rows | The table and JSON may contradict each other after import; see §8.4 |
| "Merge conflicts should be resolved using stable IDs" | Current merge semantics are **key-level “fill missing only”** (`_merge_missing`). Lists are leaves and cannot be merged by ID. The Seed UI help text says the same (“merge = only missing keys”) | Do not add ID-based merging; instead, import or skip an entire kind as one unit; see §8.4 |
| "Deleting the final rule does not automatically disable the configuration" | `ScheduleEditor` currently **does not allow an empty list** (the final row's delete button is disabled); a comment claims “the backend falls back to the default window” | **Confirmed: rules may be empty.** If enabled with no rules, frontend validation displays a warning (§9.1). No such backend fallback was found, so tests must prove that an empty list can be persisted and is not replaced by defaults (§5.2 item 2, §11) |
| "Keep existing schedules in Tags and add only a summary line" | Tags are generated from the old `schedules` text; Cron-only configuration appears empty | Conflicts with the summary; see §9.3 |
| "Add only one summary line to the Admin page" | The HTML **already contains** empty placeholders `<div id="tw-maint-list">` / `<div id="tw-dnd-list">` (`text-caption text-muted`, below the edit fields); no JS currently populates them | Put the summary directly in these existing containers; no new layout elements are needed |
| (Not covered by v1) | Client functions for `/api/v1/config/time-windows` (GET/POST/DELETE) exist in `endpoints.js`, but the Settings page does not use them | This is a third write path; reject writes through it whenever `rules` exists; see §8.3 |
| (Not covered by v1) | The dashboard home page uses `maintenance_details.schedules` to display the “current Maintenance/DND schedule” text | Include it in scope; see §9.5 |
| (Not covered by v1) | `scheduler._RANGE_RE` supports **multiple time ranges in one string**, while `settings_admin._parse_schedule_line` parses only the **first range** | See defect D3 |

### 3.3 Confirmed existing defects

All items below were reproduced against the current code or confirmed by direct inspection. Except for D8, each will become more serious after Cron is introduced, so they are included in this proposal for correction. Fix locations are listed in §7 / §8.

| ID | Defect | Evidence | Severity |
|---|---|---|---|
| D1 | `transitions_between(start, end)` generates intervals only from day -1 through day +8 relative to the date containing `end`; when the range exceeds about two days, transitions are silently missed | For a `10:00-11:00` window with fixed `end` and ranges of 1/2/3/10 days, expected transitions are 2/4/6/20; actual results are 2/4/**4/4** | Medium (normal watcher ticks are about 30 seconds; long write-lock pauses or a suspended process can trigger it) |
| D2 | `current_period` selects the original interval with the latest start, which differs from the true start of the continuous active period; `reconcile_maintenance_segments` uses it as the start of a new status segment | Overlapping windows `22:00-02:00` and `01:00-05:00`: at 03:00, `current_period.start` = 01:00, while `previous_transition` = 22:00 on the previous day | Medium (if a restart occurs during the overlap, the Maintenance segment in history is short by 3 hours; Cron/window overlaps will make this more common) |
| D3 | `_parse_schedule_line` takes only the first time range on a line and merges subsequent weekdays into it; the generated `time_windows` rows then **overwrite** JSON `schedules` during loading | `_parse_schedule_line("09:00-12:00 MON 13:00-17:00 TUE")` returns `(09:00, 12:00, [MON, TUE])`; the second range is lost | Low (the frontend currently generates one range per line; affects manually edited/imported data) |
| D4 | The runtime facade applies `bool(...)` to `enabled`; the string `"false"` therefore becomes `True` (the default settings currently store `enabled` as the string `"true"`) | Code inspection | Low (the UI saves a JSON boolean) |
| D5 | The relational table overwrites JSON; the `/time-windows` API writes only to the table | Code inspection | Medium |
| D6 | The engine compares/adds aware datetimes using the same `ZoneInfo`. In this case Python uses **wall-clock time** and ignores `fold` / offset, causing incorrect behavior during the DST rollback hour | Python datetime semantics; default `TZ=Asia/Shanghai` has no DST, so this appears only when a DST-observing `TZ` is configured | Potential |
| D7 | `_intervals_at` reparses the entire configuration on every call; `next_transition` / `previous_transition` / `transitions_between` each call `is_in_period_at` twice per candidate point (and each call reparses again) | Code inspection; watcher performs about 6–10 evaluations per tick, and API requests also repeatedly call `is_in_period` | Low at current scale, but slower with Cron |
| D8 | A `ScheduleEditor` comment claims “an empty list is not saved; the backend falls back to the default window” | No such fallback found in the code | To be confirmed; rules now allow empty lists, so **tests must prove** an empty list remains empty after persistence and reload (§11) |

### 3.4 Storage audit: is the `time_windows` table used appropriately? (based on `dev-cron`)

Conclusion first: **your assessment is correct**. The actual store in the settings path has always been `system_settings`; the `time_windows` table is a legacy mirror and is not being used appropriately. Evidence:

| # | Fact | Location |
|---|---|---|
| E1 | **There are four writers:** (1) `sync_time_window_rows` (deletes all rows for a kind on every save, then recreates them from schedules); (2) POST/PATCH/DELETE on `/time-windows`; (3) Seed import (rebuilds the table for replace/empty); (4) the baseline migration inserts default rows directly | `settings_admin.py`, `api/v1/config.py`, `seed_snapshot.py`, `36ffff93fbdd_baseline.py:514` |
| E2 | **There are only three readers, none of which is the scheduling engine:** (1) `SettingsProvider._load_time_windows` (uses table rows to overwrite JSON); (2) `GET /time-windows`; (3) Seed export. The engine reads only the settings tree | `settings_provider.py`, `config.py`, `seed_snapshot.py` |
| E3 | **The mirror is lossy and redundant:** `label` is always NULL; each row's `enabled` merely copies the owning kind's switch; `kind` spelling is inconsistent (baseline inserts `dnd`, synchronization writes `do_not_disturb`, and the loader must accept five spellings); the `days_of_week` comment says “0=Mon..6=Sun or 1-7,” leaving the encoding ambiguous | `models/settings.py`, `settings_admin.py`, `settings_provider.py` |
| E4 | **There have been two copies of the defaults since day one:** the baseline migration writes default `schedules` to `system_settings` and also inserts default rows into `time_windows` | Baseline migration lines 100–103 and line 514 |
| E5 | **The data source changes depending on the enable switch:** loading selects only rows with `enabled=true`; when a kind is disabled, all table rows are skipped and JSON is used instead. The same configuration is read from different sources depending on whether it is enabled | `_load_time_windows` |
| E6 | **Override failures are swallowed:** a load exception produces only a `time_windows load skipped` log entry; settings still load, potentially leaving the application silently using stale values | `settings_provider.py:84-104` |
| E7 | **Dead code:** `patch_settings_namespace_old` (about 60 lines) has no callers and bypasses rule validation while writing directly to the mirror table | `settings_admin.py:348` |
| E8 | **data_mgmt has a separate scheduling configuration:** `interval_hours`, `timezone` (default `"UTC"`), and `window` (“optional time-window string”) in `policy.json`. Neither `window` nor `timezone` is ever read | `data_mgmt/policy.py` |

This means that reading the table never provides information absent from the settings tree; it can only introduce errors when it disagrees with JSON. It also cannot store Cron (it has only `start_time` / `end_time` / `days_of_week`).

## 4. Scheduling semantics

### 4.1 Cron active intervals

If an expression fires at time `T` and has duration `D`, its active interval is `[T, T + D)`. The start is inclusive and the end is exclusive. `D` is a positive integer number of minutes; the backend converts it to seconds.

**All intervals are represented internally as UTC instants.** Cron fire times are evaluated in the application time zone (`TZ`, default `Asia/Shanghai`) and then converted to UTC. `T + D` is calculated using **elapsed real time**, not wall-clock time. Thus, a “30-minute duration” is always 30 real minutes, including on DST transition days. Time Windows retain their wall-clock semantics (`09:00-17:00` means local time from 9 AM to 5 PM), but are also converted to UTC instants before comparison, fixing defect D6.

### 4.2 Merging rules

`config_active(t) = enabled AND ANY(rule_active(t))`

Convert all rules to normalized intervals, sort them by start time, and merge **overlapping or adjacent** intervals (`a.end >= b.start`). All subsequent public APIs calculate results from the **merged intervals**; do not infer state changes by probing one microsecond before and after candidate points. A Cron duration may cross midnight or overlap the next trigger; the intervals merge naturally without generating extra state transitions.

### 4.3 Existing behavior to preserve

- Time Windows continue to use the existing weekday, start/end, and overnight parsing rules. The weekday belongs to the start day; a window with `start == end` remains zero-length and is inactive.
- DND continues to run checks and record results, suppressing notifications only. Maintenance continues to follow the existing rules for skipping checks/writes and maintaining status segments.
- After restart, state is recalculated from configuration and the current time; no in-process trigger history is required.
- Exact-boundary semantics remain unchanged: `is_in_period_for_check_at(t)` is true if and only if an active interval contains `t` and its start is **strictly earlier** than `t`. With merged intervals, the existing test result that “an adjacent window does not suppress a check at the shared boundary” remains valid (the merged interval starts earlier, so the boundary check is considered inside the active period).

### 4.4 Correcting `current_period` (defect D2)

Change `current_period(status, at)` to return the **merged interval containing `at`**, with `start` equal to the true start of that continuous active period, consistent with `previous_transition`. This is an intentional behavior correction. It affects the start time of a new status segment created by `reconcile_maintenance_segments` when a restart occurs in the middle of overlapping intervals, and requires a dedicated test (§11).

### 4.5 Three scheduling semantics (v3.1; adopted and refined from your classification)

Rules are distinguished along **two axes**: how the time is specified (a weekly time range or a Cron fire time), and what happens after the trigger (a continuously active window or a one-time task). “Weekly time range + execute once” is not meaningful, so there are exactly three valid combinations:

| Semantics | Time specification | Behavior after trigger | Used by | Example |
|---|---|---|---|---|
| **Time Window** | Weekday + start/end time | Remains active throughout the time range | Maintenance, DND | Monday–Friday, 09:00–17:00 |
| **Cron Window** | Cron expression | Remains active for a specified duration | Maintenance, DND | Start Maintenance every Tuesday at 23:00 for 60 minutes |
| **Cron Trigger** (your term: Cron Task) | Cron expression | Execute a task once at the trigger time | data_mgmt backup, cleanup | Run a database backup every Tuesday at 23:00 |

I agree with your classification and add four points:

1. **Naming:** use these three terms consistently in the UI, documentation, and code. Change stored `type` values now to `time_window` and `cron_window` (the old `window` and `cron` become ambiguous once Cron Trigger exists; `dev-cron` has not been released, so this is an almost-free opportunity to rename). Continue accepting old values as read aliases; an Alembic migration will rewrite development data to the new values. I recommend **Cron Trigger** rather than Cron Task for the third type: in data_mgmt, “task” already means a unit in the worker queue (`TYPE_BACKUP`, etc.), so “Cron triggers enqueue a task” remains unambiguous. This is a naming preference; Cron Task would not change the design.
2. **Windows are stateless; triggers are stateful.** This is the actual reason to separate them. Time Window and Cron Window are pure functions of “configuration + current time” and can be recalculated after a process restart, so `scheduler.py` can remain a pure-function engine with caching. Cron Trigger must remember “the last trigger point processed” (`last_trigger_at`) and handle idempotency, catch-up after downtime (misfires), and failure pauses. It is a scheduler, not an evaluation function. Therefore, **do not put Cron Trigger into the window engine in `scheduler.py`**. Share only `schedule_rules` (syntax allowlist, validation, error codes, trigger-time enumeration, and preview).
3. **Cron Trigger is not “one rule in a rule list”; it is an attribute of a task.** Backup and cleanup each have exactly one `cron` expression (one expression can express “02:00 and 14:00 every day”: `0 2,14 * * *`). There is no type dropdown, ID, or ordering. Do not create a generic `rules` list for it. The `type` discriminator belongs only to Maintenance / DND rules and uses `time_window` or `cron_window`.
4. **Each semantic type has its own guardrails**, which makes behavior easier to explain and troubleshoot:

| Semantics | Guardrails |
|---|---|
| Time Window | No additional restrictions (retain existing parsing) |
| Cron Window | `SCHEDULE_CRON_MIN_INTERVAL_MINUTES` (default 1), duration ≤ 10080, `always_active` warning |
| Cron Trigger | `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES` (default 60), misfire window, `max_failures`, overload logs and alerts (§16.7) |

## 5. Configuration schema and compatibility

### 5.1 Rule structure (`rules` is authoritative)

Add `rules` under `time_windows.maintenance` and `time_windows.dnd`:

```json
{
  "enabled": true,
  "rules": [
    { "id": "w-3f2a91c4", "type": "time_window", "schedule": "09:00-17:00 MON, TUE" },
    { "id": "c-8d41b7e0", "type": "cron_window", "expression": "0 2 * * *", "duration_minutes": 30 }
  ]
}
```

- `rules` is the **only storage location**; the database contains **one copy only** (v3 replaces the v2 approach of storing authoritative `rules` alongside derived `schedules`). The `schedules` string list is **no longer stored**. It is derived from `rules` containing window rules at runtime only (for `maintenance_details` and legacy API responses).
- `id`: `^[A-Za-z0-9_-]{1,32}$`, unique within a kind. The client may provide it; if missing, the server generates one (`uuid4().hex[:8]`, with `w-` prefix for windows and `c-` for Cron).
- `type` allows only `time_window` / `cron_window` (§4.5). A `time_window` rule contains **exactly one time range** (`HH:MM-HH:MM[ weekday list]`); a `cron_window` rule must contain `expression` and `duration_minutes`. Reject all other fields rather than silently ignoring them. On read, accept the legacy aliases `window` / `cron`; on write, always use the new names.
- Description text is not stored; the frontend generates it dynamically in the current language (§9.2).
- Maximum 50 rules per kind (to prevent accidental excessive JSONB payloads).
- **`rules` may be empty.** Zero rules with `enabled=false` is normal. With `enabled=true` and zero rules, runtime behavior is simply “never active” (no error), but **saving is rejected** (frontend validation and backend validation in §5.4).

### 5.2 Read normalization (no write-back)

Add the pure-function module `app/core/schedule_rules.py`, providing `normalize_schedule_block(block, *, strict=False)`. The engine, runtime facade, write validation, Seed import, and preview endpoint must **share this implementation**, preventing syntax differences between frontend/backend and read/write paths:

1. `enabled`: parse booleans strictly (`true/false/1/0` and their string forms); unrecognized values become `False` and generate a warning (fix D4).
2. If the `rules` key **exists and is a list (including an empty list)**, use it. Test for key presence, not truthiness; otherwise an empty list would fall back to legacy `schedules` or default windows, defeating the “may be empty” rule.
3. Otherwise (only for pre-migration data, old Seed snapshots, or PATCH requests from old clients), use the legacy format: for every non-empty item in `schedules` (string or list of strings), split it using the existing `_RANGE_RE` into multiple `time_window` rules (**one rule per time range**, with weekdays assigned to each range according to existing rules; fixes D3). Derive IDs from a content hash (`w-` + `sha1(normalized_string)[:8]`; add a sequence number for duplicate content), so the same legacy configuration produces the same IDs on every read.
4. During reads (`strict=False`), skip unparseable rules, log a warning, and include them in the returned `warnings`; do **not** raise an exception (one bad record must not stop the watcher). During writes (`strict=True`), reject the entire submission if any rule is invalid.
5. **Runtime reads do not write back.** Existing data is converted once by the Alembic data migration to `rules` (§5.3). After migration, the database no longer contains a `schedules` key. The legacy fallback exists only for importing old snapshots and supporting old clients.

### 5.3 Single storage (v3.1: completed in one revision)

**Requirement:** Maintenance and DND rules have one copy in the database, with no mirror or derived-and-persisted duplicate. User upgrades and downgrades after release must be smooth, and data must remain consistent.

**Candidate comparison:**

| Option | Approach | Atomicity | Fit with current implementation | Assessment |
|---|---|---|---|---|
| **A (selected)** | Store only `system_settings.time_windows.<kind>.rules` (JSONB leaf); remove `schedules` and the `time_windows` table | **One UPSERT per row**; the entire rule list takes effect or none of it does | Excellent: settings tree, PATCH flow, generation-based reload, Seed, and backups already cover `system_settings`; `flatten_settings` already stores lists as leaves | Smallest change and highest reliability |
| B | Create a normalized `schedule_rules` table | Transaction required for “delete old + insert new” | Poor: adds a table, migration, CRUD, Seed and generation integration, and breaks the principle that settings live in `system_settings` | Not worthwhile for at most 50 rules |
| C | Use the `time_windows` table as the only store | Multi-row transaction | Poor: cannot represent Cron; requires new columns and cleanup of inconsistent kind names | Not recommended |

**Specific rules:**

1. **Storage:** `time_windows.maintenance.enabled`, `.rules`, and the corresponding two DND keys — four keys total, all in `system_settings`. One PATCH writes them and calls `bump_generation` in **one transaction**.
2. **Remove all legacy storage in the same revision** (development phase; no transition period):
   - Stop writing the `schedules` key; `prepare_time_windows_patch` no longer derives and writes it back.
   - Delete `sync_time_window_rows`, `_parse_schedule_line`, `patch_settings_namespace_old` (dead code), `SettingsProvider._load_time_windows`, and `_apply_time_window_schedules`.
   - **Delete the entire `/time-windows` API** (GET/POST/PATCH/DELETE, backend routes and frontend client functions in `endpoints.js`), and **drop the `time_windows` table and `TimeWindow` ORM model**.
   - Seed export contains no `time_windows` rows. Import normalizes the legacy format into `rules` and never writes `schedules` or table rows (§8.4).
   - `default_settings()` and `materialize_defaults_if_empty` provide `rules` (represent `23:50-05:20` and `23:00-06:00` as `time_window` rules), not `schedules`.
   - `runtime_settings` and legacy response fields such as `maintenance_details.schedules` derive `schedules` dynamically from `time_window` rules; they are not stored.
3. **One Alembic migration:** `<new revision>_schedule_rules_single_store`, `down_revision = a1c7f4e9b3d2` (current head). Self-contained, imports no application code, and runs PostgreSQL DDL/DML in one transaction; any failure rolls back the whole migration:
   - `upgrade()`: for each kind, (a) if `rules` already exists (development data), rewrite old type names `window` / `cron` to `time_window` / `cron_window`; (b) otherwise try the `schedules` key, then enabled table rows, and if neither exists, write nothing (defaults supply the value); (c) verify that the converted rule count equals the number of time-window segments and raise an error to roll back if not; (d) delete the `schedules` key; (e) `DROP TABLE time_windows`.
   - `downgrade()`: recreate `time_windows` using the baseline definition; regenerate the `schedules` key and table rows from `time_window` rules; delete the `rules` key. The old version cannot represent `cron_window`; **list every discarded rule in the migration log**.
   - The migration includes a minimal parser for legacy window strings, with tests proving equivalence to `schedule_rules` normalization (§11).
4. **User upgrade/downgrade procedure** (document in README upgrade notes and CHANGELOG):
   - **Upgrade:** pull the new image and start it. The container entrypoint `docker-entrypoint.sh` first runs `python -m app.db.migrate` (`alembic upgrade head`). The migration runs in one transaction; if it fails, the transaction rolls back and the container refuses to start, leaving the database unchanged. **Back up before upgrading** (Data page or `./dbctl.sh backup`).
   - **Downgrade:** use the **new image** to run `docker compose run --rm app alembic downgrade -1`, then change the Compose image tag back to the old version and start it. Window rules are restored; Cron rules are removed and listed in the log.
   - **Switching to an old image without running downgrade:** the old image's entrypoint attempts `alembic upgrade head` against a database whose `alembic_version` points to a revision unknown to that old image. Alembic reports `Can't locate revision` and exits non-zero; `set -e` prevents the container from starting. This is an **explicit fast failure**, not a silent fallback to default windows. (This is inferred from code and Alembic behavior; it has not been executed in this environment and is listed for validation in §13 S4.)
   - **Restoring an old backup:** when a pre-migration backup is restored into the new version, the existing restore flow requests an application restart; the entrypoint runs `alembic upgrade head` again and converts `schedules` and table rows into `rules`, preserving consistency. Conversely, restoring a backup from a newer version into an older application is rejected by the existing `backup_newer_than_app` preflight check.
5. **Reliability properties:** with one database copy, there is no override ordering, mirror drift, or partial write. Save atomicity is guaranteed by one write to one key. Backups need only cover `system_settings`, which is already included in both Schema backups and Seed. Every migration has a reversible `downgrade()`.
6. **Concurrent updates (N7, confirmed):** the rule list is replaced as a whole. PATCH accepts an optional `expected_generation` query parameter (`PATCH /api/v1/config/settings/<namespace>?expected_generation=N`). If it does not match, return `409 stale_generation` and leave the database unchanged. The frontend sends the `generation` received when loading. To eliminate races, also fix a current weakness: `bump_generation` currently reads the value and then adds one without a row lock, so two concurrent PATCH requests may read the same value. At the start of the transaction, lock the `config_meta` row with `SELECT … FOR UPDATE`; while holding the lock, compare `expected_generation`, read the current settings tree, write changes, then run `UPDATE … SET generation = generation + 1`. `generation` is global, so changes to other namespaces can also advance it and occasionally cause a conservative false conflict (prompting a reload). This is preferable to silently losing edits; the frontend should preserve the draft and offer “Reload.” Apply the check only when PATCH touches `time_windows.*.rules`.
7. **Read-path self-check:** after each settings load, normalize stored rules with `strict=False`. Invalid rules generate warnings containing the kind and rule ID; they do not raise exceptions, preserving the requirement that reads must not stop the watcher.

### 5.4 PATCH semantics

| Request | Handling |
|---|---|
| Contains `rules` | Validate the complete list and replace it as a whole; write only `rules`. If `expected_generation` is provided, compare it first (§5.3). |
| Contains only `schedules` (legacy page / cached JavaScript) | Normalize the legacy format into window rules; set `rules = new window rules + existing Cron rules` (old clients **must not** delete Cron rules they cannot see); write an info log; **write only `rules`, never `schedules`**. |
| Contains both `rules` and `schedules` | Use `rules`; discard `schedules` and log a warning. |
| Contains only `enabled` | Do not touch rules. |
| After writing, the kind would have `enabled=true` and empty `rules` (check only if this PATCH touches that kind's `enabled` or `rules`) | Reject with `400 rules_required_when_enabled` (backend validation as well; confirmed in §14.3 N1). Existing database records that are already “enabled with no rules” remain readable without error and do not block saves to other kinds or fields. |
| Validation fails | Roll back the entire submission; database remains unchanged (the existing `patch_settings_namespace` validates before writing and can be retained). |

This also answers v1 Decision 7: old clients can continue editing Time Windows without losing Cron. They cannot see Cron rules, but the server protects them.

## 6. Cron 语法、校验、库与时区

### 6.1 语法（决策 1、2）

标准五字段：`minute hour day-of-month month day-of-week`。

-   支持：`*`、`a`、`a-b`、`a,b,c`、`*/n`、`a-b/n`；月份 `JAN-DEC`、星期 `SUN-SAT` 英文缩写（不区分大小写）；星期数字 `0-7`（0 与 7 都是周日）。
-   **不支持**：6 字段（秒）、`@daily` 等宏、`L` / `W` / `#` / `?`。
-   day-of-month 与 day-of-week **同时受限**时按标准 cron 取 **OR**（如 `0 0 13 * 5` = 每月 13 日 或 每个周五）。实验已确认两个库一致（附录 A）。
-   表达式保存前做空白规范化（多空格折叠为一个），不改写语义。

**不能依赖库来限制语法**：`cronsim` 会接受 6 字段（按带秒处理）和 `L`。因此在调用库之前，用我们自己的 5 字段白名单正则做第一道校验，库只负责第二道（取值范围、不可达日期）。

### 6.2 校验（后端为权威）

校验顺序和错误码（错误码是稳定的机器可读标识，前端据此取本地化文案，不直接显示后端英文）：

| 错误码 | 条件 |
|---|---|
| `cron_syntax_invalid`（附 `part`: 字段序号） | 不是 5 字段、含未允许的字符/扩展 |
| `cron_value_invalid` | 数值越界（如分钟 61），由库报告 |
| `cron_never_fires` | 表达式永远不会触发（如 `0 0 31 2 *`；`cronsim` 在解析阶段就报错） |
| `cron_too_frequent`（附 `min_interval_minutes`） | 连续两次触发的最小间隔小于环境变量 `SCHEDULE_CRON_MIN_INTERVAL_MINUTES`（默认 1，见 §6.5） |
| `duration_invalid` / `duration_too_long` | 不是正整数 / 超过 10080 |
| `window_schedule_invalid` | window 规则无法解析或不止一段 |
| `rule_type_invalid` / `rule_field_unknown` | `type` 不合法 / 出现未知字段 |
| `rule_id_invalid` / `rule_id_duplicate` | id 格式错误 / 同 kind 内重复 |
| `rules_too_many` | 超过 50 条 |
| `rules_required_when_enabled` | 启用但没有任何规则（保存时检查） |

-   `duration_minutes`：**1–10080**（7 天）。上限的依据是查询需要回看一个持续时长（§7.2），7 天对"周末冻结窗口""月末多日维护"足够，同时让回看成本可控。
-   **最小触发间隔由环境变量配置，默认 1 分钟**（五字段 Cron 的最小粒度本来就是 1 分钟，所以默认不限制任何表达式）。运维可以调高它来拒绝过于频繁的规则。检查方法：从当前时刻起最多迭代 60 次触发、366 天或 2000 次迭代（先到者为准），任意相邻间隔小于该值则拒绝；值为 1 时直接跳过检查，没有任何成本。放开到 1 分钟意味着 `* * * * *` 是合法的，引擎因此必须靠**生成预算**而不是靠校验来保证成本可控，见 §7.3。
-   `duration_minutes ≥ 触发间隔` **不是错误**（例如"工作日 00:00 触发，持续 36 小时"= 周一零点到周六中午，是有意义的），区间会自然合并。只在预览接口里给出 `always_active` 警告：合并后的区间覆盖了整个 14 天预览范围时提示用户。
-   保存失败要指出是哪条规则（`id` 与序号）、哪个字段、什么原因，并保留用户草稿。

### 6.3 库选型（决策 3）

选用 **`cronsim==2.7`**（BSD 许可、纯 Python、无依赖，作者是 Healthchecks 的维护者；项目镜像基于 `python:3.12-slim`，实验在 3.12 下完成）。精确锁定版本并写入 `requirements.txt`。

不选 `croniter` 的原因（附录 A 有数据）：(1) DST 回拨日对固定时刻表达式（如 `30 2 * * *`）触发**两次**；(2) 需要 `python-dateutil`；(3) 不可达日期（`0 0 31 2 *`）`is_valid` 返回真，要到迭代时才抛 `CroniterBadDateError`；(4) 接受 `@daily` 等宏，需要额外拦截。

人类可读描述**不引入第三方库**（`cron-descriptor`/`cronstrue` 都需要新的运行时依赖，而前端目前没有打包步骤）。改为：前端用一个很小的、走现有 i18n 的描述函数覆盖常见形态（每天 HH:MM、每周几 HH:MM、每月几号 HH:MM、每 N 分钟/小时），其余一律显示原始表达式。**权威预览由后端给出**（§8.5：未来 5 次触发的具体时间段），不依赖前端描述是否完整。

### 6.4 时区与 DST（决策 6）

使用项目已有的 `TZ`（默认 `Asia/Shanghai`），预览接口把当前生效时区返回给前端用于帮助文案。DST 规则由库的行为加上我们的 UTC 转换共同决定，实验结果（Europe/Berlin，2026 年春季跳时 03-29、秋季回拨 10-25）：

| 情形 | 行为（`cronsim`） |
|---|---|
| 春季跳时，`30 2 * * *`（02:30 当天不存在） | 当天在 03:00 触发一次 |
| 秋季回拨，`30 2 * * *`（02:30 出现两次） | **只触发一次**（第一次出现的 02:30） |
| 秋季回拨，`*/30 2 * * *`（重复/步长类） | 两次出现的时段各触发（共 4 次） |
| 活动区间长度 | `T_utc + D` 按真实时间相加 |
| Time Window | 墙上时间语义不变，生成后转 UTC 再比较 |

月末无效日期（`0 0 31 * *` 在 30 天的月份）按标准跳过；`0 0 29 2 *` 只在闰年触发（实验：2026 年起的下一次是 2028-02-29，2096 年 3 月起是 2104 年，因为 2100 不是闰年）。这些都写成测试。

### 6.5 最小触发间隔：用环境变量，不放进 UI 设置

你问是否适合放进 UI 设置。我的结论是**用环境变量**，理由：

1.  它是保护引擎的**护栏**，不是业务偏好。能编辑规则的人和需要被护栏约束的人是同一批人，放进 UI 等于让他们自己调松护栏。
2.  UI 设置会进入 `system_settings`，随 Seed 导出/导入在环境之间流动；一份来自测试环境的快照可能在生产环境悄悄放宽或收紧限制，而这类限制不应该跟着数据走。
3.  UI 设置要走 `settings_defaults`、基线 Seed 测试、三种语言的标签与校验，对一个很少改动的值来说代价过大。
4.  `schedule_rules.py` 设计为无数据库依赖的纯模块，读环境变量不需要数据库。
5.  项目里同类的运维参数（`WATCHER_RESYNC_INTERVAL`、`DATA_MGMT_*`）都是环境变量，保持一致。

接入方式（沿用现有模式）：`schedule_rules.cron_min_interval_minutes()` 通过 `get_env_provider().get_int_range("SCHEDULE_CRON_MIN_INTERVAL_MINUTES", 1, minimum=1, maximum=1440)` 读取并用 `lru_cache` 缓存；越界会抛 `ValueError`，因此在应用启动（lifespan）时调用一次，**配置错误启动即失败**，信息明确；测试用 `cache_clear()` 切换值。需要同步更新四份环境模板/示例（`.env.template`、`.env.example`、`bundle/.env.template`、`bundle/.env.example`）、`deploy/build-vars-base.json`（`schedule_cron_min_interval_minutes: 1`）和 `scripts/sync-config-examples.sh` 的变量检查（纳入 `SCHEDULE_CRON_` 前缀）。容器通过 `env_file: .env` 取得该变量，compose 不需要改。

当前生效的值通过预览接口的 `limits` 字段返回给前端（§8.5），前端帮助文案据此显示，不写死数字。如果以后确实需要在界面里调整，应放在"高级设置"并只允许调高，而不是现在做。

### 6.6 Cron 能表达哪些调度场景（速查）

**先澄清"触发"的含义**：这里的 Cron 不执行任何任务，它只决定**窗口什么时候打开**。表达式在时刻 `T` 触发，就打开 `[T, T + 持续时长)` 这一段活动区间；区间内 Maintenance 会跳过检查并记为维护状态，DND 会继续检查但抑制通知（§4.3）。所以一条 Cron 规则 = **表达式（何时开始）+ 持续时长（开多久）**。

下表的"最小间隔"与"接下来的触发"都是用 `cronsim` 在 `Asia/Shanghai` 下实测得到（以 2026-10-24 周六 12:00 为起点）：

| 场景 | 表达式 | 持续时长 | 最小间隔 | 接下来的触发 |
|---|---|---|---|---|
| 每天凌晨备份窗口 | `0 2 * * *` | 30 分钟 | 1440 分钟 | 10-25 02:00、10-26 02:00 |
| 每周日补丁窗口 | `0 3 * * 0` | 240 分钟 | 10080 分钟 | 10-25 03:00、11-01 03:00 |
| 每月 1 日证书续期 | `0 4 1 * *` | 60 分钟 | 40320 分钟 | 11-01 04:00、12-01 04:00 |
| 每季度演练（1/4/7/10 月 1 日） | `0 2 1 1,4,7,10 *` | 120 分钟 | 129600 分钟 | 01-01 02:00、04-01 02:00 |
| 每 6 小时一次快照 | `0 */6 * * *` | 15 分钟 | 360 分钟 | 18:00、00:00、06:00 |
| 工作日一天三个发布时段 | `0 9,13,17 * * 1-5` | 10 分钟 | 240 分钟 | 10-26 09:00、13:00、17:00 |
| 工作日 8–18 点每 2 小时 | `0 8-18/2 * * 1-5` | 20 分钟 | 120 分钟 | 10-26 08:00、10:00、12:00 |
| DND：工作日夜间 | `0 22 * * 1-5` | 480 分钟 | 1440 分钟 | 10-26 22:00 起到次日 06:00 |
| DND：整个周末 | `0 0 * * 6` | 2880 分钟 | 10080 分钟 | 周六 00:00 起 48 小时 |
| 压测期间每 15 分钟一段 | `*/15 * * * *` | 5 分钟 | 15 分钟 | 12:15、12:30、12:45 |

**什么时候用 Cron，什么时候用 Time Window**：

| 需求 | 更合适 |
|---|---|
| 每天或每周固定的一个时间段（如 23:00–05:00 周一到周五） | Time Window（更直观，已有） |
| 同一天里多个开始时间（9、13、17 点） | Cron（一条规则；Time Window 要写三条） |
| 按月、按季度、按年的周期 | Cron（Time Window 只有星期维度） |
| 每隔 N 小时/分钟 | Cron（`*/N`） |
| 超过 24 小时的窗口（如周五晚到周一早，最长 7 天） | Cron（持续时长可达 10080 分钟） |

### 6.7 第一期**不能**表达的场景，以及对策

| 想要的 | 为什么不行 | 实测现象 / 对策 |
|---|---|---|
| **每月第一个周日** | 日期和星期**同时受限时按标准 cron 取 OR** | `0 3 1-7 * 0` 实际是"1–7 日的每一天 **以及** 所有周日"：10-25、11-01、11-02 … 11-07、11-08（实测）。这是最常见的误用，前端预览会把它的真实触发列出来，用户能一眼看出不对 |
| **每月最后一天** | `L` 被白名单拒绝 | `0 0 28-31 * *` 会在 28、29、30、31 日**都**触发（实测每月 4 次），不是月末 |
| 每月第 N 个星期几、最后一个星期五 | `#` 与 `5L` 被拒绝 | 无 |
| 每两周一次 | cron 本身无法表达 | 无（只能每周一次） |
| `@daily` 等宏、秒、年份、节假日、每条规则独立时区 | 本期不做（§2） | 无 |

**一个值得你决定的点（N4）**：`cronsim` **本身支持** `L` 与 `#`，我实测过：`0 0 L * *` 在 10-31 触发，`0 0 * * 5#1`（每月第一个周五）在 11-06 触发，`0 0 * * 5L`（每月最后一个周五）在 10-30 触发。"月末"和"每月第 N 个星期几"恰好是维护窗口里最常见、而上表里唯一无法绕开的两类需求。因为白名单是我们自己写的，放开它们只是改一个正则、加几条测试和一处前端描述，成本很低。我的建议：**第一期就支持 `L` 与 `#`**（仍然拒绝 `W`、`?`、`@` 宏和 6 字段）。同意的话，§6.1、§6.2、测试清单和描述函数相应补充。

### 6.8 最小触发间隔：含义、用法与场景

**含义。** `SCHEDULE_CRON_MIN_INTERVAL_MINUTES` 限制的是**同一条规则连续两次触发之间的最短间隔**，不是持续时长，也不限制多条规则之间的重叠。默认 1，表示不限制（五字段 Cron 最小粒度就是 1 分钟）。

**它防的是什么。** 在 Maintenance 下，一条过于频繁的规则会让监控**悄无声息地失效**：`* * * * *` 配 1 分钟时长就等于永远处于维护状态，所有检查都被跳过；DND 则会让告警永远不发出。引擎对这种配置能算对（§7.3），但它在运维上几乎一定是误操作，所以需要一个可由运维设定的下限。

**怎么设：**

| 部署场景 | 建议值 | 效果 |
|---|---|---|
| 个人/家庭实验室，一个管理员 | 1（默认） | 不限制 |
| 预发布/测试环境，需要做压测或模拟 | 1 | 不限制 |
| 多人共用、生产环境 | 15–60 | 拒绝 `* * * * *`、`*/5 * * * *` 这类误操作 |
| 只允许日级及以上的维护计划 | 1440 | 只接受每天或更稀疏的规则 |

**不同取值下的判定**（各表达式的最小间隔取自上面的实测值）：

| 设为 | `*/5 * * * *`（5） | `*/15 * * * *`（15） | `0 */6 * * *`（360） | `0 */2 * * *`（120） |
|---|---|---|---|---|
| 1 | 通过 | 通过 | 通过 | 通过 |
| 15 | **拒绝**（`min_interval_minutes: 15`） | 通过 | 通过 | 通过 |
| 60 | 拒绝 | 拒绝 | 通过 | 通过 |
| 180 | 拒绝 | 拒绝 | 通过 | **拒绝** |

**行为细节：**

-   **只在保存时（以及预览时）检查**，已保存的规则不会因为运维调高了该值而被改写或停用；但用户之后再编辑这条规则时，保存会因为超过限制而被拒绝，需要先改成合规的表达式。
-   错误提示带上当前生效的下限（`min_interval_minutes`），帮助文案也从预览接口的 `limits` 取同一个数。
-   间隔与持续时长是两件事：`*/10 * * * *` 配 15 分钟时长，每次窗口都在下一次触发前还没结束，结果合并成**连续不断的活动区间**，等价于永远活动。预览接口对这种情况给出 `always_active` 警告。这类规则并不违反最小间隔（10 ≥ 1），所以靠警告而不是拒绝来提示。

## 7. 后端调度引擎

### 7.1 保留的对外接口

`app/core/scheduler.py` 保留全部现有函数及签名：`get_schedule_state`、`get_schedule_state_for_check`、`get_next_schedule_transition`、`is_in_period_at`、`is_in_period_for_check_at`、`current_period`、`transitions_between`、`previous_transition`、`next_transition`、`seconds_until_next_transition`、`is_in_period`（含 `forced_maintenance` 开关，保持现状）。配置读取仍通过 `_schedule_config(status)` → `cfg.get_maintenance()` / `get_do_not_disturb()`，因此现有 8 个 `test_scheduler_semantics` 用例里"monkeypatch `scheduler.cfg.get_maintenance = lambda: {...}`"的写法继续有效（旧形态 `{"enabled": ..., "schedules": [...]}` 由 §5.2 规范化）。

### 7.2 内部结构（替换 `_parse_periods` / `_intervals_at`）

分层：

1.  **规范化**：`schedule_rules.normalize_schedule_block(config)` → 规则列表（带 id）。
2.  **按范围生成**：`rule_intervals(rule, lo, hi)` 返回与 `[lo, hi)` 有交集的全部区间，**不再依赖"锚点前后若干天"**。
    -   window：按本地日期 `lo-1 … hi` 逐日展开（沿用现有星期、跨午夜规则），转 UTC。
    -   cron：回看 `D` 后正向迭代。因为 `cronsim` 的正向迭代是"严格晚于起点"，起点取 `floor_minute(lo - D) - 1 秒`，迭代到触发时刻 ≥ `hi` 为止，每个触发生成 `[T, T + D)`。
3.  **合并**：`merged(status, lo, hi)`：收集该 status 全部规则的区间，排序，合并重叠/相邻。
4.  **查询**（全部基于合并结果）：

| 函数 | 实现 |
|---|---|
| `is_in_period_at(t)` | `t` 是否落在某个合并区间内 |
| `is_in_period_for_check_at(t)` | 包含 `t` 的合并区间且其 `start < t` |
| `current_period(t)` | 包含 `t` 的合并区间（起点为真实连续起点，§4.4） |
| `next_transition(t)` | 在 `merged(t, t+H)` 里取第一个 `> t` 的边界；`H` 依次为 8、32、128、400 天，找到即停；400 天内没有则返回 `None` |
| `previous_transition(t)` | 对称：`H` 向前回看，同样 8、32、128、400 天 |
| `transitions_between(a, b)` | `merged(a, b)` 的全部边界中落在 `(a, b]` 的部分；**任意跨度都正确**（修复 D1） |
| `get_next_schedule_transition` | 两个 status 各取 `next_transition`；`start`/`end` 直接由边界是区间起点还是终点得出，不再用 ±1 微秒探测 |

`next_transition` 的 400 天上限：年度 Cron（`0 0 1 1 *`）最多 366 天，够用；只在闰日（`0 0 29 2 *`）这类极端情形可能返回 `None`。返回 `None` 对 watcher 是安全的——`ScheduleQueue.seconds_until_next(cap=RESYNC_INTERVAL)` 保证 watcher 至少每 30 秒（`WATCHER_RESYNC_INTERVAL`）醒来重算一次。预览接口则单独使用最长 8 年的范围，能给出闰日的下一次触发。

### 7.3 缓存与上限（缺陷 D7）

-   **规范化缓存**：`lru_cache`，键是配置字典的稳定序列化（`json.dumps(sort_keys=True)`）。**不用 `generation` 作键**，因为测试通过 monkeypatch 直接换配置而没有 generation。
-   **区间缓存**：小型 LRU（约 32 项），键为 `(配置指纹, 状态, floor(lo, 1 小时), ceil(hi, 1 小时))`；watcher 每 30 秒一次的调用会命中缓存。环境变量的值不进缓存键（它只影响保存时的校验，不影响已保存规则的求值）。
-   **生成预算**：单次查询生成的触发总数超过 50,000 时停止生成、记录 error 日志（同一配置每小时最多一次），返回已生成部分。默认允许 `* * * * *` 之后这是**真正的成本上限**，不再是兜底：实测每分钟触发的表达式展开 9 天约 13,000 次、77 ms，所以预算对应最坏几百毫秒且只在缓存未命中时发生。
    -   单点查询（`is_in_period_at`、`current_period`）只需要回看一个持续时长 `D`（最大 10080 分钟），每分钟触发时约 10,000 次、约 60 ms，且按小时缓存。
    -   `next_transition` / `previous_transition` 遇到"持续不断的合并区间"（如每分钟触发且 `D ≥ 1`）时，扫描耗尽预算仍没有边界，返回 `None`，watcher 靠 30 秒重算周期兜底，行为正确。
    -   `transitions_between` 对每分钟触发的规则，跨度超过约 35 天（长时间停机后启动）会触顶预算而截断，记录 error 日志；这是极端组合下的已知上限，写入测试和文档。
-   `merged()` 内部一次生成、多次查询，消除"每个候选点再解析两次"的 O(n²) 行为。

### 7.4 Watcher 与状态段对账

`watcher_task.py` 的主循环逻辑**不需要改**：它只通过上面的函数取状态与转换，并已经用 `settings_provider.generation` / `generation_updated_at` 感知配置变更，Cron 的增删改走同一条路径。需要逐项验证的点：

-   启动恢复：进程在 Cron 活动区间内（含活动区间已跨越重启）启动，状态由"配置 + 当前时间 + 回看 `D`"重建，`reconcile_maintenance_segments` 用修正后的 `current_period` 起点建段。
-   配置变更：删除/移动一个正在活动的 Cron 规则，沿用现有"以配置保存时刻为转换点"的逻辑。
-   DND 没有状态段对账，只影响通知闸门；`notify_gate`、`services/watcher.py` 等通过 `is_in_period(...)` 取值，**无需修改**。
-   `watcher_task.py` 里日志文字硬编码 "(Asia/Shanghai)"，与 `TZ` 配置不符，属于顺手可修的小问题，不在本方案范围。

## 8. 配置持久化、API 与 Seed Data

### 8.1 文件级改动清单（后端）

| 文件 | 改动 |
|---|---|
| `app/core/schedule_rules.py`（新增） | 规范化、严格校验、错误码、cron 区间生成、预览；无数据库依赖 |
| `app/core/scheduler.py` | 内部重写（§7），对外函数不变 |
| `app/core/runtime_settings.py` | `get_maintenance()` / `get_do_not_disturb()` 返回 `{enabled, rules, schedules}`（`rules` 为规范化结果，`schedules` 为 window 派生；总是返回完整结构，不再隐式返回 `None`） |
| `app/core/settings_provider.py` | **删除** `_load_time_windows` 与 `_apply_time_window_schedules`（表覆盖），加载后对规则做 `strict=False` 自检并记 warning |
| `app/core/settings_defaults.py` | 新增 `prepare_time_windows_patch(data, current)`，与现有 `prepare_checkers_patch` 并列；默认值改为 `rules` 形态（取代 `schedules`） |
| `app/services/settings_admin.py` | `patch_settings_namespace` 只写 `rules`（支持 `expected_generation`）；**删除** `sync_time_window_rows`、`_parse_schedule_line`、`patch_settings_namespace_old`；`/time-windows` 的 list/create/update/delete 辅助函数在 N 只保留 list（派生视图） |
| `app/services/seed_snapshot.py` | 导出不含 `time_windows` 行；导入前严格校验并把旧格式规范化为 `rules`；merge 以 kind 为单位（§8.4） |
| `app/api/v1/config.py` | 错误详情结构化；新增预览接口；`/time-windows` 写接口的保护（§8.3） |
| `app/services/schedule_transition.py` | 随 `current_period` 的语义修正更新测试，不改逻辑 |
| `requirements.txt` | `cronsim==2.7` |
| `.env.template`、`.env.example`、`bundle/.env.template`、`bundle/.env.example`、`deploy/build-vars-base.json`、`scripts/sync-config-examples.sh` | 新增 `SCHEDULE_CRON_MIN_INTERVAL_MINUTES`（默认 1，范围 1–1440），检查脚本纳入 `SCHEDULE_CRON_` 前缀（§6.5） |
| `app/main.py` | lifespan 启动时调用一次 `cron_min_interval_minutes()`，配置越界则启动失败 |
| `alembic/versions/<rev>_schedule_rules_single_store.py`（新增） | 一个迁移：转换为 `rules`、校验、删除 `schedules` 与 `time_windows` 表；`downgrade()` 完整可逆（§5.3） |
| `app/db/models/settings.py` | 删除 `TimeWindow` |
| `app/api/v1/config.py`、`web/src/js/api/endpoints.js` | 删除 `/time-windows` 路由与前端客户端函数；PATCH 支持 `expected_generation` |
| `app/services/settings_admin.py`（`bump_generation`） | 改为行锁 + 原子自增（§5.3 第 6 条） |

### 8.2 错误响应

现有 `PATCH /settings/{namespace}` 把 `ValueError` 映射为 `400` 且 `detail` 是字符串。规则校验改抛 `ScheduleRuleError(ValueError)`，路由将其映射为：

```json
{ "detail": { "code": "cron_syntax_invalid", "rule_id": "c-8d41b7e0", "index": 1, "field": "expression", "part": 3 } }
```

带参数的错误码把参数放进同一个 `detail`，供前端填入本地化文案，例如：

```json
{ "detail": { "code": "cron_too_frequent", "rule_id": "c-8d41b7e0", "index": 1, "field": "expression", "min_interval_minutes": 15 } }
```

其他 `ValueError` 保持原行为。前端按 `code` 取本地化文案，未知 `code` 回退为通用文案，原始英文不直接展示。

### 8.3 `/time-windows` 接口与 `time_windows` 表（v3.1：一次删除）

-   **整个接口删除**（后端 GET/POST/PATCH/DELETE 与前端客户端函数），**`time_windows` 表与 `TimeWindow` 模型同一个版本删除**（Alembic 迁移里 `DROP TABLE`，`downgrade()` 重建）。设置页本来就没有用到这些接口。
-   原来通过这些接口维护的数据，依靠迁移转换为 `rules`；开发期数据若转换不理想，直接在 ScheduleEditor 里重新建立或修改即可。
-   删除之后没有任何代码读取或写入这张表。

### 8.4 Seed Data（v3）

-   **导出**：只导出设置树，其中包含 `time_windows.<kind>.enabled` 与 `rules`；**不再导出 `time_windows` 行列表**。快照 `version` 仍为 1；旧版本导入含 `rules` 的快照时，多出的键只是被当成普通设置存入，旧运行时不读取它（Cron 暂不生效），可接受。
-   **导入前校验与规范化**：对快照里的 `settings.time_windows.{maintenance,dnd}`，以及旧快照里的 `time_windows` 行列表，先做 `strict=True` 规范化并统一转换成 `rules`，失败则整体拒绝，不产生任何写入。写入时**只写 `enabled` 和 `rules`**，从不写 `schedules` 键或表行。
-   **replace / empty**：设置树整体替换；旧快照（只有 `schedules` 或 `time_windows` 行）经上面的转换后落成 `rules`。
-   **merge**：保持"只补缺"的 key 级语义，补充一条：**以 kind 为单位**，库中该 kind 已有 `rules` 键则整个 kind 跳过；没有才整体导入。不引入按 ID 合并（现有 merge 语义是 key 级，列表是叶子）。
-   `import_snapshot` 补上对调度规则的校验。

### 8.5 新增预览接口

`POST /api/v1/config/schedule-rules/preview`（无副作用，只读）：

```json
// 请求
{ "type": "cron_window", "expression": "0 2 * * *", "duration_minutes": 30 }
// 或 { "type": "time_window", "schedule": "23:00-05:00 MON" }

// 响应
{
  "valid": true,
  "normalized": { "type": "cron_window", "expression": "0 2 * * *", "duration_minutes": 30 },
  "timezone": "Asia/Shanghai",
  "limits": { "min_interval_minutes": 1, "max_duration_minutes": 10080, "max_rules": 50 },
  "next": [ { "start": "2026-10-25T02:00:00+08:00", "end": "2026-10-25T02:30:00+08:00" } ],
  "warnings": [],
  "errors": []
}
```

-   `next` 最多 5 段；预览范围最长 8 年（闰日需要）。
-   `errors` 与 PATCH 使用同一套 `code`，前端用一份映射表即可。
-   前端对输入防抖 300 ms，并取消过期请求。保存时仍以 PATCH 的校验为准，预览只是体验层。
-   `limits` 总是返回（即使请求本身无效，也以 HTTP 200 + `valid: false` 返回），前端用它显示"最小触发间隔 N 分钟"等帮助文案，不写死数字；编辑器在第一次出现 Cron 行时发一次预览请求即可取得。
-   已确认接受这个新增接口。放在 `config` 路由下，沿用现有认证方式。

## 9. ScheduleEditor 与 Admin 页面

### 9.1 与现有组件的衔接

当前 `ScheduleEditor` 是**行内编辑**的模态框：每行直接是时间输入框和星期下拉，行尾 `+` / 删除，底部 Confirm/Cancel，未保存提示由 `EditorGuard` 提供；值容器是隐藏的 `textarea[name="time_windows.<kind>.schedules"]`（`data-value-type="lines"`），`settingsApp.collectNamespaceFromForm` 按它的名字读写；`EditField.js` 负责"摘要 chips + 右侧编辑图标"。

v2 **沿用这套交互，不引入 v1 描述的"逐行 Edit + Apply + 整体 Save"两层草稿流程**（那会与现有 Confirm/Cancel 模型重复，并增加一次点击）：

-   值容器改为 `textarea[name="time_windows.<kind>.rules"]`，加 `data-value-type="json"`、`hidden`。`settingsApp` 的表单收集（`collectNamespaceFromForm`）和回填（`JSON.stringify` 写入值容器）两端都已经支持 `json` 类型（模块日志级别、代理列表在用），**无需修改收集与回填逻辑**。旧的 `...schedules` 值容器从表单中移除，否则表单会同时提交两份来源（§5.4 的旧客户端兼容只用于未刷新的旧页面）。
-   行变为多态：行首一个**类型下拉**（Time window / Cron window），其后是该类型的控件。
    -   Time window 行：与现有完全一致（起止时间、星期下拉、跨午夜自动处理、警告图标）。
    -   Cron 行：表达式输入框（等宽字体，原始表达式始终可见）、`Duration (minutes)` 数字输入、行下方一行 caption 显示预览（"Next: 10-25 02:00 → 02:30"）或错误（`text-error`，文案按 `code` 本地化）。
-   `+ Add row below` 新行默认是 Time window（与现状一致），可通过类型下拉切换。
-   **规则可以为空**：去掉现有"最后一行的删除按钮被禁用"的限制（`rows.length <= 1` 那一处）。0 行时编辑器显示本地化的空状态文字和一个独立的 `+ Add rule` 按钮（因为"在此行下方添加"的按钮属于具体某一行，0 行时没有可用的入口）。
-   **启用时必须至少一条规则，前端校验（已确认）**：
    -   编辑器的 Confirm：配置当前为启用且行数为 0 时禁用，并在编辑器内显示 `text-error` 提示"启用状态下至少需要一条规则；请添加规则，或先关闭该调度"。编辑器通过新增的选项 `isEnabled()` 读取卡片上的启用开关，编辑器本身不控制该开关。
    -   卡片上把启用开关打开而规则为空：立即把该 kind 的 summary 行（`#tw-*-list`）切换为同一条错误提示（`text-error`），不新增布局元素；规则补齐或开关关闭后恢复为普通 summary。
    -   Save / Save all：保存前对 Maintenance 与 DND 两份配置**先整体校验**，任何一份"启用且为空"就中止本次保存（不发出任何 PATCH，避免部分写入），并提示、定位到对应字段。
    -   禁用时 0 条规则合法，可以正常保存。后端的对应校验见 §5.4。
-   **行级删除不单独确认，保持现有实现**（已确认）：草稿模型下删除只影响草稿，Cancel 可整体撤销；`EditorGuard` 的变更摘要、"放弃未保存更改？"提示、Confirm 在有无效行时禁用，全部沿用。
-   保存失败保留草稿，展示服务端 `code` 对应的本地化文案并定位到那一行。

### 9.2 描述文字

由前端按当前语言生成，不入库：

-   Time Window：沿用现有 chip 文本（时间 + 星期摘要）。
-   Cron：优先显示描述（"每天 02:00，持续 30 分钟"），描述函数不认识的表达式一律显示 `Cron · <原始表达式> · 30 min`。**原始表达式永不翻译**。语言切换后重新渲染。

### 9.3 Tags（已确认：显示 Cron）

chips 同时展示 window 与 cron 规则，**不改变布局、样式、顺序、截断/换行、交互，只扩大内容来源**：沿用同样的 chip 样式和 `+N more` 截断；cron chip 文本为 `Cron · 0 2 * * * · 30 min`（描述函数认识的常见表达式用描述，见 §9.2）。0 条规则时显示现有的空状态文案（禁用时即"No schedules configured"，启用时的错误提示见 §9.1）。

### 9.4 Admin 概览（summary 行）

填入**已有的**空容器 `#tw-maint-list` / `#tw-dnd-list`（`text-caption sm:col-span-2 text-muted`，位于编辑字段正下方），不新增任何布局元素，不改变 Tags 和 Edit 图标的位置。

-   总数和类型计数来自规范化后的规则数据（值容器里的 JSON），不解析 DOM 或 Tag 文本；数量为 0 的类型不显示；空配置显示本地化空状态。
-   配置 disabled 时仍显示已配置规则数量。
-   **启用且 0 条规则时**，这一行显示错误提示并使用 `text-error`（§9.1），而不是普通 summary。
-   示例：`3 schedules · 2 Time Windows · 1 Cron`、`2 schedules · 2 Cron`、`No schedules configured`。
-   用 `EditField` 已有的 `followValue`（给 `.value` 赋值时重新渲染）机制保证加载、保存、编辑确认后及时刷新。
-   次级文字层级用现有 `text-caption text-muted`，不写死颜色；窄屏自然换行。

### 9.5 仪表盘首页：完整显示规则，并修复悬浮提示的换行与样式（已确认）

**现状与根因。** 首页的 Maintenance / DND 图标用 `tooltip` + `data-tip="…"` 显示计划，文本是 `Maintenance scheduler: ON\n<规则 / 规则>`（`DashboardStats.js`，`maintTip`、`dndDisplay`）。我读了安装的 daisyUI（5.7.50）的 `tooltip.css`：`data-tip` 通过 `content: attr(data-tip)` 渲染，`white-space: normal`，所以**换行符被折叠成空格**；它又只是一个纯文本字符串，没有任何样式能力。你看到的"不支持换行和样式"就是这个原因。`StatusBar.js` 里还有两处同样带 `\n` 的 `data-tip`，有同样的问题。

**修法：对这两个提示改用 daisyUI 5 的 `tooltip-content` 子元素。** 它的定位、箭头、颜色类（如 `tooltip-info`）与 `data-tip` 完全一致，但内容是任意 HTML：

```html
<div class="tooltip tooltip-bottom tooltip-end tooltip-info tooltip-rich" tabindex="0">
  <div class="tooltip-content">
    <div class="sched-tip">
      <div class="sched-tip-title">Maintenance scheduler: ON</div>
      <ul class="sched-tip-list">
        <li><span class="badge badge-xs">Time window</span> <span>09:00–17:00 MON, TUE</span></li>
        <li><span class="badge badge-xs">Cron</span> <span class="font-mono">0 2 * * *</span> <span>30 min</span></li>
      </ul>
    </div>
  </div>
  <span class="btn btn-ghost btn-sm btn-square" aria-label="…">…</span>
</div>
```

要点：

-   **同一个 tooltip 不能再设置 `data-tip`**，否则 `::before` 会再画一份纯文本。
-   **完整显示所有规则**，不截断。≤ 8 条时单列；> 8 条时用 CSS 多列（`columns: 2`，`max-width: min(40rem, 90vw)`），上限 50 条时高度仍可接受；不依赖滚动，因为 daisyUI 的提示框是 `pointer-events: none` 的，鼠标移不进去。
-   规则行：类型 badge（`Time window` / `Cron`，文字标签，不只靠颜色）+ 规则文本；Cron 行用等宽字体显示**原始表达式**，再跟持续时长（`30 min`）；Time Window 沿用现有字符串。0 条规则显示本地化的"None"。
-   **所有规则文本必须经过 `escapeHTML`**（表达式和窗口字符串都是用户输入，现在改成 HTML 内容后这是 XSS 面）。
-   键盘/触屏：触发元素加 `tabindex="0"`，daisyUI 的 `:has(:focus-visible)` 规则会在聚焦时显示提示。
-   样式放进 `input.css` 现有的 Tooltip 段，限定在 `.tooltip-rich` 内：`text-align: left`、`font-size: var(--text-caption)`、`max-width: min(28rem, 90vw)`、列表间距；`.tooltip-content` 要补上与现有 `::before` 相同的 `z-index: 10000`（项目目前只给 `::before/::after` 提了层级）。颜色只用 daisyUI 语义色（`info-content` 继承），**层级用字重而不是透明度**（`lint:typography` 禁止淡化文字，且淡色在 `info` 底色上对比度不够）。不改全局 `.tooltip` 行为，其他提示不受影响。

**数据。** `computeDashboardStats` 增加结构化的 `maintenanceRules` / `dndRules`（取自 `maintenance_details.rules`；服务端是旧版本、没有 `rules` 时退回 `schedules` 并按 window 规则处理）。现有的 `maintenanceSchedulesText` / `dndSchedulesText` 文本字段保留，供其他用到它们的地方使用；`formatSchedules` 同步支持 `rules`（cron 显示为 `Cron <expr> · <N>m`），用 " / " 连接，避免文本版本丢失 Cron。

**范围（N2 已确认）**：只改这两个提示，不改全局 `data-tip` 行为。`StatusBar.js` 那两处带 `\n` 的纯文本提示有同样问题，可以另做一个按需启用的 `tooltip-multiline`（`white-space: pre-line; text-align: left`），作为独立小改动，不属于本方案。

## 10. 多语言与主题

### 10.1 i18n

沿用项目约定：键即英文原文，复数用 i18next 的 `_one` / `_other` 后缀，并通过 `node scripts/check-i18n.mjs --strict --scan-src`（`npm run lint` 的一部分）校验缺键、插值、复数完整性。实现时需覆盖的文案：

-   类型名：`Time window`、`Cron window`；列名/字段：`Type`、`Cron expression`、`Duration (minutes)`、`Add rule`（如沿用 `+ Add window` 需统一改词）。
-   帮助文本：时区说明 `Times use the server time zone: {{tz}}`、语法示例、五字段说明、最小触发间隔说明（数字取自预览接口的 `limits`，如 `Triggers must be at least {{count}} minute apart`，带 `_one`/`_other`）。
-   空状态与启用校验：`No rules`、`Add rule`、`At least one rule is required while this is enabled. Add a rule or turn it off.`（同一条文案用于编辑器 Confirm、summary 行和保存前校验）。
-   仪表盘提示：`Time window`、`Cron`、`{{count}} min`、`None`（沿用）；`Maintenance scheduler` / `DND scheduler` / `ON` / `OFF` 已有键，复用。
-   预览：`Next: {{start}} → {{end}}`、`No upcoming run within {{years}} years`、`always_active` 警告。
-   校验错误（按 §6.2 的错误码各一条，含 `cron_too_frequent` 的 `min_interval_minutes` 参数）与"保存失败，草稿已保留"。
-   summary：`No schedules configured`、`{{count}} schedule`（`_one`/`_other`）、`{{count}} Time Window`（`_one`/`_other`）、`{{count}} Cron rule`（`_one`/`_other`），中文只需 `_other`。
-   `ScheduleEditor` 里现有的"At least one window is required"（最后一行删除按钮的提示）随"可为空"一起删除；其余"window"措辞在规则不再只是 window 的地方统一为 "rule"。

语言切换后类型名、描述、错误、summary 重新渲染；Cron 原始表达式不翻译；不改动语言选择器。

### 10.2 主题与样式

-   只用现有 DaisyUI/Tailwind 组件和语义色（`text-caption`、`text-muted`、`text-warning`、`text-error`、`input input-bordered input-sm`、`select select-bordered select-sm` 等），不新增主题变量，不写死颜色，不改 `input.css` 和全局 CSS。
-   **字号受 `npm run lint:typography` 约束**（size scale、共享字体栈、不允许"淡化文字"）：新增元素只能用已有的 `text-title/body/caption` 等标记。
-   类型标识保留文字标签，不能只靠颜色；表单、菜单、错误提示、按钮在现有主题下对比度和焦点态正常；主题切换不丢失草稿。

## 11. 测试与验收

**测试基础设施现状**：调度只有 8 个语义用例（`test_scheduler_semantics.py`）和 `test_maintenance_override.py`；**没有** ScheduleEditor 的前端测试，**没有** `time_windows` 的设置/Seed 往返测试。这些都要新增，而不是"沿用"。另有 `test_baseline_seed.py` 的一个用例在本方案之前就失败（`checkers.log.*` 默认值不一致），与本方案无关，但验收时需要区分。

### 后端语义（新增 `tests/test_schedule_rules.py`、`tests/test_cron_schedule.py`，扩展 `test_scheduler_semantics.py`）

-   全部现有 8 个用例不改动通过（`monkeypatch` 旧形态配置）。
-   Cron：触发前 1 秒、触发时、活动期间、结束前、**精确结束时**；`transitions_between` 在跨度 1/2/3/10/60 天都与逐分钟暴力对照一致（回归 D1）。
-   跨午夜、持续时长覆盖下一次触发、多个 Cron 重叠/相邻/分离；window + cron 混合；合并后无多余翻转。
-   重叠窗口下 `current_period.start == previous_transition`（回归 D2）。
-   低频：月末（`0 0 31 * *`）、闰日、年度；`next_transition` 的 400 天上限与 `None` 行为。
-   DST（用 `TZ=Europe/Berlin` 临时环境）：§6.4 表格的每一行；Time Window 在 DST 日的行为；回归 D6。
-   `cron_too_frequent`、`cron_never_fires`、`duration_*`、`rule_id_duplicate`、`rules_too_many`、未知字段的拒绝；`* * * * * *`、`@daily`、`L` 的拒绝。
-   Maintenance 与 DND 互相独立；disabled 不产生活动；字符串 `"false"` 视为关闭（D4）。
-   最小触发间隔：默认（1）允许 `* * * * *`；把 `SCHEDULE_CRON_MIN_INTERVAL_MINUTES` 调到 15 后 `*/5 * * * *` 被拒绝并带 `min_interval_minutes: 15`，`*/15` 通过；越界值（0、1441）使启动失败，非数字回退默认值（`get_int_range` 的现有行为）。
-   性能与预算（默认间隔 1）：`* * * * *` 配 `duration_minutes=1` 与 `10080`，`is_in_period_at` 未命中缓存 < 200 ms、命中 < 5 ms；`next_transition` 对"持续不断的合并区间"返回 `None` 而不挂起；`transitions_between` 对每分钟规则在 30 天内与暴力对照一致，超过预算时截断并记 error 日志；5 条普通规则的耗时有上限断言，缓存命中不重复生成。
-   Maintenance 状态段对账：启动于 Cron 区间内、启动于重叠区间内、区间在宕机期间结束、配置保存时转换点；不漏记、不重复。

### 配置与持久化（新增 `tests/test_schedule_settings.py`、`tests/test_schedule_seed.py`）

-   旧配置（只有 `schedules`）读取、执行、导入；读取不回写；多段字符串被拆成多条规则（D3）。
-   **空规则**（D8）：`enabled=false` + `rules: []` 保存、重读、导出、导入保持为空，**不会被默认窗口或旧 `schedules` 顶回**（"键存在即权威"）；`enabled=true` + 空规则的 PATCH 返回 `400 rules_required_when_enabled`，且库不变；只改另一个 kind 的字段时，库里已有的"启用且为空"旧数据不阻止保存；运行时"启用且为空"永远不活动、不报错。
-   PATCH 五种情形（§5.4）：含 `rules`、只含 `schedules`（cron 不丢）、两者都含、只含 `enabled`、非法规则整体回滚且库不变。
-   `rules` 存在时，`time_windows` 表行不覆盖 JSON；`/time-windows` 写接口返回 `409`。
-   Cron 保存 → 重读 → 导出 → 导入（replace / empty / merge）保真；merge 的"以 kind 为单位"；旧快照仍可导入；含非法规则的快照被拒绝且无部分写入。
-   `/settings`、`/public`、`maintenance_details` 三处一致。
-   降级回读：只保留 `schedules` 的旧运行时读取新写入的数据时，window 规则仍然生效、不报错。

### 存储单一化（v3.1）

-   **库里只有一份**：保存后 `system_settings` 里不存在 `time_windows.<kind>.schedules`，`time_windows` 表不存在；没有 `/time-windows` 路由（404）。
-   **迁移**（真实 PostgreSQL，沿用 `scripts/tests/db` 的方式，在 CI 里跑）：从 ① `schedules` 键、② 启用的表行、③ 已有旧类型名的 `rules`（开发期）、④ 空，四种来源 upgrade → downgrade → upgrade，结果一致；转换后规则数校验失败整体回滚；`downgrade()` 日志逐条列出被丢弃的 `cron_window`；迁移与 `schedule_rules` 的规范化等价。
-   **镜像快速失败**：用旧版本代码对已升级的库执行 `alembic upgrade head`，得到明确的 `Can't locate revision` 错误且进程非零退出（验证 §5.3 第 4 条的判断）。
-   **导入**：旧快照（`schedules`、`time_windows` 行）与新快照都落成 `rules`，不写 `schedules`、不写表行；merge 以 kind 为单位。
-   **并发**：`expected_generation` 不一致返回 `409 stale_generation` 且库不变；一致则成功并推进 `generation`；两个并发 PATCH 只有一个成功（行锁，覆盖 `bump_generation` 的竞态）。
-   baseline 迁移之后再跑新迁移的全新安装，规则等于默认窗口且只有一份。
-   `/settings`、`/public`、`maintenance_details` 的 `schedules` 派生值与 `rules` 一致。

### data_mgmt 调度（v3，扩展 `tests/test_data_mgmt_restore_policy.py` 并新增 `tests/test_data_mgmt_cron.py`）

-   触发点求值：`triggers_between` 严格晚于起点、含终点；DST 日 `30 2 * * *` 只触发一次；预览与求值使用同一实现。
-   **恰好一次**：同一触发点重复 tick 只入队一次；入队后、写 `last_trigger_at` 前崩溃，重启后用同一幂等键去重；备份与清理互不影响。
-   **misfire**：停机跨过触发点，恢复后在 grace 内补跑一次（多个错过的触发合并为一次），超过 grace 记 `skipped_misfire` 且不补跑；有任务在跑时到点，任务结束后若仍在 grace 内则补跑。
-   首次启用与重新启用都不回补过去的触发点。
-   `policy.json` 版本 1 → 2 的转换表（`interval_hours` 各取值、`auto_cleanup`、`last_run_at`）；转换幂等；`timezone`、`window` 被丢弃。
-   `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES`：默认 60 拒绝 `*/30 * * * *`；越界值使 worker 与 API 启动失败。
-   恢复备份后 `.dm/policy.json` 保持不变（与数据库里被还原的设置无关）。

### 前端（新增 `web/tests/` 下 ScheduleEditor 与 summary 测试，jsdom）

-   旧 Time Window 编辑流程无回归（含跨午夜、星期选择）。
-   Cron 行新增、编辑、类型切换、删除；预览防抖与过期请求取消；服务端 `code` 映射到本地化文案并定位行。
-   Confirm/Cancel/关闭确认、保存失败保留草稿。
-   **空规则与启用校验**：删除最后一行后编辑器显示空状态和 `+ Add rule`；启用 + 0 行时 Confirm 禁用并显示错误；禁用 + 0 行可确认；把启用开关打开而规则为空时 summary 行变为错误提示、补齐后恢复；Save / Save all 在任一 kind "启用且为空"时不发出任何 PATCH。
-   `limits` 驱动的帮助文案；预览返回错误码时显示对应本地化文案。
-   Admin：Tags 容器与 Edit 图标的 DOM 结构和 class 不变（快照断言）；summary 写入已有的 `#tw-*-list`；空、纯 window、纯 Cron、混合、disabled 的计数；复数与语言切换。
-   仪表盘：`computeDashboardStats` 的 `maintenanceRules` / `dndRules`（含服务端旧版本只有 `schedules` 的回退）；`formatSchedules` 对 window / cron 混合的输出；悬浮提示使用 `.tooltip-content` 且**没有** `data-tip` 属性、列出全部规则、> 8 条时切换为双列、表达式里的 `<script>` 被转义、0 条显示 "None"、触发元素带 `tabindex`。
-   `npm run lint`（含 i18n 与 typography）、现有构建和 `node --test` 全部通过。

### 验收标准

1.  旧 Time Window 行为无回归；现有调度测试全部通过。
2.  同一配置支持 Cron / Time Window 混合，后端统一合并区间，任意时间跨度的转换计算正确。
3.  Maintenance 与 DND 独立。
4.  API、持久化、历史计算、重启恢复、Seed Data 全链路支持 Cron；旧客户端与旧快照不会丢失或损坏 Cron。
5.  Admin 概览区只新增一行 summary，Tags 显示 Cron 规则，布局与 Edit 图标保持原样；仪表盘悬浮提示完整、分行、带样式地显示全部规则。
6.  新文案全部走现有 i18n，样式通过 typography lint。
7.  D1、D2、D3、D4、D6、D8 有回归测试。
8.  规则可以为空：禁用时 0 条合法；启用时前端（以及后端）拒绝保存并给出本地化提示。
9.  `SCHEDULE_CRON_MIN_INTERVAL_MINUTES` 在四份环境模板中有文档，`sync-config-examples.sh --check` 通过。

## 12. 风险与缓解

| 风险 | 缓解措施 |
|---|---|
| 关系表或 `schedules` 副本与 `rules` 不一致 | v3.1 库里只有 `rules` 一份；同一个版本里用迁移清理旧副本并删除表和接口 |
| 旧页面（缓存的旧 JS）提交只含 `schedules` 的 PATCH | 服务端保留库内 cron，只替换 window 部分（§5.4） |
| 回滚后配置丢失或不一致 | 正规回滚：新镜像执行 `alembic downgrade -1` 再换旧镜像，window 规则由 `downgrade()` 还原，被丢弃的 `cron_window` 在日志里逐条列出；只换旧镜像会因 alembic 找不到 revision 而**拒绝启动**（快速失败，不会静默回到默认窗口）；升级前必须备份（写入升级说明） |
| 存量迁移转换出错 | 迁移自包含、转换后校验规则数、不一致整体回滚；开发期数据无需复杂兼容，转换不理想时在 ScheduleEditor 里重建即可 |
| 两个管理员同时编辑规则 | `expected_generation` + `config_meta` 行锁，不一致返回 409（已确认，§5.3 第 6 条）；`generation` 全局，可能出现保守的误报（提示刷新） |
| 默认放开到每分钟触发拖慢引擎 | 50,000 次触发的生成预算 + 按小时的区间缓存；运维可用 `SCHEDULE_CRON_MIN_INTERVAL_MINUTES` 调高下限；预览给出 `always_active` 警告 |
| 每分钟规则在超长停机后 `transitions_between` 被预算截断 | 已知上限（约 35 天），记录 error 日志并写入测试；正常 watcher 间隔不受影响 |
| 启用且为空的旧数据 | 读取不报错、运行时永不活动；只在用户修改该 kind 的 `enabled`/`rules` 时才触发校验 |
| `daisyui@latest` 未锁版本（两个 Dockerfile 构建时安装） | 新提示依赖 daisyUI 5 的 `tooltip-content`（5.7.50 已验证）；**已确认锁定 `5.7.x`**（§14.3 N3） |
| 悬浮提示改为 HTML 内容带来的 XSS 面 | 所有规则文本经 `escapeHTML`；测试里包含 `<script>` 用例 |
| 前后端语法不一致 | 后端为唯一校验与预览权威；前端不实现 Cron 解析，只做轻量描述并显示后端预览 |
| 引擎重写引入回归 | 对外接口不变；先保证现有 8 个用例不改动通过，再加暴力对照测试（逐分钟比对）；分阶段提交 |
| `current_period` 语义修正影响状态段 | 专门测试；变更写入 CHANGELOG |
| DST 行为与预期不符 | 规则写成表格并全部测试；默认时区无 DST，影响面限于自行设置了 DST 时区的部署 |
| Seed merge 悄悄覆盖旧窗口 | 以 kind 为单位整体导入/跳过；旧快照导入前统一转成 `rules` |
| data_mgmt 迁移到 Cron 后漏跑或重复备份 | 触发点用幂等键 `sched-<job>-<触发时刻>` 去重、`last_trigger_at` 在入队后落盘、错过触发按 misfire 窗口合并为一次（§16.4）；测试覆盖停机、重启、同一分钟重复 tick |
| 库依赖风险 | 精确锁定 `cronsim==2.7`；纯 Python 零依赖；校验层用自有白名单，换库不影响语法 |
| Admin 展示与原设计不一致 | Tags 显示 Cron 已确认；DOM 结构快照测试 |

## 13. 实施顺序

分阶段、每阶段一个可审查的最小 diff；前一阶段合并并通过测试后再开始下一阶段。**步骤 1–7 已按 v2 实现（`dev-cron` 分支）**；v3 的增量是后面的 S1–S5（存储单一化）和 D1–D6（data_mgmt 迁移）。

1.  **规范化与校验模块**：`schedule_rules.py`（纯函数、无 IO）+ 单元测试。此阶段不接入任何路径。
2.  **引擎内部重写**：`scheduler.py` 用合并区间实现，仍只支持 window；现有 8 个用例不改动通过；加入 D1、D2、D6 的回归与暴力对照。此阶段的价值独立于 Cron，也能单独发布。
3.  **配置与持久化**：运行时外观、`settings_provider` 覆盖保护、`settings_admin` PATCH 流程与派生（含"启用且为空"校验）、`/time-windows` 保护、Seed 导入导出、预览接口（含 `limits`）、`requirements.txt`、`SCHEDULE_CRON_MIN_INTERVAL_MINUTES`（四份模板 + build-vars + 检查脚本 + 启动校验）；接入 Cron 区间生成与生成预算，Cron 在后端端到端可用（此时可用 API 配置验证）。
4.  **后端测试补全**：§11 的后端部分全部就位（降级回读、重启恢复、对账）。
5.  **ScheduleEditor**：多态行、空状态与"启用时至少一条"校验（编辑器 Confirm、summary 行、保存前整体校验）、预览、草稿与保存流程；值容器切换到 `rules`。
6.  **Admin summary 与 Tags、仪表盘**：填充 `#tw-*-list`、chip 内容；仪表盘提示改为 `tooltip-content` + `.tooltip-rich` 样式、`maintenanceRules` / `dndRules`、`formatSchedules`。
7.  **i18n、主题与回归**：三份语言资源、lint（i18n + typography）、构建、完整测试；更新 CHANGELOG 与用户文档；把两个 Dockerfile 里的 `daisyui@latest` 锁定到 `5.7.x`（已确认）。

**v3.1 增量 A：存储单一化（一个版本内完成）**

-   **S1** 测试先行：准备迁移的 upgrade → downgrade → upgrade 测试夹具（真实 PostgreSQL，沿用 `scripts/tests/db` 的方式），先对 `dev-cron` 现有行为写表征测试。
-   **S2** 代码：写入与读取路径只留 `rules`（§5.3 第 2 条的全部删除项）；类型名改为 `time_window` / `cron_window`（`schedule_rules`、`ScheduleEditor`、预览接口、测试、三种语言）；`schedules` 改为运行时派生；`default_settings()` 提供 `rules`；删除 `/time-windows` 接口、`time_windows` 表模型、前端对应客户端函数；Seed 导出/导入改造；`expected_generation` + `config_meta` 行锁。
-   **S3** Alembic 迁移 `<rev>_schedule_rules_single_store`（自包含、可逆）；README 的升级说明与 CHANGELOG 写明"升级前先备份、降级用新镜像执行 `alembic downgrade -1`"。
-   **S4** 在真实 PostgreSQL 上验证：upgrade → downgrade → upgrade 结果一致；旧代码对已升级的库快速失败（`Can't locate revision`）；恢复旧版本备份后重启会重新迁移；全新安装（baseline + 本迁移）规则等于默认窗口且只有一份。

**v3 增量 B：data_mgmt 迁移到 Cron 触发点（§16）**

-   **D1** `schedule_rules.py` 增加触发点求值（`triggers_between`、`next_trigger`）与预览（无 `duration`）。
-   **D2** `policy.json` 升到版本 2：嵌套的 `backup` / `cleanup` 调度、运行时字段分开；读取时自动把版本 1 转换过来。
-   **D3** worker 的 `_tick_scheduler` 改为"触发点 + misfire 合并 + 幂等键"；备份与清理各自独立。
-   **D4** API：策略的读写校验、`POST /data-mgmt/schedule/preview`；overview 里的下次运行时间。
-   **D5** 前端：把 `ScheduleEditor` 里的 Cron 输入抽成共用组件 `CronInput`，data_mgmt 的 Schedule & retention 页面改用它；三种语言资源。
-   **D6** 更新 `data-management-design-v1.3.md` 的策略章节和测试清单；CHANGELOG。

## 14. 决策记录

### 14.1 v1 的 8 项决策（由本修订依据代码与实验回答）

| v1 决策 | 结论 | 依据 |
|---|---|---|
| 1. 五字段 Cron，排除秒与扩展 | **是**，并用自有白名单拦截（库本身会接受 6 字段和 `L`） | 附录 A |
| 2. `duration_minutes` 上限 | **1–10080 分钟**（7 天） | 回看成本；足够周末/月末场景 |
| 3. 解析库 | **`cronsim==2.7`**；不引入描述库 | 附录 A；前端无打包步骤 |
| 4. `rules` 与 `schedules` 并存 | ~~`rules` 权威，`schedules` 派生并双写~~ → **v3 改为只存 `rules`，`schedules` 仅运行时派生，不存储** | §5.3 |
| 5. JSON 与关系表的权威关系 | ~~JSON 权威，表为镜像~~ → **v3：库里只有 `system_settings` 一份，表清空后在下一版删除** | §3.4、§5.3 |
| 6. DST 行为 | 见 §6.4 表格 | 附录 A |
| 7. 旧客户端是否必须不丢 Cron | **必须；服务端保护** | §5.4 |
| 8. summary 文案与复数键 | 见 §10.1 | 项目现有 `_one`/`_other` 约定 |

### 14.2 v2 新增的 7 项决策（2026-10-24 已确认）

| # | 问题 | 结论 | 落实位置 |
|---|---|---|---|
| 9 | Tags 是否显示 Cron 规则 | **显示**；布局与样式不变，只扩大内容来源 | §9.3 |
| 10 | 是否保持"至少一条规则" | **规则可以为空**；启用且为空时**前端校验**提示至少需要一条规则，禁用时可为 0 条 | §5.1、§5.4、§9.1 |
| 11 | 行级删除是否单独确认 | **不单独确认**，保持现有实现 | §9.1 |
| 12 | 最小触发间隔 | **最小 1 分钟，作为 app 环境变量可配置**（`SCHEDULE_CRON_MIN_INTERVAL_MINUTES`，默认 1，范围 1–1440）；经评估**不放进 UI 设置** | §6.2、§6.5 |
| 13 | 是否接受预览接口 | **接受** `POST /config/schedule-rules/preview` | §8.5 |
| 14 | `/time-windows` 写接口 | **先返回 409**（`managed_by_rules`），保留一个版本后再评估移除 | §8.3 |
| 15 | 仪表盘首页是否显示 Cron | **显示完整的 schedule rules**；悬浮提示需支持多行与样式 | §9.5 |

### 14.3 v2 衍生的 3 个小点（2026-10-24 已确认同意）

| # | 问题 | 结论 | 落实位置 |
|---|---|---|---|
| N1 | "启用且为空"是否也在后端拒绝 | **是**：`400 rules_required_when_enabled`，仅在本次 PATCH 触及该 kind 的 `enabled`/`rules` 时检查，旧数据不受影响 | §5.4 |
| N2 | 仪表盘提示的改法范围 | **只改 Maintenance / DND 这两个提示**（`tooltip-content` + `.tooltip-rich`）；全局 `\n` 折叠另做独立小改动 | §9.5 |
| N3 | 是否锁定 daisyUI 版本 | **锁定 `5.7.x`**（两个 Dockerfile） | §12、§13 |

### 14.4 v3 的新要求与 N5–N10（2026-10-25 已确认）

| 项 | 结论 | 落实位置 |
|---|---|---|
| 存储层关系表、JSON、`rules` 只能有一份 | 只存 `system_settings` 的 `rules`；**一个版本内**用一个 Alembic 迁移完成转换并删除 `schedules`、`time_windows` 表与 `/time-windows` 接口；开发阶段不为存量开发数据做复杂兼容，重点是发布后升级/降级平滑与数据一致 | §3.4、§5.3、§8.3 |
| N5 回滚代价 | **接受**；并确认"只换旧镜像"在入口处因 alembic 找不到 revision 而快速失败 | §5.3 第 4 条 |
| N6 `/time-windows` | **一次删除**接口与表；现有数据靠迁移恢复，不理想时新建或修改即可 | §8.3 |
| N7 `expected_generation` | **加上**；配合 `config_meta` 行锁修复 `bump_generation` 的竞态 | §5.3 第 6 条 |
| N8 data_mgmt 迁到 Cron | **是**，并自动迁移旧策略 | §16 |
| N9 data_mgmt 最小间隔 | `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES`，默认 60；**文档作为重要说明**提示高负载操作需慎选；**代码日志增加输出**以便快速发现间隔过小导致的负载与性能问题 | §16.7 |
| N10 Maintenance / DND | 继续支持 Time Window 与 Cron（Cron Window）；data_mgmt 用 Cron 设置触发时间点（Cron Trigger） | §4.5、§16 |
| 三种调度语义 | **采纳**：Time Window、Cron Window、Cron Trigger；并细化了命名、无状态/有状态分离、Cron Trigger 不是规则列表、各自的护栏 | §4.5 |

## 15. 实施前仍需确认的点

| # | 问题 | 我的建议 | 若不同意的影响 |
|---|---|---|---|
| ~~N4（v2 遗留）~~ | ~~第一期是否支持 `L` 与 `#`~~ | **已确认支持并已实现**（`L`、`n#k`、`nL`；仍拒绝 `W`、`?`、`@` 宏与 6 字段） | — |
| ~~N11（新）~~ | ~~命名与类型改名~~ | **已确认并已实现**：Time Window / Cron Window / Cron Trigger；存储的 `type` 为 `time_window` / `cron_window`，旧名读取时接受 | — |

除上述事项外，尽量沿用现有 API、组件、主题、语言资源与测试机制，避免无必要的架构重构。

## 16. Cron 触发点模型与 data_mgmt 迁移（v3）

### 16.1 确认：Cron 的本质是"触发点"

你的理解是对的：一个 Cron 表达式只定义**一串触发时刻**，"触发之后做什么"由使用方决定。`cronsim` 产生的就是触发时刻，引擎已有的 `block_intervals` 只是在触发时刻之上再加了一个持续时长。三种语义见 §4.5，这里只列求值接口：

| 语义 | 使用方 | 触发点的含义 | 附加参数 | 求值接口 |
|---|---|---|---|---|
| Time Window | Maintenance、DND | （不是 Cron，每周时间段） | — | `block_intervals`（已实现） |
| Cron Window | Maintenance、DND | 打开一个维护/静默窗口 | `duration_minutes` | `block_intervals`（已实现） |
| **Cron Trigger** | data_mgmt 备份 | 入队一次备份任务 | misfire 窗口 | `triggers_between`（新增） |
| **Cron Trigger** | data_mgmt 清理 | 入队一次清理任务（同时裁剪操作日志） | misfire 窗口 | `triggers_between`（新增） |

三方共用同一个 `schedule_rules` 模块的**语法白名单、校验、错误码、最小间隔、预览**，差别只在"窗口"和"动作"两种用法；窗口引擎（无状态）与触发调度器（有状态）分开实现（§4.5 第 2 点）。UI 上共用一个 Cron 输入组件（§16.6）。

### 16.2 新增求值接口（`schedule_rules.py`）

-   `triggers_between(expression, after, upto, *, tz=None) -> list[datetime]`：返回**严格晚于** `after`、**不晚于** `upto` 的全部触发时刻（UTC 瞬时点），受 §7.3 的生成预算约束。严格晚于是 `cronsim` 的原生语义（附录 A.1：从精确触发点出发得到的是下一次），所以"上次已处理的触发点"天然不会被重复返回。
-   `next_trigger(expression, after, *, tz=None) -> datetime | None`：下一次触发（UI 的"下次运行"）。
-   `preview_triggers` 已有，对 data_mgmt 用"无 duration"的形式。
-   夏令时规则沿用 §6.4：固定时刻（如 `30 2 * * *`）在回拨日只触发一次，跳时日顺延到跳时后的第一个有效时刻。

### 16.3 data_mgmt 的策略模型（`policy.json` 版本 2）

现状（见 §3.4 E8）：一个全局开关 + `interval_hours`（"距上次运行 N 小时"，没有固定时刻）+ 两个从未被读取的字段（`timezone`、`window`）+ `auto_cleanup` 布尔值，而且 `auto_cleanup` 还必须在备份调度启用时才会运行。替换为：

```json
{
  "version": 2,
  "backup": {
    "enabled": true,
    "cron": "0 2 * * *",
    "quiesce": false,
    "include_seed": true,
    "misfire_grace_minutes": 120,
    "max_failures": 3
  },
  "cleanup": {
    "enabled": false,
    "cron": "30 3 * * *",
    "misfire_grace_minutes": 720
  },
  "retention": { "keep_last": 7, "keep_days": 30, "max_total_bytes": null },
  "ops_log_retain_days": 90,
  "timeout_seconds": 3600,
  "runtime": {
    "backup":  { "last_trigger_at": null, "last_run_at": null, "last_success_at": null, "last_error": null, "consecutive_failures": 0 },
    "cleanup": { "last_trigger_at": null, "last_run_at": null, "last_error": null }
  }
}
```

| 旧字段 | 新位置 / 处理 |
|---|---|
| `enabled`、`interval_hours` | `backup.enabled`、`backup.cron` |
| `quiesce`、`include_seed`、`max_failures` | 移入 `backup`（它们只属于备份） |
| `auto_cleanup` | `cleanup.enabled`；**不再依赖备份调度是否启用**（可以只开日志与旧备份清理） |
| `timezone`、`window` | 删除（从未被读取）；时区统一用应用 `TZ`，与 Maintenance、DND 一致 |
| `last_run_at`、`last_success_at`、`last_error`、`consecutive_failures` | 移入 `runtime.<job>`，与配置分开（API 的保存不会覆盖运行时字段，沿用现有 `policy_lock` 与 `update_runtime`） |
| 新增 `last_trigger_at` | 最近**已处理**的触发时刻（§16.4） |

`retention`、`ops_log_retain_days`、`timeout_seconds` 不变；"清理"仍然同时删除过期备份并裁剪操作日志（沿用已确认的约定）。

### 16.4 触发算法（worker 的 `_tick_scheduler`，约每 30 秒一次）

```
now = UTC 当前时刻
for job in (backup, cleanup):
    if 未启用 或（backup 且已因连续失败暂停）:  continue
    last = runtime[job].last_trigger_at            # 首次启用时 = 启用时刻，不回补历史
    due  = triggers_between(job.cron, last, now)    # 严格晚于 last，不晚于 now
    if 没有 due:  continue
    t = due[-1]                                     # 合并：错过多个触发点，只处理最近一个
    if now - t > misfire_grace:
        审计 "scheduled / skipped_misfire"；last_trigger_at = t；continue
    入队任务，幂等键 = f"sched-{job}-{t:%Y%m%dT%H%M}"
    last_trigger_at = t                             # 入队成功后再落盘
```

关键性质：

-   **恰好一次**：幂等键由触发时刻决定，`tasks.create` 对相同键返回已有任务；若在"入队之后、落盘之前"崩溃，重启后会重新算出同一个 `t` 并用同一个键去重。
-   **有任务在跑时不丢**：现有逻辑在有备份/恢复/清理运行时跳过本次 tick，此时触发点仍然"到期未处理"，任务结束后的下一个 tick 在 misfire 窗口内会补上。
-   **停机恢复**：停机跨过触发点，恢复后在窗口内补跑一次；超过窗口则跳过并记审计，等下一个触发点，避免半夜的备份在上午高峰期执行。`misfire_grace_minutes = 0` 表示从不补跑，足够大的值表示总是补跑。
-   **不回补**：首次启用、重新启用都以"此刻"作为起点。
-   **手动"立即备份"**不影响 `last_trigger_at`，也不影响调度。
-   备份连续失败 `max_failures` 次后只暂停备份这一项（清理不受影响），保存策略即可恢复（沿用现有语义，`consecutive_failures` 在 `runtime.backup`）。
-   Overview 的"下次备份/下次清理"用 `next_trigger` 计算。

### 16.5 存储：data_mgmt 的调度**仍然只在 `policy.json`**

data_mgmt 的调度不进入 `system_settings`，每个模块各自只有一份：

| 模块 | 唯一存储 | 理由 |
|---|---|---|
| Maintenance / DND | `system_settings`（`rules`） | 属于应用设置，随 Seed 与 Schema 备份流动 |
| data_mgmt 备份/清理 | `<备份目录>/.dm/policy.json` | 见下 |

理由：

1.  **恢复会替换整个 schema，包括 `system_settings`。** 如果调度存在数据库里，用一份旧备份做恢复会悄悄把"备份几点跑、保留几份"也还原成旧值。放在 `.dm` 里则恢复前后保持不变。
2.  worker 必须在数据库不可用（例如恢复失败后需要人工修复）时仍能按计划工作，调度不能依赖数据库。
3.  API 与 worker 已经通过 `.dm` 共享状态，`policy_lock` 已经提供并发保护，无需新机制。
4.  Seed 导出与导入**不包含** data_mgmt 策略（Seed 只含应用设置）。

### 16.6 UI：共用的 `CronInput` 与 data_mgmt 页面

-   把 `ScheduleEditor` 里 Cron 行的输入抽成共用组件 `CronInput`：表达式输入框（等宽）、预览行（"Next: …" 或本地化错误）、可选的**预设下拉**（Daily 02:00、Weekly Sun 03:00、Every 6 hours、Monthly 1st 04:00）。预设降低 Cron 的使用门槛，家庭实验室用户可以不写表达式；选择预设只是填入表达式，保存的仍是表达式本身。
-   data_mgmt 的 Schedule & retention 页拆成两个区块：
    -   **Backup schedule**：启用开关、`CronInput`、Quiesce、Include seed、Misfire grace、下次运行时间；
    -   **Cleanup schedule**：启用开关、`CronInput`、Keep last / Keep days、Operations log days、Misfire grace。
    保持现有的"离开输入框自动保存"，规则校验失败时不提交并恢复已存值。
-   预览接口：`POST /api/v1/data-mgmt/schedule/preview`（需管理员令牌，与 data_mgmt 其余接口一致），请求 `{cron}`，响应与 §8.5 同构（`valid`、`next`、`limits`、`errors`），内部调用同一个 `schedule_rules`；错误码与 i18n 映射表和 Maintenance/DND 共用。
-   Maintenance、DND 的 `ScheduleEditor` 仍然是 Time Window 与 Cron+Duration 两种规则（N10）。

### 16.7 data_mgmt 的最小触发间隔、重要说明与可观测性（N9）

**参数。** `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES`，默认 60，范围 1–10080，仅作用于 Cron Trigger（备份、清理），与 `SCHEDULE_CRON_MIN_INTERVAL_MINUTES`（Cron Window，默认 1）相互独立。worker 与 API 启动时校验（越界即启动失败），保存与预览时检查，错误码 `cron_too_frequent`（带 `min_interval_minutes`）。

**文档：作为"重要说明"。** 在以下位置用醒目的说明块（环境模板里是紧挨变量的注释段，README 和用户文档里是引用块）写明：

> **重要：高负载操作，请慎重选择该值。** 每次备份都会读取整个 schema，占用磁盘 I/O 和 CPU；选择"暂停写入（quiesce）"的备份还会在备份期间阻塞写入。间隔越小，数据库和备份磁盘的压力越大，也越可能出现"上一次还没跑完下一次又到点"。建议间隔不小于一次备份实际耗时的 3 倍，并且不低于 60 分钟；Data 页的备份列表会显示每次备份的耗时，请据此调整。清理的间隔可以更长。

位置：`.env.template`、`.env.example`、`bundle/.env.template`、`bundle/.env.example`（变量上方）、`bundle/README.md`、`docs/` 里的 data_mgmt 说明、`design/data-management-design-v1.3.md`。`sync-config-examples.sh` 已按 `DATA_MGMT_` 前缀检查变量是否被文档化，不需要新增规则。

**日志：让间隔过小造成的负载与性能问题一眼可见。** 统一使用 logger `data_mgmt.scheduler`，`key=value` 格式，便于 `grep`：

| 时机 | 级别 | 内容 |
|---|---|---|
| API、worker 启动 | INFO | `schedule min_interval=60m source=env`；小于 15 分钟时追加 WARNING：`min_interval=5m allows very frequent backups; each backup reads the whole schema` |
| 保存、预览时接受了一个高频表达式（间隔小于 60 分钟，只可能在调低环境变量后出现） | WARNING | `high_frequency_schedule job=backup cron="*/30 * * * *" min_gap=30m recommended>=60m`；同时在响应的 `warnings` 里带 `high_frequency`，界面在 `CronInput` 下显示黄色提示（日志之外用户也能看到） |
| 每次触发的决定 | INFO | `trigger job=backup cron="0 2 * * *" trigger=2026-10-26T02:00+08:00 lag=3s action=enqueued task=<id>` |
| 错过的触发被合并 | WARNING | `coalesced job=backup missed=3 latest=… reason=worker_busy` 或 `reason=downtime` |
| 超过 misfire 窗口被跳过 | WARNING | `skipped_misfire job=backup trigger=… lag=185m grace=120m` |
| 任务完成 | INFO | `run_finished job=backup trigger=… duration=42m min_gap=60m next_trigger=…` |
| **耗时逼近或超过间隔** | WARNING（> 80% 间隔）、ERROR（≥ 间隔） | `overrun job=backup duration=55m min_gap=60m: runs queue up or overlap; increase the interval or reduce the work (quiesce, include_seed)` |
| 到点后任务一直排队 | WARNING | `backlog job=backup due_since=… waiting_for=<running task>`（同一次到期最多每小时记一次） |

`min_gap` 在保存时由校验计算并写入 `runtime.<job>.min_gap_minutes`，供耗时对比使用。审计事件 `backup.scheduled` 的 `detail` 增加 `trigger_at`、`lag_seconds`、`coalesced`、`duration_seconds`，便于事后分析。Overview 增加三个告警码：`schedule_overrun`、`triggers_coalesced`、`high_frequency`，在 Data 页顶部显示。

为保持一致，Maintenance / DND 的 Cron Window 在启动时也记一行 `schedule cron_window min_interval=1m source=env`，生成预算被触顶时已有 ERROR 日志（§7.3）。

### 16.8 旧策略的自动迁移（`policy.json` 版本 1 → 2）

在读取时转换（`_clamp_policy`），下一次保存时落成版本 2，转换是幂等的：

| 旧 `interval_hours` | 新 `backup.cron` |
|---|---|
| 1 | `0 * * * *` |
| 2、3、4、6、8、12 | `0 */N * * *` |
| 24（默认值） | `0 2 * * *` |
| 168 | `0 2 * * 0` |
| 其他值 | `0 2 * * *`，并在 Overview 给出一条"原间隔 N 小时无法精确表示，已改为每天 02:00，请确认"的提示 |

旧的"距上次运行 N 小时"没有固定时刻，所以转换选择有代表性的固定时刻；`last_run_at` 作为 `runtime.backup.last_trigger_at` 的初值，避免升级后立刻多跑一次；`auto_cleanup=true` 转为 `cleanup.enabled=true`、`cleanup.cron = "30 3 * * *"`（旧行为是每天最多一次，键为日期）；`timezone`、`window` 丢弃。

### 16.9 受影响的文件

| 文件 | 改动 |
|---|---|
| `backend/app/core/schedule_rules.py` | `triggers_between`、`next_trigger`；无 duration 的预览 |
| `backend/app/data_mgmt/policy.py` | 版本 2 的结构、转换、`next_trigger` 替换 `next_scheduled_at`/`should_run_now` |
| `backend/app/data_mgmt/worker.py` | `_tick_scheduler` 按 §16.4 重写；`_note_scheduled_result` 写入 `runtime.backup` |
| `backend/app/data_mgmt/router.py` | 策略读写与校验、`POST /schedule/preview`、overview 的下次运行时间与迁移提示 |
| `backend/app/data_mgmt/config.py`、`main.py`（API 与 worker） | `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES` 读取与启动校验 |
| `web/src/js/components/CronInput.js`（新增） | 共用组件；`ScheduleEditor.js` 改为使用它 |
| `web/src/js/admin/dataMgmtApp.js`、`admin.html` | Schedule & retention 页改为两个区块 |
| `web/src/locales/*.json` | 新文案与错误码映射 |
| 四份环境模板、`deploy/build-vars-base.json` | `DATA_MGMT_SCHEDULE_MIN_INTERVAL_MINUTES` |
| `design/data-management-design-v1.3.md` | 更新策略与调度章节 |

## 附录 A：实验记录（2026-10-24，Python 3.12，`cronsim 2.7`，`croniter 6.2.4`）

**A.1 API 与边界**

| 项 | cronsim | croniter |
|---|---|---|
| 正向迭代 | `CronSim(expr, dt)`，结果**严格晚于** `dt`（从精确触发点出发，得到下一次） | `get_next` |
| 反向迭代 | `CronSim(expr, dt, reverse=True)`，**严格早于** `dt` | `get_prev` |
| 依赖 | 无 | `python-dateutil` |
| 6 字段 / `@daily` | 6 字段被接受（含秒）；宏被拒绝 | 都接受（错误信息写明接受 5、6 或 7 列） |
| `L` | 接受 | 接受 |
| 不可达日期 `0 0 31 2 *` | 解析时报 `Bad day-of-month` | `is_valid` 为真，迭代时抛 `CroniterBadDateError` |
| dom 与 dow 同时受限 | OR（`0 0 13 * 5` → 每月 13 日或周五） | 同 |

**A.2 DST（Europe/Berlin）**

| 表达式 / 日期 | cronsim | croniter |
|---|---|---|
| `30 2 * * *`，2026-03-29（春季跳时） | 03-29 03:00，之后正常 | 同 |
| `30 2 * * *`，2026-10-25（秋季回拨） | 触发 **1 次** | 触发 **2 次**（`fold=0` 与 `fold=1`） |
| `*/30 2 * * *`，2026-10-25 | 4 次（两次出现的 02:00、02:30） | 同 |

**A.3 生成成本（Asia/Shanghai，未缓存）**

| 表达式 | 跨度 | 区间数 | 耗时 |
|---|---|---|---|
| `0 2 * * *` | 9 天 | 9 | 0.3 ms |
| `*/5 * * * *` | 9 天 | 2,591 | 40 ms |
| `* * * * *` | 9 天 | 12,959 | 77 ms |
| `* * * * *` | 366 天 | 527,039 | 3,127 ms |
| `0 0 29 2 *` | 5 年 | 1 | 0.3 ms |
| `0 0 1 1 *` | 5 年 | 5 | 0.4 ms |

**A.4 现有缺陷复现**（当前代码，`TZ=Asia/Shanghai`）

-   D1：窗口 `10:00-11:00`，`transitions_between` 间隔 1/2/3/10 天：期望 2/4/6/20，实际 2/4/4/4。
-   D2：窗口 `22:00-02:00` 与 `01:00-05:00`，03:00 时 `current_period.start` = 01:00，`previous_transition` = 前一天 22:00。
-   D3：`_parse_schedule_line("09:00-12:00 MON 13:00-17:00 TUE")` → `(09:00, 12:00, [MON, TUE])`。

## 附录 B：代码锚点

| 主题 | 位置 |
|---|---|
| 调度引擎 | `backend/app/core/scheduler.py`（`_parse_periods`、`_intervals_at`、`next_transition`、`transitions_between`、`previous_transition`、`current_period`） |
| 配置外观 | `backend/app/core/runtime_settings.py`（`get_maintenance`、`get_do_not_disturb`） |
| 设置加载与表覆盖 | `backend/app/core/settings_provider.py`（`_load_time_windows`、`_apply_time_window_schedules`） |
| 设置写入 | `backend/app/services/settings_admin.py`（`patch_settings_namespace`、`sync_time_window_rows`、`_parse_schedule_line`） |
| 默认值与合并 | `backend/app/core/settings_defaults.py`（`flatten_settings`、`merge_namespace`、`apply_db_settings`、`prepare_checkers_patch`） |
| 表模型 | `backend/app/db/models/settings.py`（`SystemSetting`、`TimeWindow`） |
| Seed | `backend/app/services/seed_snapshot.py`（`export_snapshot`、`import_snapshot`、`_merge_missing`） |
| 设置与时间窗口接口 | `backend/app/api/v1/config.py`（`PATCH /settings/{namespace}`、`/public`、`/time-windows`） |
| Watcher | `backend/app/tasks/watcher_task.py`；`backend/app/services/schedule_transition.py`（`reconcile_maintenance_segments`） |
| 其它调度调用方 | `backend/app/services/notify_gate.py`、`services/watcher.py`、`services/config.py`、`api/v1/checkers.py`、`api/v1/health.py`、`core/system_info.py`、`main.py` |
| 现有语义文档 | `design/scheduler-maintenance-dnd-review.md`（exact-boundary、事件排序、半开区间） |
| 前端编辑器 | `web/src/js/components/ScheduleEditor.js`、`EditField.js`、`EditorGuard.js` |
| 前端接入 | `web/src/js/admin/settingsApp.js`（`LIST_EDITOR_FIELDS`、`attachScheduleEditors`、`collectNamespaceFromForm`）、`web/src/admin.html`（Maintenance/DND 卡片、`#tw-maint-list`、`#tw-dnd-list`） |
| 仪表盘展示 | `web/src/js/utils/dashboardStats.js`（`formatSchedules`） |
| 现有测试 | `backend/tests/test_scheduler_semantics.py`、`test_maintenance_override.py`、`test_baseline_seed.py` |

## 17. 实现记录（与设计的差异）

按本文实现后，以下几处与文中描述不同或比设计多做了一点，记录在此，避免文档与代码再次分叉。

| 项 | 设计 | 实际 |
|---|---|---|
| `expected_generation` | 请求里带 | 作为**查询参数**（`?expected_generation=N`），避免与命名空间数据混在请求体里；前端 `patchSettings(ns, body, signal, { expectedGeneration })` |
| 错误码 `cron_value_invalid` / `cron_never_fires` | 沿用原实现 | 原实现把 cronsim 的所有 `Bad …` 都归为 `cron_never_fires`。现在：越界值（`61 * * * *`、`0 0 32 * *`）为 `cron_value_invalid`；不存在的日期（`0 0 31 2 *`）为 `cron_never_fires` |
| `settings_defaults` 的默认规则 | 通过 `normalize_schedule_block` 生成 | 不能这样做：日志模块在 `schedule_rules` 尚未导入完成时读取 `default_settings()`，会造成循环导入。默认规则的 id 在 `settings_defaults` 里按相同算法直接计算，并有测试断言两者一致 |
| 基线种子测试 | — | `test_baseline_seed` 把基线里的 `schedules` 先按迁移的规则转换，再与代码默认值比较（"新库 = 基线 + 迁移"）；该测试里 `checkers.log.*` 的差异是本方案之前就有的，与本方案无关 |
| Alembic 迁移 | 一个迁移 | `c4e9a27b51d8_schedule_rules_single_store`，`down_revision = a1c7f4e9b3d2`；真实 PostgreSQL 测试覆盖：升级（`schedules` / 表行 / 开发期旧类型名）、降级、再升级、全新库、旧版本代码对新库快速失败 |
| 共用的 Cron 输入组件 | `ScheduleEditor` 与 data_mgmt 共用 `CronInput` | 新增 `components/CronInput.js`（预设、防抖预览、本地化错误），**目前只有 data_mgmt 页使用**；`ScheduleEditor` 里 Cron 行的输入逻辑保持原样，改为复用 `CronInput` 作为后续整理项（行为上两者调用的是同一套服务端校验与错误码） |
| Overview 告警码 | `schedule_overrun`、`triggers_coalesced`、`high_frequency` | 实现了 `schedule_overrun`、`high_frequency`、`schedule_migrated`（旧间隔无法精确转换）；**合并（coalesced）只写入日志和审计**，没有界面告警码 |
| 校验的错误来源 | — | data_mgmt 策略保存时把出错的任务名（`backup` / `cleanup`）放进错误详情的 `job`，前端据此显示 |
| 触发求值 | `triggers_between` / `next_trigger` | 另有 `min_gap_minutes`（保存时算出并写入 `runtime.<job>.min_gap_minutes`，用于"耗时占间隔的比例"日志和告警）与 `preview_cron_trigger` |
| 到点时已有任务在跑 | 触发点保持到期、任务结束后补上 | 实现一致；同时，**该任务自己入队后、落盘前崩溃**的情形也走这条路径：同一触发点不会重复入队（幂等键），任务结束后只推进 `last_trigger_at` |
