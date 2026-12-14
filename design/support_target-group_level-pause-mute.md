# Final Design: Entity & Group Control Model

---

## 1. Design Goals

| Goal | Description |
|---|---|
| Paused checks remain visible | `enabled=true` + `check_enabled=false` → shown on the dashboard, but not probed |
| Independent notification control | Decouple checks and notifications; allow monitoring without alerts |
| Soft archive | `enabled=false` → hidden from the dashboard, data retained, no checks or notifications |
| Group-level bulk controls | A Group can set check / notify controls for all its Entities |
| Global notification override | Global disable (DND / settings) overrides Group / Entity settings |
| Dashboard quick actions | Provide check / notify toggles after each Entity's health percentage |

---

## 2. Data Model

### 2.1 Entity (`uptime_monitor.entity`)

| Field | Type | Default | Semantics |
|---|---|---|---|
| **`enabled`** | BOOLEAN | `true` | **Soft archive / visibility.** `false` = archived: hidden from dashboard, not checked, and not notified; Admin can view / restore |
| **`check_enabled`** | BOOLEAN | `true` | Whether the Entity participates in watcher probes (requires `enabled=true` and permission from the Group hierarchy) |
| **`notify_enabled`** | BOOLEAN | `true` | Whether alerts may be sent (requires permission from the global / Group / Entity hierarchy) |

> **Changed semantics of `enabled` (Option C)**
> - Old: `Monitoring enabled` (check + visibility)
> - New: `Active / visible on dashboard` (`false` ≈ soft delete / archive)

### 2.2 Group (`uptime_monitor.group`)

| Field | Type | Default | Semantics |
|---|---|---|---|
| **`is_enabled`** | BOOLEAN | `true` | **Soft archive / visibility.** `false` = archive the entire Group: hide the Group and its Entities from the dashboard |
| **`check_enabled`** | BOOLEAN | `true` | Group-level check ceiling: pausing the Group stops checks for all its Entities |
| **`notify_enabled`** | BOOLEAN | `true` | Group-level notification ceiling: muting the Group stops notifications for all its Entities |

> Group and Entity are symmetrical: `is_enabled` / `enabled` controls visibility; `check_enabled` / `notify_enabled` controls operations.

### 2.3 Database migration (illustrative)

```sql
-- Entity
ALTER TABLE uptime_monitor.entity
  ADD COLUMN check_enabled  BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN notify_enabled BOOLEAN NOT NULL DEFAULT true;

UPDATE uptime_monitor.entity
  SET check_enabled  = enabled,
      notify_enabled = true;

COMMENT ON COLUMN uptime_monitor.entity.enabled IS
  'Active on dashboard; false = archived (soft hide)';

-- Group
ALTER TABLE uptime_monitor.group
  ADD COLUMN check_enabled  BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN notify_enabled BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN uptime_monitor.group.is_enabled IS
  'Active on dashboard; false = archived (soft hide)';
```

**Migration rules:**

| Existing state | After migration |
|---|---|
| `entity.enabled=true` | `enabled=true`, `check_enabled=true`, `notify_enabled=true` |
| `entity.enabled=false` | `enabled=false`, `check_enabled=false`, `notify_enabled=false` (preserve archive behavior) |
| `group.is_enabled=true` | `is_enabled=true`, `check_enabled=true`, `notify_enabled=true` |
| `group.is_enabled=false` | `is_enabled=false`, `check_enabled=false`, `notify_enabled=false` |

---

## 3. Effective Resolution Rules

### 3.1 Visibility (Dashboard)

```text
entity_visible =
  group.is_enabled = true
  AND entity.enabled = true
```

- If either level is archived, the Entity does not appear in the dashboard tree.
- Admin API can still query archived records using `enabled=false` / `is_enabled=false`.

### 3.2 Check (Watcher)

```text
should_check(entity, group) =
  entity.enabled = true
  AND entity.check_enabled = true
  AND (group IS NULL OR group.is_enabled = true)
  AND (group IS NULL OR group.check_enabled = true)
  AND NOT in_maintenance
```

- **Group is an upper bound:** `group.check_enabled=false` pauses all Entities in the Group; an individual Entity cannot override it and re-enable checks.
- An Entity may set its own `check_enabled=false` when the Group permits checks (pausing only itself).
- Maintenance retains its existing behavior (skip probes and write MAINTENANCE status).

### 3.3 Notify (unified NotifyGate)

```text
should_notify(entity, group, runtime) =
  global_notify_allowed          -- highest priority
  AND entity.enabled = true
  AND entity.notify_enabled = true
  AND (group IS NULL OR group.is_enabled = true)
  AND (group IS NULL OR group.notify_enabled = true)
  AND NOT in_dnd                 -- global DND schedule
  AND (NOT in_maintenance OR maintenance_notify_policy)
```

**Sources of global notification disable (highest priority):**

1. `settings.yaml` → `notifications.enabled = false` (recommended new master switch)
2. DND windows (`do_not_disturb.enabled` + schedules)
3. Maintenance (suppress notifications according to the existing policy)

**Cascade rules:**

- Global OFF → mute everything; Group / Entity settings have no effect.
- Group `notify_enabled=false` → mute all Entities in the Group.
- Entity `notify_enabled=false` → mute only that Entity, provided Group / global settings allow notifications.

### 3.4 Business-state matrix

| Scenario | entity.enabled | entity.check | entity.notify | group.is_enabled | group.check | group.notify | Dashboard | Check | Notify |
|---|---|---|---|---|---|---|---|---|---|
| Normal | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | Visible | ✓ | ✓ |
| Pause checks | ✓ | ✗ | * | ✓ | ✓ | * | Visible | ✗ | Depends on notify |
| Mute only | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ | Visible | ✓ | ✗ |
| Group-level pause checks | ✓ | ✓ | * | ✓ | ✗ | * | Visible | ✗ | Depends on notify |
| Group-level mute | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | Visible | ✓ | ✗ |
| Entity archived | ✗ | * | * | ✓ | * | * | Hidden | ✗ | ✗ |
| Group archived | ✓ | * | * | ✗ | * | * | Hidden | ✗ | ✗ |

---

## 4. API Design

### 4.1 Schema extensions

Add the following to **EntityOut / EntityBriefOut / EntityTreeOut**:

```json
{
  "enabled": true,
  "check_enabled": true,
  "notify_enabled": true,
  "check_effective": true,
  "notify_effective": true,
  "notify_blocked_reason": null
}
```

Add `check_enabled`, `notify_enabled`, and corresponding `*_effective` fields (optional) to **GroupOut**.

Examples of `notify_blocked_reason`: `"global_dnd"` | `"global_disabled"` | `"group_notify"` | `"entity_notify"` | `"maintenance"`.

### 4.2 Dedicated endpoints (confirmed)

```http
PATCH /api/v1/entities/{id}/controls
Body: {
  "check_enabled":  bool?,   // update this Entity only
  "notify_enabled": bool?
}

PATCH /api/v1/groups/{id}/controls
Body: {
  "check_enabled":  bool?,
  "notify_enabled": bool?
}
```

- Dashboard toggles use `/controls` for clear semantics.
- Existing `PATCH /entities/{id}` and `PATCH /groups/{id}` continue to support full-field updates (Admin).
- **Archiving via `enabled` / `is_enabled`** is an Admin operation only; do not expose it as a dashboard quick toggle.

### 4.3 Tree / list changes

| Endpoint | Change |
|---|---|
| `GET /entities/tree` | Filter by `group.is_enabled AND entity.enabled`; **do not** exclude Entities because `check_enabled=false`; return control fields and effective states |
| `GET /entities` | Support filters: `enabled`, `check_enabled`, `notify_enabled` |
| `GET /groups` | Support filters: `is_enabled`, `check_enabled`, `notify_enabled` |
| `GET /config/intervals` or `/healthz` | Return `notifications_globally_disabled` + `reason` |

### 4.4 Watcher / Repository

```text
get_watch_targets_query()
  WHERE entity.enabled = true
    AND entity.check_enabled = true
    AND (group IS NULL OR (group.is_enabled AND group.check_enabled))
```

`group_to_tree()` filters only `entity.enabled` (archive); it **does not filter** `check_enabled`.

---

## 5. Notification Architecture

```text
Checker detects an abnormal condition
    ↓
NotifyGate.should_notify(entity, group, runtime)
    ↓ (true)
NotificationManager / Bark
    ↓ (false)
Write history only; do not send an alert
```

- **All paths** (HTTP Bark, content_checker, change_detection Apprise, etc.) must go through `NotifyGate`.
- This removes the current problem where Group / Entity switches are ineffective because of the split between direct Bark delivery and Apprise routing.

---

## 6. Frontend

### 6.1 Dashboard (main Monitor view)

After the health percentage in **EntityCard / AggregateRow**:

```text
[ 98% ]  [🔍 Check]  [🔔 Notify]
          ON/OFF       ON/OFF
```

| Interaction | Behavior |
|---|---|
| Check toggle | `PATCH /entities/{id}/controls { check_enabled }` |
| Notify toggle | `PATCH /entities/{id}/controls { notify_enabled }` |
| Global / Group override | Disable the toggle visually and show a tooltip (for example, “Group notifications are disabled”) |
| Checks paused | Status dot is gray; Last checked stops updating; optionally show a “Paused” badge |
| Historical uptime only | No new blocks are produced while checks are paused; percentage is based on existing history |

**Do not expose on the dashboard:** Group-level toggles and archive (`enabled=false`); keep these in Admin.

### 6.2 Admin

**Entities page:**

- Columns: `enabled` (Archive), `check_enabled`, `notify_enabled`, and effective state.
- Actions: Archive / Restore; Check / Notify toggles.
- Filters: filter by all three fields.

**Groups page:**

- Columns: `is_enabled` (Archive), `check_enabled`, and `notify_enabled`.
- Group-level Check / Notify toggles.
- Archive the entire Group.

---

## 7. Implementation Phases

| Phase | Work |
|---|---|
| **P1** | Database migration + ORM / Pydantic schemas |
| **P2** | `NotifyGate` + update all checkers / NotificationManager |
| **P3** | Repository: `get_watch_targets_query`, `group_to_tree`, and Group service loader criteria |
| **P4** | API: `/controls` endpoints + effective fields + global-state API |
| **P5** | Dashboard: EntityCard / AggregateRow toggles + dataService adaptation |
| **P6** | Admin: Entities / Groups tables and filters |
| **P7** | Documentation: new semantics for `enabled` / `is_enabled`, migration notes, and API changelog |

---

## 8. Summary of Design Principles

1. **`enabled` / `is_enabled`** = visibility + soft archive; they no longer mean “whether monitoring is enabled.”
2. **`check_enabled` / `notify_enabled`** = operational controls, symmetrical between Entity and Group.
3. **Group is an upper bound:** Group pause/mute overrides an Entity's preference to enable checks/notifications.
4. **Global is the highest-level override:** global notification disable overrides everything.
5. **Dashboard toggles** modify only Entity-level checks/notifications; archive and Group controls belong in Admin.
6. **Dedicated `/controls` endpoints** handle quick toggles and remain separate from full-field PATCH operations.
7. **Backward compatibility:** retain the `enabled` / `is_enabled` columns, migrate existing data, and document the semantic change in the API.

---

## 9. Open Items (confirm before implementation)

| Item | Recommendation |
|---|---|
| Allow toggles during Maintenance? | Display read-only state, consistent with global overrides |
| Uptime calculation while checks are paused | Count only existing history; no new blocks are generated while paused |
| `notifications.enabled` master switch | Add it to `settings.yaml`, alongside DND |
| Entity without a Group | Treat Group conditions as `true`; evaluate only Entity + global settings |

---

This is the **final proposal** from the discussion. Once confirmed, implementation can proceed from P1 through P7.
