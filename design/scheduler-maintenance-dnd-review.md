# Uptime Guard: Decoupling Checker Scheduling from Maintenance / DND Scheduling

## 1. Purpose

The current Uptime Guard implementation has an implicit coupling between checker execution times and Maintenance / DND schedules. As a result, the time boundaries of Maintenance, DND, Uptime, Availability, Status Segments, and Reports can be affected by the checker interval.

Goals:

- The checker interval determines only when probes execute.
- The Maintenance schedule determines when Maintenance starts and ends.
- The DND schedule determines when notifications are suppressed.
- The time boundaries of these two schedules are independent.
- Uptime / Availability / Reports use the exact schedule boundaries, rather than times inferred from the next checker trigger.

---

## 2. Main problem in the current implementation

The watcher's core flow is currently:

```text
ScheduleQueue
    ↓
pop_due_items()
    ↓
A checker becomes due
    ↓
is_in_period(MAINTENANCE)
is_in_period(DND)
    ↓
Watcher(...).check_target_items()
```

Core code:

```python
due_items = queue.pop_due_items(now=now)

if due_items:
    in_maintenance = is_in_period(Status.MAINTENANCE)
    in_dnd = is_in_period(Status.DND)

    await Watcher(
        in_dnd,
        in_maintenance,
    ).check_target_items(due_items)
```

In practice, this means:

```text
Checker trigger
      ↓
Only then are Maintenance / DND evaluated
```

Instead of:

```text
Maintenance / DND schedule
      ↓
Occurs independently
```

---

## 3. Observed behavior

### 3.1 Maintenance starts late

For example:

```text
Maintenance: 10:00 → 11:00
Checker interval: 60m
Last check: 09:30
Next check: 10:30
```

No checker is due at 10:00, so the system may not process Maintenance until 10:30.

Actual schedule:

```text
10:00 ───────── 11:00
       MAINTENANCE
```

The system may behave as if it were:

```text
10:30 ───────── 11:00
       MAINTENANCE
```

The maximum error approaches the checker interval.

### 3.2 Different intervals produce different Maintenance times

The same Maintenance schedule:

```text
10:00 → 11:00
```

But with:

```text
Target A = 30s
Target B = 5m
Target C = 1h
```

The actual boundaries may differ.

This means statistics for the same schedule depend on the checker interval, which is inappropriate for uptime/availability.

### 3.3 A gap appears between the last valid point before Maintenance and Maintenance itself

If the last checker ran well before Maintenance, and the Maintenance status is not written until the next checker runs, the chart may show a gap of approximately one checker interval.

This should not be fixed only in the chart layer. The chart is exposing inaccurate time boundaries in the underlying status/segment data.

---

## 4. Exact-boundary checks

The following case must be defined:

```text
Check = 10:00
Maintenance START = 10:00
```

If product semantics require the scheduled check at 10:00 to execute, it must not be skipped simply because Maintenance has started at that instant.

Recommended ordering:

```text
10:00 scheduled check
        ↓
    execute check
        ↓
10:00 Maintenance START
```

The ordering when Maintenance END and a check occur simultaneously must also be defined.

---

## 5. A check should evaluate schedule state using scheduled_at

For example:

```text
scheduled_at = 09:59
Maintenance START = 10:00
actual dispatch = 10:00:05
```

This check still belongs before Maintenance and should not be suppressed because the event loop was delayed.

Therefore, do not use only:

```python
is_in_period(now)
```

Consider using:

```python
is_in_period(check.scheduled_at)
```

Also distinguish:

```text
scheduled_at
actual_started_at
actual_completed_at
```

---

## 6. Corner cases that must be verified

### A. Basic boundaries

1. Check == Maintenance START → execute the check according to the defined semantics.
2. Check == Maintenance END → the check is not in Maintenance.
3. Check inside Maintenance → suppress it; do not generate failure/UNKNOWN.
4. Check immediately before Maintenance START → execute normally.
5. Check immediately after Maintenance END → execute normally.

### B. Overdue / delayed checks

6. scheduled_at is before Maintenance START, but actual dispatch is after START → still evaluate using scheduled_at.
7. scheduled_at is inside Maintenance → suppress.
8. Event-loop delay extends beyond Maintenance START → the transition uses the original schedule time, not the processing time.
9. A probe that has already started crosses Maintenance START → do not cancel it; complete it as the originally scheduled event.

### C. Maintenance itself

10. No checker is due at Maintenance START → the transition must still occur.
11. No checker is due at Maintenance END → the transition must still occur.
12. Checker interval = 1h, Maintenance = 10:00–10:30 → still produce the exact 10:00–10:30 interval.
13. Targets use different intervals → Maintenance boundaries remain identical.
14. Adjacent schedules, such as 09:00–10:00 and 10:00–11:00 → do not create a zero-length NORMAL gap.
15. Overlapping schedules, such as 10:00–11:00 and 10:30–12:00 → Maintenance remains active continuously from 10:00 to 12:00.

### D. DND

16. DND does not stop checkers.
17. DND and Maintenance are active simultaneously → their semantics remain independent.
18. Maintenance ends while DND remains active → checkers resume, while notifications remain suppressed.
19. DND and a check occur simultaneously → notification semantics must be deterministic.

### E. Target lifecycle

20. A target is added during Maintenance → it must not immediately run a probe.
21. A target's interval is changed during Maintenance → this must not create a large number of suppressed checks.
22. A target is deleted during Maintenance → future transitions must no longer affect that target.
23. After a schedule is edited, old pending transitions must be canceled or updated.
24. An active Maintenance window is extended → its original END must be updated.
25. An active Maintenance window is shortened → the new END must take effect accurately.

### F. Restart / recovery

26. The process restarts during Maintenance → restore the active Maintenance state immediately after startup.
27. The process restarts before Maintenance → future transitions must still be correct.
28. The process starts after Maintenance END → it must not re-enter Maintenance.
29. One event-loop delay crosses multiple transitions → reconcile all of them; do not miss state changes.

### G. Statistics / Reports

30. Maintenance boundaries must not depend on the checker interval.
31. Suppressed checks during Maintenance must not count as downtime.
32. Maintenance duration must not be counted as UNKNOWN/ABNORMAL.
33. No artificial gap should appear between the last valid point before Maintenance and Maintenance START.
34. Reports, status segments, uptime, and charts must use the same schedule boundaries.

### H. Failure detection

35. A real failure occurs during Maintenance, but no probe runs → do not fabricate the actual failure time.
36. Only the first probe after Maintenance END can determine the target's current state.
37. Distinguish the Maintenance boundary from the failure detection time.

---

## 7. Recommended architecture changes

### 7.1 Keep ScheduleQueue single-purpose

`ScheduleQueue` should continue to handle only:

```text
target
    ↓
next checker execution
```

Do not add Maintenance/DND logic to `ScheduleQueue`.

### 7.2 Add an independent Schedule Transition mechanism

Recommended architecture:

```text
                    Scheduler
                       │
          ┌────────────┴────────────┐
          │                         │
          ▼                         ▼
   Checker Schedule          Status Schedule
          │                         │
          ▼                         ▼
   next checker              next transition
          │                         │
          └────────────┬────────────┘
                       ▼
                  watcher loop
```

The watcher loop should consider all of:

```text
next checker
next schedule transition
next DB resync
```

Actual sleep deadline:

```python
sleep_until = min(
    next_checker,
    next_schedule_transition,
    next_resync,
)
```

This ensures that a long checker interval does not cause Maintenance transitions to be missed.

---

## 8. Recommended scheduler capabilities

Add the following to the scheduler service:

```python
get_schedule_state(target_id, at)
```

Returns the schedule state of a target at a specified time.

Also add:

```python
get_next_schedule_transition(target_id, at)
```

Returns:

```text
transition type
transition time
target/group
```

For example:

```text
{
    "status": "maintenance",
    "transition": "start",
    "at": "2026-09-19T10:00:00+08:00"
}
```

---

## 9. Recommended Watcher changes

Current:

```python
Watcher(
    in_dnd,
    in_maintenance,
)
```

This can cause an entire batch to share one state snapshot.

Recommended:

```python
Watcher().check_target_items(due_items)
```

Then evaluate schedule state separately for each target.

This also provides a foundation for future support such as:

```text
Target A → Maintenance
Target B → Normal
```

---

## 10. Use half-open intervals for Maintenance

Use one consistent definition:

```text
[start, end)
```

For example:

```text
10:00 <= t < 11:00
```

belongs to Maintenance.

Therefore:

```text
check at 10:00 → boundary semantics apply
check at 11:00 → no longer in Maintenance
```

This makes boundary behavior for START, END, and adjacent schedules easier to keep consistent.

---

## 11. Event ordering

Define deterministic ordering for events with the same timestamp.

Core rules:

```text
CHECK at T
    ↓
Maintenance START at T
```

And:

```text
Maintenance END at T
    ↓
CHECK at T
```

Therefore:

```text
Maintenance = [start, end)
```

DND is handled separately as a notification policy and must not stop checkers.

---

## 12. Schedule transitions must use schedule time

For example:

```text
scheduled transition = 10:00:00
actual processing = 10:00:04
```

When writing history/status segments, use:

```text
effective_at = 10:00:00
```

Not:

```text
effective_at = 10:00:04
```

Otherwise, event-loop delays will contaminate uptime/history data.

---

## 13. Process restart

The following must be supported:

```text
Maintenance:
22:00 → 05:00

Process restart:
01:30
```

Immediately after startup, restore:

```text
Maintenance active
```

Then wait for:

```text
05:00 END
```

If the process starts at 05:30, Maintenance has already ended.

Therefore, current schedule reconciliation must run during startup.

---

## 14. Final responsibility boundaries

| Function | Checker interval | Schedule |
|---|---|---|
| Probe execution | Yes | No |
| Probe frequency | Yes | No |
| Failure detection | Yes | No |
| Recovery detection | Yes | No |
| Maintenance START | No | Yes |
| Maintenance END | No | Yes |
| Maintenance duration | No | Yes |
| DND START | No | Yes |
| DND END | No | Yes |
| Notification suppression | No | DND |
| Uptime calculation | No | Schedule boundary |
| Availability calculation | No | Schedule boundary |
| Reports status segments | No | Schedule boundary |

---

## 15. Recommended implementation order

### Phase 1 — Define semantics

Confirm:

```text
Maintenance = [start, end)
DND = [start, end)
```

And define exact-boundary event ordering.

### Phase 2 — Schedule service

Add:

```text
current state
next transition
reconcile
```

Cover:

- overlapping schedules
- adjacent schedules
- schedule edits
- schedule deletion
- target deletion
- process restart

### Phase 3 — Watcher loop

Handle checker scheduling and schedule transitions as parallel concerns.

Sleep must consider:

```text
next checker
next schedule transition
next resync
```

### Phase 4 — Watcher

Remove the batch/global snapshot pattern:

```python
Watcher(in_dnd, in_maintenance)
```

### Phase 5 — Status / History / Stats

Maintenance segments must use:

```text
schedule.start
schedule.end
```

Not:

```text
first checker after start
last checker before end
```

### Phase 6 — Reports / Chart

Fix the chart last.

The chart should consume accurate status segments rather than infer Maintenance start/end itself.

---

## 16. Final acceptance criteria

After the refactor, at minimum:

1. Maintenance start/end are independent of the checker interval.
2. Targets with different intervals use the same Maintenance schedule and have identical boundaries.
3. A check whose scheduled_at equals Maintenance START executes according to the defined semantics.
4. A check whose scheduled_at equals Maintenance END is not in Maintenance.
5. Event-loop delays cannot change schedule effective_at.
6. Suppressed checks during Maintenance do not create downtime/UNKNOWN.
7. DND does not stop checkers.
8. The current schedule state is restored after a process restart.
9. Overlapping Maintenance schedules do not create an incorrect NORMAL gap.
10. Adjacent Maintenance schedules do not create a zero-length NORMAL gap.
11. Schedule edits cancel/update transitions that have not yet occurred.
12. Reports / status segments / charts use the same schedule boundaries.

---

## 17. Final objective

Ideal model:

```text
                    Time Scheduler
                         │
              ┌──────────┴──────────┐
              │                     │
        Checker Schedule       Status Schedule
              │                     │
        next_run_at           next_transition
              │                     │
              └──────────┬──────────┘
                         │
                    Watcher Loop
                         │
              ┌──────────┴──────────┐
              │                     │
          Run Check            Apply Transition
              │                     │
              ▼                     ▼
          Probe Result        Maintenance/DND
              │                     │
              └──────────┬──────────┘
                         ▼
                  Status / History
                         │
                         ▼
                 Stats / Reports
```

Core principle:

> **Schedules determine when status changes; checkers determine when targets are probed.**

The checker interval must not change Maintenance duration, Maintenance boundaries, or uptime/availability calculation semantics.
