"""Redact credentials from text stored in notification_event."""

from __future__ import annotations

import re
from urllib.parse import urlsplit, urlunsplit

_URL_RE = re.compile(r"\b([a-zA-Z][a-zA-Z0-9+.-]*://[^\s<>\"']+)")
_SECRET_KV_RE = re.compile(
    r"(?i)\b(token|key|apikey|api_key|secret|password|passwd|pwd|auth|signature|sig)=([^&\s]+)"
)
_BEARER_RE = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}")


def redact_url(url: str) -> str:
    """Drop userinfo and every query value; keep scheme://host[:port]/path?name=*."""
    try:
        p = urlsplit(url)
    except ValueError:
        return "<url>"
    host = p.hostname or ""
    if p.port:
        host = f"{host}:{p.port}"
    query = "&".join(f"{k.split('=')[0]}=*" for k in p.query.split("&") if k) if p.query else ""
    return urlunsplit((p.scheme, host, p.path, query, ""))


def redact_text(text: str, limit: int = 4000) -> str:
    if not text:
        return text
    text = _URL_RE.sub(lambda m: redact_url(m.group(1)), text)
    text = _SECRET_KV_RE.sub(lambda m: f"{m.group(1)}=*", text)
    text = _BEARER_RE.sub(lambda m: f"{m.group(1)} ***", text)
    return text if len(text) <= limit else text[: limit - 1] + "…"
