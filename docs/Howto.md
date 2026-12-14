# XPATH, REGEX, JSON check
```

  content_checker: criteria example
  Usage (recommended):
JSON{
  "criteria_type": "XPATH",           // or KEYWORD / REGEX
  "criteria": [
    { "name": "LA DC", "xpath": "...", "expected": "Operational" },
    { "name": "NY DC", "xpath": "...", "expected": "Operational" }
  ]
}
For KEYWORD type:
JSON{ "name": "Status", "keyword": "online" }
For REGEX type:
JSON{ "name": "Version", "regex": r"v2\.\d+" }

{
  "criteria_type": "XPATH",
  "criteria": [
    {
      "name": "Los Angeles Datacenter",
      "xpath": "//li[contains(., 'Los Angeles Datacenter')]//small",
      "expected": "Operational"
    },
    {
      "name": "San Jose Datacenter",
      "xpath": "//li[contains(., 'San Jose Datacenter')]//small",
      "expected": "Operational"
    }
  ]
}


{
  "criteria_type": "KEYWORDS",
  "criteria": [
    {
      "name": "Status Check",
      "keyword": "online",
      "expected": "online"        // optional; keyword takes precedence if provided
    },
    {
      "name": "Service Ready",
      "keyword": "ready"
    }
  ]
}


{
  "criteria_type": "REGEX",
  "criteria": [
    {
      "name": "Version Check",
      "regex": r"version[\"']\s*:\s*[\"']v2\.\d+"
    },
    {
      "name": "Status Code",
      "regex": r"\"status\":\s*\"operational\""
    }
  ]
}

{
  "criteria_type": "JSON",
  "criteria": [
    {
      "name": "latest_version",
      "jsonpath": "$.tag_name",
      "expected": "",
      "changedetection": true
    }
  ]
}

github pre-release and latest:
better to:

{
  "criteria_type": "JSON",
  "criteria": [
    {
      "name": "Zashboard: latest_stable",
      "jsonpath": "$[?(@.prerelease==false && @.draft==false)][0].tag_name",
      "expected": "",
      "changedetection": true,
      "required": true,
      "transform": ["trim", "remove_prefix:v"]   // optional post-processing
    },
    {
      "name": "Zashboard: latest_prerelease",
      "jsonpath": "$[?(@.prerelease==true && @.draft==false)][0].tag_name",
      "expected": "",
      "changedetection": true,
      "required": false
    }
  ]
}


Current JSON handling
Supported configuration examples
JSON{
  "name": "latest_stable",
  "jsonpath": "$[?(@.prerelease==false && @.draft==false)].tag_name",
  "index": 0,
  "transform": ["trim", "remove_prefix:v"],
  "changedetection": true
}
JSON{
  "name": "all_tags",
  "jsonpath": "$[*].tag_name",
  "all": true,
  "join": ",",
  "transform": "trim"
}
JSON{
  "name": "version",
  "xpath": "$.tag_name",          // compatible with legacy field name
  "transform": ["trim", "lower"]
}

Enhancement notes
Capability, Configuration Field, Description
Path field compatibility,jsonpath / xpath / path, any one of them is sufficient
Take the Nth item,index, default 0
Return all,all: true, keep result as list
Concatenate results,"join: ","", combine multiple matched values into a single string
Post-processing,transform, supports trim, lower, remove_prefix:v, replace:old:new, etc.
Type safety,-, dict/list are automatically converted to JSON strings to avoid downstream comparison issues
Error handling,-, JSON parsing failure and JSONPath execution exceptions are recorded separately

```
# Usage examples that now work reliably
``` Json
JSON{
  "name": "Git: S-UI Panel",
  "jsonpath": "$.results[0].digest",
  "index": 0
}
JSON{
  "name": "digest (jmespath style)",
  "jmespath": "results[0].digest"
}
JSON{
  "name": "all digests joined",
  "jsonpath": "$.results[*].digest",
  "join": ",",
  "transform": ["trim", "lower"]
}
JSON{
  "name": "with default & regex cleanup",
  "jsonpath": "$.results[0].digest",
  "default": "unknown",
  "transform": [
    "remove_prefix:sha256:",
    "regex:^[0-9a-f]{12}"
  ]
}
JSON{
  "name": "negative index (last result)",
  "jsonpath": "$.results[*].digest",
  "index": -1
}
```
# New Checkers

|Type	|code	|criteria| 
|---|---|---|
|HTTP_STATUS	|http_status.py|	{"ok_codes":[200,204]} / {"ok_range":[200,299]}|
|HTTP_LATENCY	|http_latency.py|	{"max_ms": 500}|
|HTTP_HEADER	|http_header.py|	{"headers":[{"name":"Content-Type","contains":"json"}]}|
|TCP_PORT	|tcp_port.py|	{"timeout": 5}Ôºåurl=host:port|
|TLS_CERT	|tls_cert.py|	{"warn_days":14,"critical_days":3}|
|DNS|	dns_check.py|	{"record":"A","expect":["1.2.3.4"]}|


# TBD

# New probe types (PING / DOCKER / POSTGRESQL / REDIS)

| Type | Runtime needs |
|------|----------------|
| **PING** | Image package `iputils-ping`; compose `cap_add: [NET_RAW]`. LAN targets may need host networking. |
| **DOCKER** | Settings → Docker hosts. For `connection_type=socket`, mount `/var/run/docker.sock:/var/run/docker.sock:ro` on the app container. TCP/HTTP Engine API needs no socket mount. |
| **POSTGRESQL** | Python `asyncpg` (in requirements). `url` = connection URI; criteria `query` optional. |
| **REDIS** | Python `redis>=5` (in requirements). `url` = `redis://…` URI. |

After changing Dockerfile packages, rebuild the backend image (`docker compose build app` / `make build-release`).
