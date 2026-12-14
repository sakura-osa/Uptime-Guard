"""Shared criteria parsing helpers for checkers (criteria JSON + criteria_type)."""

from __future__ import annotations

import json
from typing import Any
from urllib.parse import urlparse


def parse_criteria(item: dict) -> dict[str, Any]:
    """
    Normalize entity.criteria into a dict.

    Accepts:
      - dict (already parsed)
      - JSON object string
      - bare number / list JSON
      - plain string → {"raw": "..."}
    """
    raw = item.get("criteria")
    if raw is None or raw == "":
        return {}
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, (list, int, float, bool)):
        return {"value": raw}
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            return {}
        try:
            v = json.loads(s)
            if isinstance(v, dict):
                return v
            return {"value": v}
        except Exception:
            return {"raw": s}
    return {}


def criteria_type_of(item: dict) -> str | None:
    t = item.get("criteria_type")
    if t is None or t == "":
        return None
    return str(t).strip().upper()


# Keys that identify a single content-extraction rule object
_RULE_HINT_KEYS = frozenset(
    {
        "jsonpath",
        "xpath",
        "regex",
        "pattern",
        "keyword",
        "keywords",
        "value",
        "expected",
        "transform",
        "index",
    }
)


def _looks_like_rule(obj: Any) -> bool:
    return isinstance(obj, dict) and bool(_RULE_HINT_KEYS.intersection(obj.keys()))


def _parse_raw_criteria(raw: Any) -> Any:
    """Parse entity.criteria field to Python value (may still be nested legacy)."""
    if raw is None or raw == "":
        return None
    if isinstance(raw, (dict, list)):
        return raw
    if isinstance(raw, str):
        s = raw.strip()
        if not s:
            return None
        try:
            return json.loads(s)
        except Exception:
            # plain keyword string → single KEYWORDS rule
            return [{"keyword": s}]
    return raw


def normalize_content_criteria(item: dict) -> tuple[str | None, list | None, str | None]:
    """
    Normalize content / change-detection criteria for ContentChecker path.

    User-facing simplified forms (preferred)::

        criteria_type column = "JSON"
        criteria = [{"jsonpath": "$.tag_name", "index": 0, "transform": ["trim"]}]
        # or single object:
        criteria = {"jsonpath": "$.tag_name", "index": 0}

    Legacy nested form (still accepted)::

        criteria = {
          "criteria_type": "JSON",
          "changedetection": true,   # ignored
          "criteria": [ {...} ]
        }

    Returns:
        (criteria_type_upper, rules_list, error_message)
        error_message set on hard failure; type/rules may be None.
    """
    column_type = criteria_type_of(item)
    parsed = _parse_raw_criteria(item.get("criteria"))

    nested_type = None
    rules: Any = None

    if parsed is None:
        rules = None
    elif isinstance(parsed, list):
        rules = parsed
    elif isinstance(parsed, dict):
        # Legacy envelope: { criteria_type, changedetection, criteria: [...] }
        if "criteria" in parsed and isinstance(parsed.get("criteria"), (list, dict)):
            nested_type = parsed.get("criteria_type") or parsed.get("type")
            inner = parsed.get("criteria")
            if isinstance(inner, list):
                rules = inner
            elif _looks_like_rule(inner):
                rules = [inner]
            else:
                rules = inner
        elif _looks_like_rule(parsed):
            # Single rule object
            rules = [parsed]
        else:
            # Unknown dict — keep as one-element list for forward compat only if empty hints
            # Prefer treating non-rule dict as invalid for content path
            rules = None
            return (
                (str(nested_type).strip().upper() if nested_type else column_type),
                None,
                "criteria must be a rule list/object or legacy {criteria: [...]} envelope",
            )
    else:
        return column_type, None, f"unsupported criteria type: {type(parsed).__name__}"

    # criteria_type: column wins; nested only fills gap
    ctype = column_type
    if not ctype and nested_type:
        ctype = str(nested_type).strip().upper()
    elif ctype:
        ctype = ctype
    if ctype:
        ctype = str(ctype).strip().upper()

    if not ctype:
        return None, rules if isinstance(rules, list) else None, "criteria_type is required"
    if not rules or not isinstance(rules, list):
        return ctype, None, "criteria rules list is required"
    # Drop empty entries
    rules = [r for r in rules if isinstance(r, dict)]
    if not rules:
        return ctype, None, "criteria rules list is empty"

    return ctype, rules, None


def eval_keywords_rule(text: str, crit: dict) -> tuple[bool, str, str | None]:
    """
    KEYWORDS rule evaluation.

    Accepted shapes (per rule object)::

        {"keyword": "ok"}
        {"value": "ok"} / {"expected": "ok"}
        {"keywords": ["a", "b"]}
        {"keywords": ["a", "b"], "mode": "all"}   # default: all must appear
        {"keywords": ["a", "b"], "mode": "any"}   # at least one
        {"keyword": "a,b,c"}                      # comma-separated → multi, mode all

    Returns: (passed, message, expected_key_for_change_detection)
    """
    if not isinstance(text, str):
        text = str(text) if text is not None else ""

    mode = str(crit.get("mode") or "all").strip().lower()
    if mode not in ("all", "any"):
        mode = "all"

    words: list[str] = []
    if isinstance(crit.get("keywords"), (list, tuple)):
        for w in crit["keywords"]:
            if w is None:
                continue
            s = str(w).strip()
            if s:
                words.append(s)
    else:
        single = crit.get("keyword") or crit.get("value") or crit.get("expected")
        if single is not None:
            s = str(single).strip()
            if s and "," in s and "keywords" not in crit:
                # convenience: "a,b,c" → multi (all)
                words = [p.strip() for p in s.split(",") if p.strip()]
            elif s:
                words = [s]

    if not words:
        return False, "No keyword(s) configured", None

    found = [w for w in words if w in text]
    missing = [w for w in words if w not in text]

    if mode == "any":
        passed = bool(found)
        if passed:
            msg = f"Found any of {words}: matched {found}"
        else:
            msg = f"Found none of {words}"
    else:
        passed = not missing
        if passed:
            msg = f"Found all of {words}"
        else:
            msg = f"Missing {missing} (need all of {words})"

    # change key: join matched (any) or all required words when passed
    if passed:
        key = "|".join(found if mode == "any" else words)
    else:
        key = "|".join(words)
    return passed, msg, key


def http_ignore_ssl_from_cfg(cfg) -> bool:
    try:
        checkers = cfg.get_checkers() if hasattr(cfg, "get_checkers") else {}
        block = (checkers or {}).get("content_checker") or (checkers or {}).get("http") or {}
        v = block.get("http_ignore_ssl", True)
        if isinstance(v, str):
            return v.strip().lower() in ("1", "true", "yes", "on")
        return bool(v)
    except Exception:
        return True


def tls_settings_from_cfg(cfg) -> dict[str, Any]:
    """
    settings.yaml::
      checkers:
        tls:
          enabled: true
          default_warn_days: 14
          default_critical_days: 3
    """
    defaults = {"enabled": True, "default_warn_days": 14, "default_critical_days": 3}
    try:
        checkers = cfg.get_checkers() if hasattr(cfg, "get_checkers") else {}
        block = (checkers or {}).get("tls") or {}
        out = dict(defaults)
        out.update(block)
        return out
    except Exception:
        return defaults


def parse_host_port(url: str, default_port: int = 443) -> tuple[str, int]:
    """Extract host + port from URL or host:port string."""
    if not url:
        raise ValueError("empty url")
    s = url.strip()
    if "://" not in s:
        # host:port or host
        if s.count(":") == 1 and not s.startswith("["):
            host, _, port_s = s.partition(":")
            return host, int(port_s) if port_s.isdigit() else default_port
        return s, default_port
    u = urlparse(s)
    host = u.hostname or ""
    if not host:
        raise ValueError(f"no host in {url!r}")
    port = u.port or default_port
    if u.scheme == "http" and u.port is None:
        port = 80
    if u.scheme == "https" and u.port is None:
        port = 443
    return host, port


def status_code_ok(code: int, rules: dict[str, Any]) -> bool:
    """
    HTTP_STATUS rules:
      ok_codes: [200, 204]
      ok_range: [200, 299]   # inclusive
      # legacy: value as single code or list
    Default: 200 <= code < 400
    """
    if not rules:
        return 200 <= code < 400

    codes = rules.get("ok_codes") or rules.get("codes")
    if codes is None and "value" in rules:
        codes = rules["value"]
    if isinstance(codes, int):
        codes = [codes]
    if isinstance(codes, list) and codes:
        return int(code) in {int(c) for c in codes}

    rng = rules.get("ok_range") or rules.get("range")
    if isinstance(rng, (list, tuple)) and len(rng) >= 2:
        return int(rng[0]) <= int(code) <= int(rng[1])

    return 200 <= code < 400
