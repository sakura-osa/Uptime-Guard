from enum import StrEnum


class CheckType(StrEnum):
    HTTP = "HTTP"
    HTTP_TIMESTAMP = "HTTP_TIMESTAMP"
    HTTP_PROXY = "HTTP_PROXY"
    CONTENT_MATCH = "CONTENT_MATCH"
    CHANGE_DETECTION = "CHANGE_DETECTION"
    # P0
    HTTP_STATUS = "HTTP_STATUS"
    HTTP_LATENCY = "HTTP_LATENCY"
    # P1
    HTTP_HEADER = "HTTP_HEADER"
    TCP_PORT = "TCP_PORT"
    # P2
    TLS_CERT = "TLS_CERT"
    DNS = "DNS"
    # P3 — system / data-store probes
    PING = "PING"
    DOCKER = "DOCKER"
    POSTGRESQL = "POSTGRESQL"
    REDIS = "REDIS"


# One-line, human readable description per check type, shown next to the type in
# the admin UI (Settings > Checkers > Recovery notify). When a CheckType is added
# its description goes here too; tests/test_recovery_notify_settings.py fails
# until it does.
CHECK_TYPE_DESCRIPTIONS: dict[CheckType, str] = {
    CheckType.HTTP: "URL is reachable over HTTP(S)",
    CheckType.HTTP_TIMESTAMP: "Timestamp in the response is not older than max age",
    CheckType.HTTP_PROXY: "A configured proxy can reach its test target",
    CheckType.CONTENT_MATCH: "Response body matches keywords / regex / XPath rules",
    CheckType.CHANGE_DETECTION: "Extracted value changed since the last check",
    CheckType.HTTP_STATUS: "Response status code is within the expected set",
    CheckType.HTTP_LATENCY: "Response time is within the max_ms threshold",
    CheckType.HTTP_HEADER: "Response headers satisfy the configured rules",
    CheckType.TCP_PORT: "TCP port accepts connections",
    CheckType.TLS_CERT: "TLS certificate is valid and not close to expiry",
    CheckType.DNS: "Hostname resolves (optionally to the expected records)",
    CheckType.PING: "Host responds to ICMP echo (ping)",
    CheckType.DOCKER: "Docker container is running on a configured host",
    CheckType.POSTGRESQL: "PostgreSQL accepts the connection and optional query",
    CheckType.REDIS: "Redis accepts the connection (PING)",
}


def list_check_types() -> list[dict[str, str]]:
    """[{"value": "HTTP", "description": "..."}] for every CheckType, in enum order."""
    return [
        {"value": ct.value, "description": CHECK_TYPE_DESCRIPTIONS.get(ct, "")}
        for ct in CheckType
    ]
