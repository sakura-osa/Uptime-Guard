# Status & Color System
## Improvement & Implementation Report

**Source reviewed:** `src.zip`  
**Scope:** Status semantics, current-state resolution, status-bar colors, uptime/health semantics, control-state presentation, group aggregation

---

# 1. Executive Summary

The current implementation already has a mostly coherent status model.

The following parts should be preserved:

- `STATUS` numeric definitions
- `ABNORMAL = 0`
- `NORMAL = 1`
- `MAINTENANCE = 2`
- `DND = 3`
- `CHANGE_DETECTED = 4`
- `PAUSED = 5`
- `MUTED = 6`
- `UNKNOWN = 7`
- Uptime being independent from current state
- `CHANGE_DETECTED` being distinct from `ABNORMAL`
- `MAINTENANCE` being neutral/non-failure
- `UNKNOWN` being excluded from uptime/health where currently defined
- `STATUS_PRIORITY` being independent from visual severity

However, three implementation problems remain.

## Finding A — Status Dot mixes monitoring state and control state

`getStatusDot()` currently maps:

```text
MUTED → yellow
DND   → yellow
```

This means a control state can replace the visual representation of the current monitoring state.

This violates the intended model:

```text
Status Dot → Current Monitoring State
Control Icon → Notification / Operational State
```

This is the most important issue.

---

## Finding B — Group Status Dot has incomplete control-state semantics

`getGroupStatusDot()` only explicitly recognizes:

```text
ABNORMAL
CHANGE_DETECTED
MAINTENANCE
NORMAL
```

`PAUSED`, `MUTED`, `DND`, and `UNKNOWN` fall through to gray.

This creates inconsistent group behavior.

For example:

```text
Entity A: NORMAL
Entity B: MUTED
```

produces:

```text
GREEN
```

which is acceptable if the dot represents monitoring state.

But:

```text
Entity A: MUTED
Entity B: DND
```

produces:

```text
GRAY
```

without explicitly communicating why.

The implementation should instead intentionally define control-state handling rather than allowing it to emerge from the fallback branch.

---

## Finding C — MUTED / DND visually compete with CHANGE_DETECTED

Current colors include:

```text
CHANGE_DETECTED → warning / yellow
DND             → warning / yellow
MUTED           → warning / yellow, lower opacity
```

This creates a visual collision.

The semantic difference is:

```text
CHANGE_DETECTED
    = monitoring event requiring attention

MUTED
    = notification suppression

DND
    = notification policy suppression
```

These should not share the same primary visual meaning.

The recommended change is therefore:

```text
CHANGE_DETECTED → Yellow
MUTED           → subdued / neutral
DND             → subdued / neutral
```

The exact neutral styling should use the existing DaisyUI theme.

---

# 2. Step 1 — Current-State Resolution Review

## 2.1 Entity Status Dot

Current implementation:

```text
getStatusDot(blocks)
    ↓
latest block
    ↓
latest.status
    ↓
color
```

This is conceptually correct.

The problem is the mapping of control states.

Current mapping is effectively:

```text
NORMAL           → Green
ABNORMAL         → Red
MAINTENANCE      → Blue
CHANGE_DETECTED  → Yellow
PAUSED           → Neutral
MUTED            → Yellow
DND              → Yellow
UNKNOWN          → Neutral
```

The first five monitoring states are appropriate.

The problem is:

```text
MUTED → Yellow
DND   → Yellow
```

because the dot is now answering two questions:

```text
What is the monitoring state?
What is the notification state?
```

That violates the established UI model.

---

# 3. Recommended Entity Dot Model

The status dot should have one responsibility:

> Represent the latest meaningful monitoring state.

Canonical mapping:

```text
NORMAL
    → green

ABNORMAL
    → red

CHANGE_DETECTED
    → yellow

MAINTENANCE
    → blue

UNKNOWN
    → gray
```

For control states:

```text
MUTED
DND
```

the dot should not automatically become yellow.

---

# 4. The Critical Question: Does MUTED/DND Replace the Underlying Monitoring State?

This is the most important implementation investigation.

There are two possible data models.

## Model A — MUTED/DND are actual status blocks

Example:

```text
10:00 NORMAL
10:01 NORMAL
10:02 MUTED
10:03 MUTED
```

In this model the frontend has no underlying monitoring status after 10:02.

The status history itself has been transformed into a control-state history.

---

## Model B — Monitoring state and notification state are separate

Example:

```text
Monitoring state: ABNORMAL
Notification state: MUTED
```

The underlying monitoring result remains:

```text
ABNORMAL
```

while mute is an independent property.

This model is preferable for the intended product semantics.

---

# 5. Frontend Investigation Result

The current frontend clearly contains **two independent concepts**:

### Control state

`displayControls.js` determines:

```text
isDndActive()
isDndExempt()
isDndSuppressed()
isDisplayMuted()
```

and control rendering uses those values.

### Monitoring state

The status dot reads:

```text
block.status
```

directly from the status blocks.

Therefore the frontend architecture currently allows the two concepts to be separate.

However, the status block itself can still contain:

```text
MUTED
DND
PAUSED
```

so the frontend cannot yet prove whether the backend is storing:

```text
actual monitoring state
```

or:

```text
effective display/control state
```

for those intervals.

---

# 6. Step 2 — Backend Status Transformation Investigation

## Result

The supplied `src.zip` contains the frontend application.

It does not contain the backend `app/` implementation responsible for generating the status blocks.

Therefore the final backend transformation cannot be conclusively verified from this archive alone.

The frontend API layer confirms that status blocks are received from the backend and subsequently normalized/processed, but the actual source of:

```text
status = MUTED
status = DND
status = PAUSED
```

is outside the supplied source tree.

This is an important boundary.

We should **not invent a frontend workaround** before determining what the backend means by these statuses.

---

# 7. Required Backend Investigation

The following backend path should be inspected before changing the data model:

```text
checker execution
      ↓
raw monitoring result
      ↓
status assignment
      ↓
mute / DND / pause handling
      ↓
history record
      ↓
status aggregation
      ↓
status blocks API
      ↓
frontend
```

Specifically search the backend for:

```text
STATUS.MUTED
STATUS.DND
STATUS.PAUSED
STATUS.CHANGE_DETECTED
```

and for code that constructs status records.

The key question for every occurrence is:

> Is this status describing the monitored target, or is it describing an operational override?

---

# 8. Backend Decision Rule

The preferred architecture is:

```text
Monitoring State
    NORMAL
    ABNORMAL
    CHANGE_DETECTED
    MAINTENANCE
    UNKNOWN

Operational State
    MUTED
    DND
    PAUSED
```

If the backend already maintains this separation, the frontend should use the underlying monitoring state for the dot.

If the backend currently converts:

```text
ABNORMAL + MUTED
```

into:

```text
MUTED
```

then the status data model should eventually be improved.

That is a data-model improvement, not merely a CSS change.

---

# 9. Step 3 — Status Bar Color Review

Current `STATUS_CONFIG` is mostly correct.

Current semantic mapping:

```text
NORMAL          → success / green
ABNORMAL        → error / red
MAINTENANCE     → info / blue
CHANGE_DETECTED → warning / yellow
PAUSED          → neutral
UNKNOWN         → neutral
MUTED           → warning / subdued yellow
DND             → warning / yellow
```

The monitoring states are coherent.

The only clear conflict is:

```text
DND
MUTED
CHANGE_DETECTED
```

sharing the warning/yellow family.

---

# 10. Recommended Status Bar Colors

The status bar should retain the following:

```text
NORMAL
    bg-success

ABNORMAL
    bg-error

CHANGE_DETECTED
    bg-warning

MAINTENANCE
    bg-info

UNKNOWN
    bg-base-content/20
```

For control states:

```text
PAUSED
    bg-base-content/40

MUTED
    subdued neutral

DND
    subdued neutral
```

The exact opacity can differ between `MUTED` and `DND` if useful, but neither should visually compete with `CHANGE_DETECTED`.

---

# 11. Why Status Bar Should Still Represent MUTED/DND

It may be tempting to remove `MUTED` and `DND` from the status bar entirely.

That is not recommended yet.

The status bar is a historical timeline.

If the system records:

```text
NORMAL
MUTED
NORMAL
```

then there is potentially useful historical information:

> Notifications were muted during this interval.

Therefore the status bar may preserve those states.

The change should be:

```text
preserve the event
```

while reducing its visual semantic weight.

---

# 12. Step 3 — STATUS_PRIORITY Review

`STATUS_PRIORITY` should **not** be changed as part of this improvement.

Current ordering:

```text
CHANGE_DETECTED
ABNORMAL
MAINTENANCE
PAUSED
MUTED
DND
```

The codebase also contains matching merge/compression priority logic.

This priority is used to decide which status survives when multiple statuses compete for a compressed visual block.

That is different from:

```text
health severity
visual color
current-state priority
```

Therefore:

```text
STATUS_PRIORITY ≠ COLOR_PRIORITY
STATUS_PRIORITY ≠ HEALTH_PRIORITY
```

Changing it to make the UI "look right" would introduce a separate bug.

**Decision: Keep it unchanged.**

---

# 13. Step 4 — Control-State Styling

Control icons are already the correct place to communicate:

```text
Muted
DND
Paused
```

Therefore the improvement should reinforce, rather than duplicate, that role.

Recommended visual hierarchy:

```text
Monitoring state
    HIGH emphasis

Control state
    SECONDARY emphasis
```

Example:

```text
● RED    🔇
```

should clearly communicate:

```text
Current monitoring state = abnormal
Notifications = muted
```

rather than:

```text
● YELLOW
```

which loses the abnormal information.

---

# 14. Uptime Review

No change is required.

Current uptime logic uses:

```text
UPTIME_STATUS_INCLUDED
UPTIME_STATUS_SUCCESS
```

and currently includes:

```text
NORMAL
ABNORMAL
```

while excluding:

```text
MUTED
CHANGE_DETECTED
```

from the uptime calculation.

This is consistent with the intended historical-availability model.

Most importantly:

```text
Uptime ≠ Current State
```

must remain true.

---

# 15. Health Review

The Health implementation also intentionally differs from uptime.

Current logic treats:

```text
NORMAL
MUTED
CHANGE_DETECTED
```

as Health-positive states, while:

```text
UNKNOWN
MAINTENANCE
PAUSED
DND
```

are excluded.

This is a valid separate business rule.

In particular:

```text
CHANGE_DETECTED
```

being:

```text
yellow visually
healthy logically
```

is not a contradiction.

Yellow means:

> attention / noteworthy

not:

> failure

This distinction should be preserved.

---

# 16. Important Existing Consistency

The current code already contains a useful separation:

```text
ABNORMAL_STATUSES
```

contains only:

```text
ABNORMAL
```

Therefore:

```text
CHANGE_DETECTED ≠ ABNORMAL
```

This is correct.

The implementation should not simplify the system by treating all yellow states as abnormal.

---

# 17. Step 5 — Combination Matrix

The most important combinations are:

| Monitoring | Control | Dot | Control UI | Interpretation |
|---|---|---|---|---|
| NORMAL | None | Green | Normal | Normal |
| ABNORMAL | None | Red | Normal | Failure |
| CHANGE_DETECTED | None | Yellow | Normal | Attention |
| MAINTENANCE | None | Blue | Normal | Maintenance |
| UNKNOWN | None | Gray | Normal | Unknown |
| NORMAL | MUTED | Green | Muted | Normal, notifications muted |
| ABNORMAL | MUTED | Red | Muted | Abnormal, notifications muted |
| NORMAL | DND | Green | DND | Normal, notifications suppressed |
| ABNORMAL | DND | Red | DND | Abnormal, notifications suppressed |
| PAUSED | None | Gray | Paused | Monitoring suspended |

This matrix is the target semantic model.

---

# 18. What Must Not Happen

The following combinations should be avoided.

## Bad

```text
ABNORMAL + MUTED
    → Yellow
```

Reason:

The control state has hidden the monitoring failure.

---

## Bad

```text
ABNORMAL + DND
    → Yellow
```

Reason:

DND is not a monitoring warning.

---

## Bad

```text
CHANGE_DETECTED
    → same visual treatment as MUTED
```

Reason:

These represent unrelated concepts.

---

# 19. Group Status Dot

The current implementation needs improvement.

The group dot should aggregate only **monitoring states**.

Recommended precedence:

```text
ABNORMAL
    ↓
CHANGE_DETECTED
    ↓
MAINTENANCE
    ↓
NORMAL
    ↓
UNKNOWN / neutral
```

Control states should not override this aggregation.

---

# 20. Group Examples

### Example 1

```text
A = NORMAL
B = NORMAL
```

Result:

```text
GREEN
```

---

### Example 2

```text
A = NORMAL
B = ABNORMAL
```

Result:

```text
RED
```

---

### Example 3

```text
A = NORMAL
B = CHANGE_DETECTED
```

Result:

```text
YELLOW
```

---

### Example 4

```text
A = NORMAL
B = MUTED
```

Result:

```text
GREEN
```

The mute state remains visible through controls.

---

### Example 5

```text
A = ABNORMAL
B = MUTED
```

Result:

```text
RED
```

The abnormal state must not be hidden.

---

### Example 6

```text
A = MUTED
B = DND
```

There is no active monitoring-state signal.

Result:

```text
GRAY
```

but this should be intentional rather than an accidental fallback.

---

# 21. Recommended Implementation Architecture

The cleanest implementation is to introduce a conceptual distinction:

```text
Monitoring Status
```

versus:

```text
Operational Control State
```

The existing numeric `STATUS` enum does not necessarily need to be split immediately.

Instead, the frontend can initially introduce semantic helpers.

For example:

```text
isMonitoringStatus(status)
isControlStatus(status)
```

or:

```text
MONITORING_STATUSES
CONTROL_STATUSES
```

This makes the semantic boundary explicit.

---

# 22. Recommended Constants Improvement

`constants.js` should eventually expose:

```text
MONITORING_STATUSES
CONTROL_STATUSES
```

Conceptually:

```text
MONITORING_STATUSES = {
    NORMAL,
    ABNORMAL,
    MAINTENANCE,
    CHANGE_DETECTED,
    UNKNOWN
}

CONTROL_STATUSES = {
    PAUSED,
    MUTED,
    DND
}
```

This does not require changing the numeric status IDs.

The existing IDs should remain stable.

---

# 23. Recommended Color Definition

Colors should ideally also have a single semantic source.

Instead of independently deciding colors in:

```text
dataService.js
StatusBar.js
EntityCard.js
GroupHeader.js
AggregateRow.js
```

the long-term architecture should centralize the semantic color mapping.

For example:

```text
STATUS_VISUAL
```

could define:

```text
NORMAL
ABNORMAL
CHANGE_DETECTED
MAINTENANCE
PAUSED
MUTED
DND
UNKNOWN
```

Then individual components can select the appropriate representation.

However, this should be done carefully.

The current components use different visual mechanisms:

```text
Status Dot
Status Bar
Uptime Badge
Control Icon
```

They should not necessarily share identical CSS classes.

They should share **semantic meaning**, not necessarily exact CSS.

---

# 24. Recommended Separation of Semantic Color and Component Styling

Do not create:

```text
STATUS.NORMAL = "bg-green-500"
```

as the only source of truth.

Instead, think in terms of:

```text
NORMAL
    semanticColor = success
```

and let components decide:

```text
status dot → green dot + ring
status bar → success background
badge      → badge-success
```

This preserves component-specific styling while avoiding semantic drift.

---

# 25. Implementation Scope

The recommended implementation should be deliberately small.

## Phase 1 — Required

### 1. Fix entity current-state semantics

Review/change:

```text
getStatusDot()
```

so that:

```text
MUTED
DND
```

do not automatically turn the monitoring dot yellow.

This depends on confirming how the backend represents these states.

---

### 2. Fix group current-state semantics

Review/change:

```text
getGroupStatusDot()
```

so it intentionally aggregates monitoring states.

Control states must not override:

```text
ABNORMAL
CHANGE_DETECTED
MAINTENANCE
NORMAL
```

---

### 3. Separate control-state colors

Change:

```text
MUTED
DND
```

from warning/yellow to subdued neutral styling.

Keep:

```text
CHANGE_DETECTED → warning/yellow
```

---

## Phase 2 — Recommended

Add semantic sets:

```text
MONITORING_STATUSES
CONTROL_STATUSES
```

to `constants.js`.

This makes future code easier to reason about.

---

## Phase 3 — Optional Refactoring

Centralize semantic visual definitions.

Potential future structure:

```text
statusVisuals.js
```

or:

```text
STATUS_VISUAL
```

But this is not required for the immediate fix.

---

# 26. What Should NOT Be Changed

The following should remain unchanged unless a separate business requirement is introduced.

### Status IDs

```text
ABNORMAL = 0
NORMAL = 1
MAINTENANCE = 2
DND = 3
CHANGE_DETECTED = 4
PAUSED = 5
MUTED = 6
UNKNOWN = 7
```

### Uptime definition

Do not change simply because the status colors change.

### Health definition

Do not make Health derive from the status-dot color.

### STATUS_PRIORITY

Do not change it for visual reasons.

### CHANGE_DETECTED semantics

Do not turn it into `ABNORMAL`.

### 40% uptime + green dot

Do not change this behavior.

It is intentional and semantically correct.

---

# 27. Recommended Final Visual System

The final visual vocabulary should be:

```text
GREEN
    Normal / healthy monitoring state

RED
    Actual monitoring failure

YELLOW
    Monitoring attention / change detected

BLUE
    Intentional maintenance

GRAY
    Unknown / paused / neutral

SUBDUED NEUTRAL
    Muted / DND / notification suppression
```

This produces a much cleaner semantic hierarchy.

---

# 28. Final Architecture

The intended relationship is:

```text
                    ENTITY
                       │
          ┌────────────┼────────────┐
          │            │            │
          ▼            ▼            ▼
      MONITORING    HISTORICAL    CONTROL
         STATE       STATE         STATE
          │            │            │
          ▼            ▼            ▼
     Status Dot     Status Bar   Control Icons
          │            │            │
          │            │            ├── Muted
          │            │            ├── DND
          │            │            └── Paused
          │            │
          ▼            ▼
       Current       Historical
       condition     behavior

                       +
                       │
                       ▼
                   Uptime %
                       │
                       ▼
             Historical availability
```

---

# 29. Final Implementation Decision

## Approved

### Status semantics

Keep the existing status IDs.

Add an explicit conceptual distinction between:

```text
Monitoring Status
```

and:

```text
Control Status
```

---

### Status Dot

Change toward:

```text
NORMAL          → Green
ABNORMAL        → Red
CHANGE_DETECTED → Yellow
MAINTENANCE     → Blue
UNKNOWN         → Gray
```

`MUTED` and `DND` should not hide the underlying monitoring state.

---

### Group Status Dot

Aggregate monitoring states only.

Recommended precedence:

```text
ABNORMAL
CHANGE_DETECTED
MAINTENANCE
NORMAL
UNKNOWN / neutral
```

---

### Status Bar

Keep:

```text
NORMAL          → Green
ABNORMAL        → Red
CHANGE_DETECTED → Yellow
MAINTENANCE     → Blue
PAUSED          → Gray
UNKNOWN         → Gray
```

Change:

```text
MUTED
DND
```

to subdued neutral styling.

---

### Uptime

No change.

---

### Health

No change.

---

### STATUS_PRIORITY

No change.

---

# 30. Remaining Investigation Before Code Modification

There is exactly one unresolved architectural question:

> **Does the backend replace the actual monitoring status with MUTED/DND, or are those states recorded independently?**

The supplied frontend source cannot conclusively answer this because the backend status-generation code is not included in `src.zip`.

Therefore the correct next implementation step is:

```text
Inspect backend status-generation / history / aggregation code
                    ↓
Determine meaning of MUTED/DND blocks
                    ↓
If underlying monitoring state exists:
    fix frontend current-state resolution

If underlying state is lost:
    improve backend status model first
```

This prevents implementing a frontend workaround that merely hides an underlying data-model problem.

---

# 31. Overall Assessment

| Area | Current State | Decision |
|---|---|---|
| Status IDs | Good | Keep |
| Status labels | Good | Keep |
| Monitoring/control distinction | Implicit | Make explicit |
| Entity status dot | Semantic conflict | Fix |
| Group status dot | Incomplete | Fix |
| Status bar monitoring colors | Good | Keep |
| MUTED/DND status-bar colors | Conflict | Subdue |
| CHANGE_DETECTED | Correct | Keep yellow |
| Uptime | Correctly independent | Keep |
| Health | Separate and intentional | Keep |
| STATUS_PRIORITY | Correctly separate | Keep |
| Control icons | Correct conceptual role | Keep |
| 40% uptime + green dot | Correct | Keep |

## Final recommendation

This should be implemented as a **targeted semantic correction**, not a visual redesign.

The highest-priority change is:

```text
Do not allow MUTED / DND to visually replace the actual monitoring state.
```

The second is:

```text
Reserve yellow for monitoring attention, primarily CHANGE_DETECTED.
```

The third is:

```text
Make group status aggregation follow the same monitoring-state semantics.
```

Everything else in the current system should remain stable unless the backend investigation proves that the underlying status model itself needs to change.