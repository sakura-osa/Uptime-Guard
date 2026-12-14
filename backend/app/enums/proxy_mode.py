from enum import StrEnum


class ProxyMode(StrEnum):
    """Entity.proxy_mode — whether/how a target's checks go through a proxy.

    OFF:     never use a proxy (default; current behavior for all existing rows).
    DEFAULT: use whichever configured proxy (checkers.proxies) is marked
             is_default=true and enabled=true.
    CUSTOM:  use the specific proxy named by Entity.proxy_id.
    """

    OFF = "off"
    DEFAULT = "default"
    CUSTOM = "custom"
