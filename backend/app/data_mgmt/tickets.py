"""Short-lived download tickets for native browser downloads (no blob: URL).

Chrome blocks or stalls `blob:` saves on plain HTTP ("insecure connection"). A short-lived HMAC
ticket (valid for TICKET_TTL_SECONDS, bound to one resource; not single-use) lets the browser navigate to the stream with Content-Disposition: attachment, which
works on HTTP and does not buffer the whole dump in JS memory.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time

TICKET_TTL_SECONDS = 60
KIND_BACKUP_DUMP = "backup_dump"
KIND_SEED = "seed"
KIND_SYSTEM_LOG_DOWNLOAD = "system_log_download"


def mint(admin_token: str, kind: str, resource_id: str, ttl: int = TICKET_TTL_SECONDS) -> tuple[str, int]:
    """Return (ticket, expires_in_seconds). Ticket format: exp.nonce.sig (hex)."""
    exp = int(time.time()) + max(5, int(ttl))
    nonce = secrets.token_hex(8)
    msg = f"{kind}\n{resource_id}\n{exp}\n{nonce}".encode()
    sig = hmac.new(admin_token.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return f"{exp}.{nonce}.{sig}", max(5, int(ttl))


def verify(admin_token: str, ticket: str, kind: str, resource_id: str) -> bool:
    if not ticket or not admin_token or not resource_id:
        return False
    parts = ticket.split(".")
    if len(parts) != 3:
        return False
    exp_s, nonce, sig = parts
    try:
        exp = int(exp_s)
    except ValueError:
        return False
    if exp < int(time.time()):
        return False
    if not nonce or len(nonce) > 64 or not sig:
        return False
    msg = f"{kind}\n{resource_id}\n{exp}\n{nonce}".encode()
    expect = hmac.new(admin_token.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expect, sig)
