# Remaining STATE_DIR migrations

Most checkers now use `alert_state_root() / "<name>"`.

Still on hard-coded `/var/tmp/...`:

| File | Replace with |
|------|----------------|
| `backend/app/checks/content_checker.py` | `alert_state_root() / "content_check"` |
| `backend/app/checks/docker_container.py` | `alert_state_root() / "docker_check"` |
| `backend/app/checks/tls_cert.py` | `alert_state_root() / "tls_cert_check"` |

In each file:

```python
from app.checks.alert_state import alert_state_root, load_state, save_state, state_path
# ...
STATE_DIR = alert_state_root() / "<name>"
# delete the following line if present:
# STATE_DIR.mkdir(parents=True, exist_ok=True)
```

`state_path()` already creates parent directories.
