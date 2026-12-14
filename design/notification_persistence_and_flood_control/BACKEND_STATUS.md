# Backend status — notification persistence & flood control

Branch: `feat/notification_improvement`

## Done

| Area | Notes |
|------|--------|
| Design final | `DESIGN_notification_persistence_and_flood_control.md` |
| Alert state | JSON + atomic writes, `decide_*`, incident_id, `ALERT_STATE_ROOT` |
| AppriseNotifier | `async_notify` + timeout |
| Rate gate | `TokenBucket`; take on successful send |
| STATE_DIR | All checkers on `alert_state_root()` (content via hooks) |
| Model + migration | `notification_event` + Alembic `e8f1a2b3c4d5` |
| Recorder | Coalescer + async writer skeleton |
| Watcher | Records sent/failed; observes suppressions via last_decision |
| BaseChecker hooks | `last_decision` / `last_recovery` / `last_state` |
| API | `GET/DELETE /api/v1/notification-events` |
| Cleanup | `notification_event_cleanup_task` (default 30d retention) |
| Compose | Durable `/data/alert-state` volume |
| Bark helper | Removed |

## Deploy

```bash
alembic upgrade head
mkdir -p backend/state   # host bind for ALERT_STATE_DIR
```

Env (optional):

- `ALERT_STATE_ROOT` (default `/var/tmp`; compose sets `/data/alert-state`)
- `NOTIFICATION_EVENT_RETENTION_DAYS` (default 30)
- `NOTIFICATION_EVENT_CLEANUP_INTERVAL_SECONDS` (default 3600)
- `checkers.notifications.rate_limit_per_minute` (0 = off)

## Frontend (not started)

- Notification history page consuming `/api/v1/notification-events`
- Settings for retention / rate limit if desired in UI
