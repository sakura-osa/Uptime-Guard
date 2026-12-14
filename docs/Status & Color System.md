# Status & Color System

## 1. Purpose

This document defines the semantic model and visual representation of entity states in the dashboard.

The primary goal is to keep the following concepts strictly separated:

1. **Current State** — what is happening to the entity now.
2. **Historical Availability** — how available the entity has been over the measured period.
3. **Historical State Timeline** — how the entity's state changed over time.
4. **Operational / Control State** — whether notifications or monitoring behavior are modified.

These concepts must not be represented as interchangeable visual signals.

---

# 2. Core Principle

The dashboard uses three independent dimensions:

| UI Element | Meaning | Time Scope |
|---|---|---|
| Status Dot | Current monitoring state | Now |
| Uptime % | Historical availability | Measurement period |
| Status Bar | Historical state timeline | Measurement period |
| Control Icons | Operational/control state | Now |

Therefore:

> **A status dot must not be interpreted as an uptime indicator.**

For example:

- Uptime: `40%`
- Current state: `NORMAL`

is a valid and meaningful combination.

It means:

> The entity has historically experienced poor availability, but is currently normal.

The two values answer different questions and must remain visually independent.

---

# 3. Status Model

The canonical status definitions are:

| Status | Value | Category | Semantic Meaning |
|---|---:|---|---|
| `ABNORMAL` | `0` | Monitoring | The monitored target is currently abnormal/unhealthy |
| `NORMAL` | `1` | Monitoring | The monitored target is currently normal |
| `MAINTENANCE` | `2` | Monitoring | The target is intentionally under maintenance |
| `DND` | `3` | Control | Notifications are suppressed by Do Not Disturb |
| `CHANGE_DETECTED` | `4` | Monitoring | A monitored change has been detected |
| `PAUSED` | `5` | Control | Monitoring is intentionally paused |
| `MUTED` | `6` | Control | Notifications are intentionally muted |
| `UNKNOWN` | `7` | Monitoring | The current state cannot be determined |

The important distinction is between:

### Monitoring states

```text
NORMAL
ABNORMAL
CHANGE_DETECTED
MAINTENANCE
UNKNOWN
```

These describe the state or condition of the monitored target.

### Control states

```text
MUTED
DND
PAUSED
```

These describe how monitoring/notification behavior is being controlled.

This distinction is fundamental to the visual system.

---

# 4. Visual Hierarchy

The visual system follows this hierarchy:

```text
Current monitoring condition
        ↓
    Status Dot
        ↓
Historical availability
        ↓
     Uptime %
        ↓
Historical state changes
        ↓
    Status Bar

Operational controls
        ↓
 Control Icons
```

A control state should not unnecessarily replace a monitoring state.

For example:

```text
Actual monitoring state: ABNORMAL
Notification state: MUTED
```

The user should still be able to understand that the target is abnormal.

`MUTED` answers:

> "Will I be notified?"

`ABNORMAL` answers:

> "Is the target healthy?"

These are different questions.

---

# 5. Canonical Color Semantics

The primary monitoring states use the following semantic colors:

| Status | Color | Semantic |
|---|---|---|
| `NORMAL` | Green | Healthy / operational |
| `ABNORMAL` | Red | Failure / unhealthy |
| `CHANGE_DETECTED` | Yellow | Attention / state change |
| `MAINTENANCE` | Blue | Intentional maintenance |
| `UNKNOWN` | Gray | Unknown / unavailable information |

This is the canonical monitoring-state palette.

## 5.1 NORMAL

**Color:** Green

Meaning:

> The monitored target is currently operating normally.

Green represents positive operational health.

Used for:

- Current-state dot
- Status bar
- Uptime badge when uptime is high

---

## 5.2 ABNORMAL

**Color:** Red

Meaning:

> The monitored target is currently abnormal or unhealthy.

Red represents an actual monitoring failure.

Used for:

- Current-state dot
- Status bar
- Uptime badge when historical availability is low

Red must remain visually dominant because it represents an actual failure condition.

---

## 5.3 CHANGE_DETECTED

**Color:** Yellow

Meaning:

> A meaningful monitored change has been detected.

Yellow represents:

> **Attention required, but not necessarily failure.**

`CHANGE_DETECTED` is therefore intentionally different from `ABNORMAL`.

It may be considered healthy by the dashboard's Health calculation while still being visually highlighted.

This is not a contradiction:

```text
Health     → Is the entity considered healthy?
Status     → Is there something noteworthy happening?
```

Therefore yellow does not necessarily mean unhealthy.

---

## 5.4 MAINTENANCE

**Color:** Blue

Meaning:

> The entity is intentionally under maintenance.

Blue represents an intentional operational condition rather than failure.

It should not visually compete with red.

---

## 5.5 UNKNOWN

**Color:** Gray

Meaning:

> The system cannot determine the current monitoring state.

Gray represents absence of reliable state information.

It should not imply either success or failure.

---

# 6. Control-State Visual Semantics

`MUTED`, `DND`, and `PAUSED` are operational states rather than ordinary monitoring results.

They therefore require special treatment.

## 6.1 MUTED

`MUTED` means:

> The user has intentionally disabled notifications.

It does **not** mean:

> The monitored target is unhealthy.

Therefore `MUTED` should not be allowed to visually override an actual monitoring condition when the two pieces of information are independently available.

The primary indication of muted state should be the **control icon**, not the primary monitoring status dot.

---

## 6.2 DND

`DND` means:

> Notifications are currently suppressed by the active Do Not Disturb policy.

It is therefore a notification-policy state rather than a monitoring-health state.

DND should primarily be communicated through:

- Control state
- Disabled/locked notification control where applicable
- Appropriate secondary visual indication

DND should not be interpreted as:

```text
DND = warning
DND = unhealthy
DND = normal
```

It means:

> Notification behavior is currently suppressed.

---

## 6.3 PAUSED

`PAUSED` means:

> Monitoring has intentionally been stopped or suspended.

Because monitoring is not currently producing a normal monitoring result, a neutral/gray visual representation is appropriate.

Unlike `MUTED` and `DND`, pausing monitoring can legitimately affect whether a current monitoring state exists.

---

# 7. Yellow Must Have One Clear Meaning

The current implementation uses yellow for:

```text
CHANGE_DETECTED
DND
MUTED
```

This creates a potential visual conflict.

`CHANGE_DETECTED` means:

> The monitored target has produced an important state change.

`MUTED` means:

> Notification behavior has been disabled.

`DND` means:

> Notification behavior is temporarily suppressed.

These are fundamentally different concepts.

Therefore the long-term visual system should avoid making all three states look equivalent.

The preferred direction is:

```text
Monitoring warning
    CHANGE_DETECTED
        ↓
      Yellow

Control suppression
    MUTED / DND
        ↓
 Neutral / subdued control-state styling
```

The exact replacement color for `MUTED` and `DND` should be chosen consistently with the existing DaisyUI theme rather than introducing another arbitrary semantic color.

The important rule is:

> **Yellow belongs to monitoring attention, not notification suppression.**

---

# 8. Status Dot

The status dot represents:

> **Current monitoring state**

It does not represent:

- historical uptime
- notification state
- mute state
- DND state
- control availability

Canonical mapping:

| Monitoring State | Dot |
|---|---|
| `NORMAL` | Green |
| `ABNORMAL` | Red |
| `CHANGE_DETECTED` | Yellow |
| `MAINTENANCE` | Blue |
| `UNKNOWN` | Gray |

Control states require special handling.

### MUTED / DND

If the underlying monitoring state remains available, the dot should continue to represent that monitoring state.

Example:

```text
Monitoring: ABNORMAL
Notifications: MUTED

Dot: RED
Control: MUTED
```

not:

```text
Dot: YELLOW
```

Otherwise the user loses the most important information: the target is abnormal.

### PAUSED

If monitoring is actually paused and there is no meaningful current monitoring result:

```text
Dot: GRAY
```

is appropriate.

---

# 9. Group Status Dot

A group dot represents the aggregate **current monitoring state** of its members.

The group status must therefore be calculated from monitoring states rather than notification-control states.

A reasonable semantic precedence is:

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

Control states such as `MUTED` and `DND` should not hide an actual monitoring condition.

For example:

```text
Entity A: ABNORMAL
Entity B: MUTED

Group dot: RED
```

because the group currently contains an abnormal monitored entity.

Similarly:

```text
Entity A: NORMAL
Entity B: MUTED

Group dot: GREEN
```

The muted state should be represented separately by the relevant control indicators.

---

# 10. Uptime Percentage

Uptime represents:

> **Historical availability over the selected measurement period.**

It must not be derived from the current status dot.

Therefore:

```text
Current state ≠ Historical uptime
```

Examples:

| Uptime | Current State | Valid? |
|---:|---|---|
| 99.9% | NORMAL | Yes |
| 99.9% | ABNORMAL | Yes |
| 40% | NORMAL | Yes |
| 40% | ABNORMAL | Yes |

The combination:

```text
40% uptime + green dot
```

is not a visual inconsistency.

It communicates:

```text
Historical performance: poor
Current condition: normal
```

---

# 11. Uptime Color

Uptime uses a separate semantic scale because it represents historical performance.

Current thresholds:

```text
>= 95%  → Green
>= 80%  → Yellow
< 80%   → Red
```

This color must be understood as:

> **Historical availability quality**

not:

> Current status.

Consequently, it is valid for the uptime percentage and status dot to have different colors.

Example:

```text
40%  ● NORMAL
```

The red/yellow/green uptime scale does not conflict with the status-dot scale because they operate on different dimensions.

---

# 12. Status Bar

The status bar represents:

> **Historical state over time.**

Each segment describes what state existed during that period.

Canonical colors:

| Status | Status Bar |
|---|---|
| `NORMAL` | Green |
| `ABNORMAL` | Red |
| `CHANGE_DETECTED` | Yellow |
| `MAINTENANCE` | Blue |
| `PAUSED` | Neutral gray |
| `UNKNOWN` | Light neutral gray |

Control states:

| Status | Current Direction |
|---|---|
| `MUTED` | Subdued / low emphasis |
| `DND` | Subdued / low emphasis |

The status bar may still record control-state transitions when those transitions are part of the historical state model.

However, their visual emphasis should remain lower than actual monitoring failures.

---

# 13. Status Priority Is Not Color Priority

`STATUS_PRIORITY` is an internal processing/compression concept.

It currently prioritizes states such as:

```text
CHANGE_DETECTED
ABNORMAL
MAINTENANCE
PAUSED
MUTED
DND
```

This ordering must not automatically be interpreted as:

```text
severity
color importance
health ranking
```

In particular:

> `STATUS_PRIORITY` must not be modified merely to change the visual color hierarchy.

Its purpose is primarily to preserve meaningful states during status-bar merging/compression.

Visual semantics and block-compression semantics are separate concerns.

---

# 14. Health vs Uptime vs Current State

The application currently has multiple legitimate measurements.

They must remain separate.

## Current State

Question:

> What is happening now?

Represented by:

```text
Status Dot
```

---

## Uptime

Question:

> How available was the entity over the measurement period?

Represented by:

```text
Uptime %
```

---

## Health

Question:

> Is the entity currently considered healthy according to dashboard health rules?

This is a logical aggregation and should not automatically dictate the status-dot color.

For example:

```text
CHANGE_DETECTED
```

may be considered healthy while still appearing yellow.

That means:

```text
Yellow ≠ unhealthy
```

Yellow means:

> Attention / noteworthy state.

---

# 15. Control Icons

Control icons represent user-operational state.

Examples:

```text
Mute
Pause
DND
```

They should answer questions such as:

> Are notifications enabled?

> Is this target paused?

> Is DND currently suppressing notifications?

These controls should not duplicate the semantic role of the status dot.

The control icon is the preferred visual channel for notification-state information.

---

# 16. DND and Muted State Rules

DND introduces an important distinction between:

```text
User-selected mute
```

and:

```text
Policy-driven notification suppression
```

When DND is active and an entity is not exempt:

```text
notification control = suppressed / locked
```

This is different from a user explicitly muting the entity.

The visual system should preserve this distinction without changing the underlying monitoring state.

For example:

```text
Monitoring state: NORMAL
DND: active

Status dot: GREEN
Notification control: DND-suppressed
```

and:

```text
Monitoring state: ABNORMAL
DND: active

Status dot: RED
Notification control: DND-suppressed
```

The DND state must not downgrade the red abnormal indication into a generic yellow warning.

---

# 17. Avoiding Multiple Visual Systems

The dashboard should not create separate meanings for the same color depending on the component.

The following semantic vocabulary should remain stable:

```text
GREEN
    healthy / normal

RED
    actual monitoring failure

YELLOW
    monitoring attention / noteworthy change

BLUE
    intentional maintenance

GRAY
    unknown / inactive / neutral
```

Control states are secondary and should generally use subdued or contextual styling rather than claiming one of the primary monitoring colors.

---

# 18. Canonical UI Matrix

The intended final relationship is:

| Concept | Primary Representation | Color |
|---|---|---|
| Current Normal | Status Dot | Green |
| Current Abnormal | Status Dot | Red |
| Current Change Detected | Status Dot | Yellow |
| Current Maintenance | Status Dot | Blue |
| Current Unknown | Status Dot | Gray |
| Historical high uptime | Uptime | Green |
| Historical medium uptime | Uptime | Yellow |
| Historical low uptime | Uptime | Red |
| Historical normal | Status Bar | Green |
| Historical abnormal | Status Bar | Red |
| Historical change | Status Bar | Yellow |
| Historical maintenance | Status Bar | Blue |
| Historical paused | Status Bar | Gray |
| Historical unknown | Status Bar | Light gray |
| Muted | Control Icon | Subdued |
| DND | Control Icon / secondary indication | Subdued |
| Paused | Control Icon + neutral current state | Gray |

---

# 19. Design Rules

The following rules should be treated as implementation constraints.

### Rule 1 — Status Dot means current monitoring state

Never use uptime to determine the status-dot color.

---

### Rule 2 — Uptime means historical availability

Never use the current status to replace or reinterpret the uptime percentage.

---

### Rule 3 — Status Bar means history

Do not use the status bar as a second current-state indicator.

---

### Rule 4 — Control states are not monitoring health

`MUTED` and `DND` must not be treated as equivalent to `ABNORMAL` or `CHANGE_DETECTED`.

---

### Rule 5 — Red is reserved for actual monitoring failure

A muted or DND entity must not become red merely because it is muted/DND.

Conversely, muting an abnormal entity must not hide the red abnormal state.

---

### Rule 6 — Yellow represents attention, not suppression

`CHANGE_DETECTED` may use yellow.

`MUTED` and `DND` should not compete visually with `CHANGE_DETECTED`.

---

### Rule 7 — Blue represents intentional maintenance

Maintenance is neither normal nor abnormal.

---

### Rule 8 — Gray represents neutral/unavailable state

Use gray for:

- `UNKNOWN`
- paused/no active monitoring result
- subdued control states where appropriate

---

### Rule 9 — Do not change STATUS_PRIORITY to solve visual problems

Compression priority and visual semantics are separate systems.

---

### Rule 10 — One state, one semantic meaning

The same color should not represent unrelated concepts in different components without an explicit reason.

---

# 20. Implementation Direction

Before making broad visual changes, the implementation should be reviewed in this order:

### Step 1 — Current-state resolution

Review:

```text
getStatusDot()
getGroupStatusDot()
```

Ensure that control states do not incorrectly replace actual monitoring states.

---

### Step 2 — Backend status transformation

Trace the path:

```text
backend status
    ↓
status blocks
    ↓
normalization
    ↓
latest status
    ↓
status dot
```

Determine whether `MUTED` and `DND` are true historical monitoring states or are overlays applied to an underlying monitoring state.

This determines whether the frontend can preserve the underlying monitoring state directly.

---

### Step 3 — Status bar colors

Keep the existing monitoring-state colors unless there is a demonstrated semantic conflict.

Do not change `STATUS_PRIORITY` as part of a color refactor.

---

### Step 4 — Control-state styling

Reduce the visual prominence of:

```text
MUTED
DND
```

so they no longer visually compete with:

```text
CHANGE_DETECTED
```

The exact neutral/subdued styling should follow the existing DaisyUI theme.

---

### Step 5 — Validate all combinations

At minimum, verify:

```text
NORMAL
ABNORMAL
CHANGE_DETECTED
MAINTENANCE
UNKNOWN

NORMAL + MUTED
ABNORMAL + MUTED

NORMAL + DND
ABNORMAL + DND

PAUSED
```

and corresponding group combinations.

---

# 21. Final Semantic Model

The dashboard should ultimately communicate the following without ambiguity:

```text
                 ENTITY
                    │
        ┌───────────┼───────────┐
        │           │           │
        ▼           ▼           ▼
   CURRENT       HISTORY      CONTROL
   STATE         STATE        STATE
        │           │           │
        ▼           ▼           ▼
   Status Dot    Status Bar   Control Icons
        │           │           │
        │           └──────┐    │
        │                  │    │
        ▼                  ▼    ▼
   Current health      Historical  Notification /
   condition           behavior    monitoring control
```

And separately:

```text
Uptime %
    ↓
Historical availability
```

The key product principle is:

> **Do not make one visual indicator answer multiple unrelated questions.**

The status dot tells the user what is happening **now**.

The uptime percentage tells the user how the entity performed **historically**.

The status bar tells the user **how its state changed over time**.

The control icons tell the user **how notification/monitoring behavior is currently configured**.

This separation should remain the foundation for future status, color, and UI changes.

---

# 22. Target info tooltip (name-slot ℹ)

The dashboard target **info** control (ℹ next to the target name on aggregate rows and cards) shows a short plain-text summary of the **latest compressed status block** for that target, plus proxy configuration.

Implementation: `web/src/js/utils/blockDetails.js` (`buildBlockDetailTooltip` / `extractBlockDetails`) and `web/src/js/utils/proxyInfo.js` (`buildProxyDetailLine`). Wired from `AggregateRow.js` and `EntityCard.js`.

## 22.1 Lines and meaning

| Line (English) | Source | Meaning |
|---|---|---|
| **Last check latency** | `block.latency_last_ms` | Latency of the **chronologically last eligible check** inside this status window (not the authoritative latency sparkline series). |
| **Max latency (this window)** | `block.latency_max_ms` | Maximum latency among eligible checks in the **same** compressed status window. Shown only when it differs from last-check latency. |
| **Response time** | `block.response_time_ms` | Business response time when present and different from last-check latency. |
| **Last checked** | `block.time` | End time of the compressed status window (check/history anchor for this block). |
| *Type-specific lines* | Regex rules on `block.message` (`CHECK_TYPE_DETAIL_RULES`) | Optional parsed fields (e.g. HTTP status, cert issues, CD key change). |
| **Status event time** | `block.event_time` | Timestamp of the **status-priority representative** sample that drives this block’s status and message. **Shown only when status is not Normal** (see below). |
| *(raw message)* | `block.message` | Full result text for context. |
| **Proxy: …** | Entity `proxy_mode` / `proxy_id` + proxy directory | Configured proxy for this target (not derived from the status block). |

## 22.2 Status event time display rule

`event_time` and last-check latency are **not** guaranteed to refer to the same sample:

- **Last check latency** follows the last eligible probe **by time**.
- **Status event time** follows the sample chosen by **status priority** (e.g. Abnormal can win over later Normal inside the same window).

Therefore:

| Status | Status event time in info |
|---|---|
| **Normal** | **Hidden** — largely redundant with Last checked and easy to confuse with latency timing |
| **Any non-Normal** (Abnormal, Change Detected, Maintenance, Paused, …) | **Shown** — helps align the status/message with when the representative event occurred |



## 22.5 Status bar vs status dot consistency

The status **dot** and target **info** tooltip use the **last** compressed block (`getLatest`) as current state.

When the status bar has more source blocks than visual cells (`maxBlocks`), downsampling still **always keeps the last block**, then fills remaining cells by status priority and duration. Otherwise a long ABNORMAL stretch can crowd out a trailing NORMAL and the bar looks “all red” while the dot/info show Normal.

## 22.3 What info does *not* include

- Report **Changes → Latest** values (e.g. current app version for change detection) — those come from change-history APIs, not the dashboard status block.
- A dedicated “time of last latency sample” field separate from `Last checked` / `Status event time` (the block does not currently expose `latency_last_at`).

## 22.4 Locale keys

Primary UI strings (also mirrored for older keys where still referenced):

- `Last check latency`
- `Max latency (this window)`
- `Response time`
- `Last checked`
- `Status event time`

