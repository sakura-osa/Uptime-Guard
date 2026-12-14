from enum import StrEnum


class CriteriaType(StrEnum):
    KEYWORDS = "KEYWORDS"
    REGEX = "REGEX"
    XPATH = "XPATH"
    JSON = "JSON"
    RESPONSE_CODE = "RESPONSE_CODE"
    TIMESTAMP = "TIMESTAMP"
    # Checker-oriented types (criteria JSON shape documented per checker)
    HEADER = "HEADER"
    LATENCY = "LATENCY"
    TLS = "TLS"
    DNS = "DNS"
    TCP = "TCP"
    # Note: PING / DOCKER / POSTGRESQL / REDIS are check types, not criteria_type.
    # Their rules live in criteria JSON only; do not add them here.
