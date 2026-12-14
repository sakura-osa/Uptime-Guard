# Design: Notification Event Log, Delivery Decoupling & Flood-Control Improvements

**Status:** Final  
**Supersedes:** original v1 design (see git history) and `DESIGN_..._v2.md`  
**Based on:** current tree (Alembic head `c4e9a27b51d8`), `apprise>=1.12`  
**Companion files:**
- `REVIEW_notification_persistence_and_flood_control_v1.md` — measured findings that drove every change
- `notification_flood_reference.py` + `test_notification_flood_reference.py` — pure, tested reference for the delicate pieces (copy into production modules)
- `DESIGN_notification_persistence_and_flood_control_v2.md` — detailed intermediate version (kept for history)

---

## 0. What changed from v1 (summary)

| Area | v1 problem | Final resolution |
|------|------------|------------------|
| Rate limit | Applied *after* entity budget → silent entities + spurious recoveries | Gate *before* budget; token taken only on real send |
| Volume | One row per decision → ~720 rows/entity/day of outage | Deliveries = 1 row each; suppressions coalesced per (incident, type, reason) |
| Alert state | `/var/tmp` + `exec()` + non-atomic + private loaders in 2 checkers | Durable root (`ALERT_STATE_ROOT`), JSON, atomic `os.replace`, single loader/saver |
| Persistence point | Ambiguous; suppressions never reached manager | Watcher is the single recording point; `notify()` returns `DeliveryResult` |
| Blocking | Sync Apprise inside probe slot + event loop | `async_notify` + timeout + bounded dispatcher queue (slot released first) |
| Incident ID | Allocated only on first *announced* alert | Allocated on first failure of the outage; recovery decision always recorded |
| FK / history | `ON DELETE CASCADE` erased history | `SET NULL` + name snapshot |
| Channels | `channel_ids` not obtainable | Resolved notification name + channel count |
| Write pattern | pending → update | Single write after the attempt |
| Auth | Assumed operator/admin roles | Existing `require_admin_if_configured` |
| Cleanup | Cron-style | Interval loop, write-lock aware |
| Settings | Top-level `notifications.*` | `checkers.notifications.*` + `checkers.min_consecutive_failures` |
| API | DELETE body + offset paging | `POST .../delete` + keyset paging |
| Legacy Bark | "Instrument or retire" | Delete (no callers) |

Defaults preserve today’s behaviour bit-for-bit (proved by 3 000 × 60-step randomized equivalence test in the reference).

---

## 1. Goals

1. Record every notification that was **sent or failed**, and every **reason a notification was not sent**, in the database, bounded in volume.
2. Operators can list / filter / open an incident timeline / delete (manual) and rely on scheduled retention.
3. Improve flood control in place: consecutive-failure threshold, global rate gate, incident identity. Defaults = identical to today.
4. Stop notification delivery from blocking probes and the event loop.
5. Make alert state durable across container recreation.

**Non-goals (this phase):** multi-replica shared alert state, Alertmanager-style routing, ack/snooze, group aggregation, delivery retries, per-channel results.

---

## 2. Key decisions

- **D1** Watcher is the single recording point (`AlertDecision` / `RecoveryDecision` + `DeliveryResult`).
- **D2** `register_failure` / `register_recovery` stay as thin bool wrappers; new `decide_*` return structured decisions.
- **D3** Coalescing for suppressions; one row per delivery.
- **D4** `incident_id` (UUIDv4) allocated on fail_count 0→1; cleared after recovery decision is recorded.
- **D5** Rate limit is a gate (`reason = rate_limited`); default off.
- **D6** File-based alert state → JSON, atomic, configurable durable root.
- **D7** Bounded dispatcher + `async_notify` + timeout; probe slot released before delivery.
- **D8** Best-effort event writer; never blocks delivery.
- **D9** Settings under `checkers.*` / `checkers.notifications.*`.
- **D10** Reads open; destructive ops use `require_admin_if_configured`.
- **D11** `entity_id ON DELETE SET NULL` + name snapshots.
- **D12** Delete legacy Bark helper.

---

## 3. Architecture (final)

```text
Watcher._check_target_safe                         (probe slot only for the check)
  checker.run()
    ├─ probe
    ├─ load alert state (JSON)
    ├─ on_failure()  → decide_failure()  → AlertDecision      → checker.last_decision
    ├─ on_success()  → decide_recovery() → RecoveryDecision   → checker.last_recovery
    └─ save alert state (only if changed)
  ──── probe slot released ────
  recorder.observe(...)
      ├─ suppression  → SuppressionCoalescer → write ops
      └─ send decision → dispatcher.submit(job)
                           notify() → render → async_notify(timeout) → DeliveryResult
                           recorder.record_delivery(...) → write op
  event writer task (single, batched) → notification_event
```

Failure isolation: recorder/writer never raise into the watcher.

---

## 4. PR0 — Alert state hardening (no schema change)

### Problems fixed
- `/var/tmp` not on a volume → counters reset on every container recreate
- three `exec()` loaders (security + fragility)
- non-atomic writes
- two checkers (`http.py`, `http_proxy.py`) with private loader/saver
- 15 hard-coded `STATE_DIR`s
- no GC of orphaned state files

### Format
```json
{"v": 1, "fail_count": 3, "alert_count": 1, "last_alert": 1700000000,
 "incident_id": "…", "incident_started_at": 1699999880}
```

- Reader: `{` → `json.loads`; otherwise strict legacy three-line parser (regex only). **No `exec` / `eval`.**
- Writer: `*.state.tmp` + `os.replace`. Write only when state actually changed.
- Single `load_state` / `save_state` in `alert_state.py`; private methods deleted from the two checkers.

### Location
- Env `ALERT_STATE_ROOT` (default `/var/tmp` for zero-change deploy).
- Compose: mount `${ALERT_STATE_DIR:-./backend/state}:/data/alert-state` and set `ALERT_STATE_ROOT=/data/alert-state`.
- Helper `alert_state_root()`; each checker’s `STATE_DIR` becomes `alert_state_root() / "<name>"`.

### GC
Task every 24 h (min 1 h): delete `entity_<id>.state` when entity no longer exists, or file mtime > 30 d and `fail_count == 0`. Honour write lock. Never touch young name-keyed legacy files.

### Also in PR0
- `AppriseNotifier.send` → `await asyncio.wait_for(self._app.async_notify(...), timeout)`.
- Delete `services/notification.py` (Bark) and the two commented imports.

**Acceptance:** existing tests pass; legacy three-line files migrate to JSON on next write; corrupt/`exec` payload is treated as fresh state; crash mid-write leaves old or new file, never partial; `grep -rn 'exec(' backend/app` finds no state loaders.

---

## 5. Decision model (PR2)

Copy the dataclasses + pure functions from the reference into `app/checks/alert_state.py`.

`decide_failure` order (budget never spent on gates or below threshold):

1. gate_reason → `gate:<r>`
2. fail_count < min_consecutive → `below_threshold`
3. alert_count ≥ max_alert → `max_alert`
4. no intervals → `no_intervals`
5. gap not elapsed → `reopen_hold` | `interval_wait`
6. else → spend budget, `sent`

`min_consecutive_failures = 1` (default) is a pure no-op.

`decide_recovery` keeps the “announce only if alert_count > 0” rule and always records the decision so the incident can be closed even when no message is sent.

Rate gate (`TokenBucket`) is evaluated with the other gates; token is taken only when the job is accepted by the dispatcher.

---

## Implementation order

| PR | Scope |
|----|--------|
| **PR0** | Alert-state hardening + async Apprise + delete Bark |
| PR1 | Alembic migration + `notification_event` model |
| PR2 | `decide_*` + incident_id + min_consecutive + rate gate |
| PR3 | Recorder + coalescer + dispatcher + writer |
| PR4 | Read/delete API + cleanup job |
| PR5 | Frontend Notification Events page + settings |

Defaults keep current behaviour; new knobs are opt-in.

For the full table schema, coalescer details, settings keys, API shapes and retention job, see the companion v2 document and the reference implementation. Those remain authoritative for the pure logic that must not regress.
