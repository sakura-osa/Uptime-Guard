from enum import StrEnum


class ChangeType(StrEnum):
    ETAG = "etag"
    HASH = "hash"
    LAST_MODIFIED = "last-modified"
    TIMESTAMP = "timestamp"
    CHANGE_DETECTION = "changedetection"
    REACHABILITY = "reachability"
    URL_TEST = "url-test"
    # curl/wget/
    HTTP_GET = "http_get"
    UNKNOWN = "unknown"
