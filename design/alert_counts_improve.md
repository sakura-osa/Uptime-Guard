# Alert Count and Notification Schedule Improvement

## Problem statement

Review the notification-sending logic in `base.py`. The same error has been reported repeatedly:

```
Failed 1 time(s), Alert 1 time(s)
```

The observed send times, from earliest to latest, were:

```
20:40
20:46
20:40?
22:40
22:53
23:00
23:44
23:48
23:50–05:10 maintenance — no checks, no notifications
05:17
05:23
05:50
06:00
08:24
08:29
08:34
```

Configured notification intervals:

```
0, 5, 10, 15, 30, 60, 120
```

The intended behavior was to stop sending notifications if the target was still failing after two hours.

Questions:

1. Is this design reasonable? On closer inspection, it may not be: the notification timestamps cannot prove that the target remained continuously failed throughout the period. It may have recovered in between.
2. Why does the message always report “Failed 1 / Alert 1”? One might expect the counts to increase.
3. What configuration and implementation would better achieve the goal: stop notifications after N consecutive failures, with progressively longer intervals between notifications?

These concerns are valid. “Notify at fixed intervals from the first failure, then stop after two hours” does not guarantee that the target remained failed throughout those two hours. If it recovered and failed again, the timer and counters may become misleading.

The unchanged `Failed 1 time(s), Alert 1 time(s)` may mean that the notification template reads counters for the current failure event rather than cumulative counters for the same incident. Alternatively, the counters may be reset on every check. The actual implementation must be inspected to distinguish these cases. I checked `backend/app/checks/base.py` and `alert_state.py` in the supplied ZIP. The conclusion is that the current notification logic does accumulate counts, but their semantics are “the current failure event,” not “the total number of failures/notifications this Target has ever had.” This explains the displayed values, but the check results between those timestamps still need to be verified.

## 1. How the current code works

`BaseChecker.on_failure()` calls `register_failure()`:

- On every failed check: `fail_count += 1`.
- When the notification interval is reached and notification is allowed: `alert_count += 1`.
- Once `alert_count` reaches `max_alert_count`, no further notifications are sent for the current failure event.
- `BaseChecker.on_success()` calls `register_recovery()`, which resets `fail_count` and `alert_count` to `0`.
- `last_alert` is intentionally retained to suppress flapping over a short period.

The default notification intervals are:

```
[0, 5, 10, 15, 30, 60, 120]
```

Each interval is the minimum number of minutes between adjacent notifications, not an absolute offset from the first failure.

Assuming continuous failure with no successful recovery, the expected send times are approximately:

| Notification | Interval since previous notification | Cumulative time from first notification |
|---|---:|---:|
| 1 | Immediate | 0 minutes |
| 2 | 5 minutes | 5 minutes |
| 3 | 10 minutes | 15 minutes |
| 4 | 15 minutes | 30 minutes |
| 5 | 30 minutes | 60 minutes |
| 6 | 60 minutes | 120 minutes |
| 7 | 120 minutes | 240 minutes |

Note: the current default is `max_alert_count=7`, so the behavior is not “stop after two hours.” With these intervals, the sixth notification occurs after approximately two hours; the seventh is not eligible until approximately four hours after the first. Notifications stop only after the seventh, until recovery.

Also, `register_failure()` does not consume the alert budget when notification is blocked by DND, Maintenance, or the notification setting. This is reasonable.

## 2. Why does it always show Failed 1 / Alert 1?

The counter logic itself increments:

```
state["fail_count"] = int(state.get("fail_count", 0)) + 1
```

When sending a notification:

```
state["alert_count"] = count + 1
```

Therefore, if the same failure incident continues, subsequent notifications should normally show increasing counts.

However, `register_recovery()` resets the counters:

```
state["fail_count"] = 0
state["alert_count"] = 0
```

The most likely explanations for every notification showing `Failed 1 time(s), Alert 1 time(s)` are:

1. A successful check occurred between failures, resetting the counters.
2. A successful check occurred but no Recovery notification was sent, so it is absent from the notification history.
3. The checker's state file was reset, lost, or accessed through a different state key.
4. The target ID or checker type changed, causing a different state record to be read.

Based on the timestamps alone, it is not possible to conclude that the target failed continuously for two hours. Inspect the raw status history during that period, especially for any `NORMAL` / successful check.

Another important detail: `fail_count` counts failed checks, not minutes of failure. With a one-minute check interval, 10 failures represent approximately 10 minutes; with a five-minute interval, 10 failures represent approximately 50 minutes. Therefore, `fail_count` cannot be used directly as the duration of a continuous failure.

## 3. What do the supplied timestamps indicate?

Some of the observed gaps do not match the expected sequence for a single uninterrupted incident. For example:

- 20:40 → 20:46: approximately 6 minutes, close to the second notification interval.
- 20:46 → 22:40: approximately 114 minutes.
- 22:40 → 22:53 → 23:00: shorter intervals again.
- 05:17 → 05:23 → 05:50 → 06:00.
- 08:24 → 08:29 → 08:34: consecutive 5-minute intervals.

These timestamps do not look like notifications for one uninterrupted failure following a single interval sequence. Possible explanations include:

- The target recovered and then failed again, creating a new incident.
- The target's check interval changed or scheduling was delayed.
- State was reset.
- Multiple checkers or notification sources sent notifications for the same target.

First inspect the target's raw status history between these notifications, especially for successful checks. If successful records exist, the current `Failed 1 / Alert 1` output is consistent with the current implementation rather than evidence that the counters failed to increment.

## 4. A notification design that better matches the goal

The intended behavior can be stated as:

> Send notifications only for a continuously failing incident; progressively increase the time between notifications; stop after a configured duration or number of notifications; once the target recovers, end the incident immediately so that a later failure starts a new incident.

I recommend an “incident state + absolute-time schedule + explicit stop condition” design rather than using a list of intervals between notifications to indirectly express a two-hour limit.

### Suggested configuration

```yaml
checkers:
  alert_schedule_minutes: [0, 5, 15, 30, 60, 120]
  alert_max_duration_minutes: 120
  alert_max_count: 6
```

Here, `alert_schedule_minutes` specifies the number of minutes after the first failure notification at which each notification is sent:

| Incident duration | Notification |
|---|---|
| First failure | Immediately |
| 5 minutes | Second notification |
| 15 minutes | Third notification |
| 30 minutes | Fourth notification |
| 60 minutes | Fifth notification |
| 120 minutes | Sixth notification; stop afterward |

This is straightforward: a continuously failing incident receives at most six notifications over two hours. After two hours, notifications stop until recovery.

This is easier to understand than the current `[0,5,10,15,30,60,120]`, because the values are measured from the start of the incident rather than from the previous notification.

### Suggested incident state

Store the following for each Target:

```json
{
  "incident_started_at": "...",
  "consecutive_failures": 0,
  "alert_count": 0,
  "last_alert_at": "...",
  "next_alert_index": 0
}
```

On failure:

1. If no incident is active, create one and record the first failure time.
2. Increment `consecutive_failures`.
3. Check whether the next notification time has been reached.
4. If it has, and neither the maximum duration nor notification count has been exceeded, send a notification.
5. Otherwise, update the failure state without sending a notification.

On success:

1. End the current incident.
2. Reset `consecutive_failures`, `alert_count`, and `next_alert_index`.
3. Decide whether to send a Recovery notification according to the existing recovery policy.
4. Retain `last_alert_at` only for flapping suppression, or maintain flapping state separately.

During Maintenance:

- Do not run checks or send notifications.
- Do not treat Maintenance as a successful check.
- Consider pausing the incident's “effective monitoring duration” timer, so that a maintenance window does not cause notifications to remain permanently suppressed immediately after Maintenance ends.

One decision is required: should the two-hour limit mean elapsed wall-clock time or accumulated time while monitoring is active? I recommend the latter because Maintenance is explicitly a window with no checks and no notifications.

## 5. Keep failure count and failure duration separate

Consider providing two independent stop conditions:

```
alert_max_consecutive_failures: 120
alert_max_duration_minutes: 120
```

They mean different things:

- `alert_max_consecutive_failures`: stop after N consecutive failed checks.
- `alert_max_duration_minutes`: stop after the continuous incident has lasted two hours.

If the primary goal is to prevent repeated notifications during a prolonged outage, maximum duration is the better primary stop condition. Different Targets may be checked every 1 minute, 5 minutes, or even less frequently. Using only a failure count would result in substantially different mute durations for different Targets.

## 6. Checks to complete before implementation

Before making changes, verify the following:

1. **Confirm that the state file actually accumulates counters.** For one Target with repeated notifications, record `fail_count`, `alert_count`, and `last_alert` before and after each failure.
2. **Confirm whether recovery occurred.** Inspect raw check records between notification timestamps rather than relying only on notification history.
3. **Confirm whether different checkers share the same incident state.** State is currently named primarily by entity ID. If multiple checker types have different failure semantics for one Entity, determine whether they should share an incident; otherwise, they may reset one another's counters.
4. **Make notification wording unambiguous.** For example:

   ```
   Consecutive failures: 12
   Incident duration: 25 minutes
   Alert: 3 of 6
   Next alert: in 5 minutes
   ```

   This avoids confusing the number of failed checks with the number of notifications.

## Conclusion

The current counters are not obviously failing to increment; they are reset after a successful check. The underlying issue is that the current configuration expresses “interval between notifications + maximum notification count,” not “a continuously failing incident can receive notifications for at most two hours.”

I recommend changing the notification schedule to absolute offsets from the incident start time and explicitly configuring `max_duration` / `max_alert_count`. This accurately implements the intended behavior: notify only during continuous failure, progressively increase the interval, stop at the configured limit, and start a new incident after recovery.
