# Uptime Guard — Check Types HOWTO

How to configure each **check_type**, **criteria_type**, and **criteria** in Admin (Targets).

## Common fields

| Field | Meaning |
|-------|---------|
| **URL** | Probe target. HTTP(S) URL, or `host:port` / `tcp://host:port` for TCP/TLS/DNS as noted. |
| **check_type** | Which checker runs (see below). |
| **criteria_type** | *Content extractors* (`KEYWORDS` / `REGEX` / `XPATH` / `JSON`) **must** set this. Probe-style types may leave it empty or use the suggested hint. |
| **criteria** | JSON rules (or simple string where noted). |
| **max_age_minutes** | `0` = disabled. `>0` = ABNORMAL if `last_change_time` is older than N minutes. UI shows this mainly for **HTTP_TIMESTAMP**; ingest also respects it for any target that tracks `last_change_*`. |

### Criteria design rules

1. **Column `criteria_type` + body in `criteria`** — do **not** embed `criteria_type` / `changedetection` inside the JSON for new configs.
2. New probe checkers use a **flat object**: `{"max_ms": 500}`.
3. Content / change-detection use a **rule list** (or a single rule object):

```json
[{"jsonpath": "$.tag_name", "index": 0, "transform": ["trim"]}]
```

4. **Legacy** nested envelope is still accepted:

```json
{
  "criteria_type": "JSON",
  "changedetection": true,
  "criteria": [{ "jsonpath": "$.tag_name" }]
}
```

---

## Quick matrix

| check_type | Needs criteria_type? | criteria shape | Typical use |
|------------|----------------------|----------------|-------------|
| HTTP | No | — | Reachability (2xx/3xx) |
| HTTP_PROXY | No | — | Proxy / CONNECT style reachability |
| HTTP_TIMESTAMP | Optional (`TIMESTAMP`) | Usually empty; age via **max_age_minutes** | Stale remote timestamp / etag / hash |
| HTTP_STATUS | Optional (`RESPONSE_CODE`) | `{ok_codes}` / `{ok_range}` | Allowed status codes only |
| HTTP_LATENCY | Optional (`LATENCY`) | `{max_ms}` | Response time threshold |
| HTTP_HEADER | Optional (`HEADER`) | `{headers:[...]}` | Header presence / match |
| TCP_PORT | Optional (`TCP`) | `{timeout}` | TCP connect |
| TLS_CERT | Optional (`TLS`) | `{warn_days, critical_days}` | Cert expiry |
| DNS | Optional (`DNS`) | `{record, expect}` | DNS answers |
| CONTENT_MATCH | **Yes** | Rule list | Body must match keywords/regex/xpath/json |
| CHANGE_DETECTION | **Yes** | Rule list | Extract value as change key |

---

## 1. HTTP

**Purpose:** Target is up if HTTP status is 2xx/3xx (implementation-specific).

| Field | Value |
|-------|--------|
| check_type | `HTTP` |
| criteria_type | *(leave empty)* |
| criteria | *(leave empty)* |

No criteria JSON required.

---

## 2. HTTP_PROXY

**Purpose:** Proxy / special HTTP reachability (e.g. 204 through proxy).

| Field | Value |
|-------|--------|
| check_type | `HTTP_PROXY` |
| criteria | *(empty)* |

---

## 3. HTTP_TIMESTAMP

**Purpose:** Track remote **timestamp / etag / hash**; alert when data is **too old**.

| Field | Value |
|-------|--------|
| check_type | `HTTP_TIMESTAMP` |
| max_age_minutes | e.g. `60` (minutes). **`0` = do not evaluate age** |
| criteria | Usually empty (logic uses response headers / body per implementation) |

Example: feed or API that must refresh at least hourly → `max_age_minutes = 60`.

---

## 4. HTTP_STATUS

**Purpose:** Only specific status codes (or a range) are OK.

**criteria examples:**

```json
{"ok_codes": [200, 204]}
```

```json
{"ok_range": [200, 299]}
```

```json
{"ok_codes": [200], "ok_range": [200, 299]}
```

Bare string (optional):

```text
200,204
```

(with `criteria_type` `RESPONSE_CODE` if you use that path)

| Field | Example |
|-------|---------|
| check_type | `HTTP_STATUS` |
| criteria_type | `RESPONSE_CODE` (optional) |
| criteria | `{"ok_codes":[200,204]}` |

---

## 5. HTTP_LATENCY

**Purpose:** ABNORMAL when response time **> max_ms**.

```json
{"max_ms": 500}
```

Aliases accepted: `threshold_ms`, `value`. Bare number string `"500"` also works.

| Field | Example |
|-------|---------|
| check_type | `HTTP_LATENCY` |
| criteria_type | `LATENCY` (optional) |
| criteria | `{"max_ms": 500}` |

---

## 6. HTTP_HEADER

**Purpose:** Require response headers to match.

```json
{
  "headers": [
    {"name": "Content-Type", "contains": "json"},
    {"name": "X-Version", "equals": "1.0"}
  ]
}
```

(Exact keys depend on checker implementation: `contains` / `equals` / presence.)

| Field | Example |
|-------|---------|
| check_type | `HTTP_HEADER` |
| criteria_type | `HEADER` (optional) |
| criteria | see above |

---

## 7. TCP_PORT

**Purpose:** TCP connect to host:port.

**URL examples:** `192.0.2.1:6379`, `tcp://db.local:5432`, `https://example.com:443`

```json
{"timeout": 5}
```

Optional: `{"timeout": 5, "port": 443}` if URL has no port.

| Field | Example |
|-------|---------|
| check_type | `TCP_PORT` |
| criteria_type | `TCP` (optional) |
| criteria | `{"timeout": 5}` |

---

## 8. TLS_CERT

**Purpose:** Certificate not expired; warn/critical by days left.

```json
{"warn_days": 14, "critical_days": 3}
```

| Field | Example |
|-------|---------|
| check_type | `TLS_CERT` |
| URL | `https://example.com` or `example.com:443` |
| criteria | `{"warn_days":14,"critical_days":3}` |

Defaults may come from `settings.yaml` → `checkers.tls` when omitted.

---

## 9. DNS

**Purpose:** Resolve name; optionally require expected answers.

```json
{"record": "A", "expect": ["1.2.3.4"]}
```

```json
{"record": "CNAME", "expect": ["cdn.example.com."]}
```

| Field | Example |
|-------|---------|
| check_type | `DNS` |
| URL | hostname (or URL from which host is parsed) |
| criteria | `{"record":"A","expect":["1.2.3.4"]}` |

---

## 10. CONTENT_MATCH

**Purpose:** Body must satisfy rules (pass/fail). Does **not** treat extract as version key for change alerts the same way as CHANGE_DETECTION (see checker behaviour).

**Set `criteria_type` to one of:** `KEYWORDS` | `REGEX` | `XPATH` | `JSON`

### KEYWORDS

Single word:

```json
[{"keyword": "ok"}]
```

```json
{"keyword": "ok"}
```

Multiple words in **one** rule:

```json
{"keywords": ["ok", "ready"], "mode": "all"}
```

```json
{"keywords": ["error", "fail"], "mode": "any"}
```

| Field | Meaning |
|-------|---------|
| `keyword` / `value` / `expected` | Single substring |
| `keywords` | List of substrings |
| `mode` | `all` (default): every word must appear; `any`: at least one |
| `"a,b,c"` as `keyword` | Convenience → treated as multi, mode `all` |

Multiple **rules** still AND together:

```json
[
  {"keyword": "status"},
  {"keywords": ["ok", "ready"], "mode": "any"}
]
```

### REGEX

**With `expected`:** pattern must match at least once; `expected` is stored as the value used for messaging / change key when provided.

```json
[{"regex": "version\\s*=\\s*([0-9.]+)", "expected": "1.2"}]
```

**Without `expected` (extract / CHANGE_DETECTION):**

- **Pass** = `re.findall(pattern)` is non-empty  
- **Extracted value** = all matches joined by newline → change key (CD) or payload  

```json
[{"regex": "\"tag_name\"\\s*:\\s*\"([^\"]+)\""}]
```

```json
[{"regex": "Build\\s+#(\\d+)", "name": "build"}]
```

| Field | Meaning |
|-------|---------|
| `regex` / `pattern` | Required |
| `expected` | Optional; if omitted, match groups/text become the extracted value |
| `name` | Optional label |

---

### XPATH

**With `expected`:** node found and `expected` is a **case-insensitive substring** of the extracted text.

```json
[{"xpath": "//div[@id='status']", "expected": "UP"}]
```

**Without `expected`:**

- **Pass** = XPath returns at least one non-empty text node  
- **Extracted value** = **first** match’s text → change key / payload  

```json
[{"xpath": "//span[@class='version']"}]
```

```json
[{"xpath": "//meta[@name='generator']/@content", "name": "generator"}]
```

| Field | Meaning |
|-------|---------|
| `xpath` | Required |
| `expected` | Optional; omit to accept any non-empty extract |
| `name` | Optional |

---

### JSON

**With `expected` (currently not used for equality):** the JSON branch always **passes** when the path matches and sets the change key to the extracted value. Putting `"expected": "healthy"` does **not** force a fixed compare today — use REGEX/XPATH/KEYWORDS for fixed-string CONTENT_MATCH.

```json
[{"jsonpath": "$.status", "expected": "healthy"}]  // expected ignored for compare
```

**Without `expected` (typical CHANGE_DETECTION):**

- **Pass** = path matches ≥1 value  
- **Extracted value** = selected match (`index`, default `0`) after `transform` → **change key**  

```json
[{"jsonpath": "$.tag_name", "index": 0, "transform": ["trim", "remove_prefix:v"]}]
```

```json
{"jsonpath": "$.version"}
```

| Field | Meaning |
|-------|---------|
| `jsonpath` / `jmespath` | Required path |
| `index` | Which match (default `0`) |
| `transform` | e.g. `trim`, `lower`, `remove_prefix:v` |
| `join` / `all` | Optional multi-match handling |
| `default` | Optional if path misses |
| `expected` | Optional fixed compare; **omit** for pure extract |

> **CHANGE_DETECTION:** prefer **no `expected`** so the live extract is the change key.  
> **CONTENT_MATCH:** set **`expected`** when the body must match a fixed string; omit when “path/pattern exists” is enough.


| Field | Example |
|-------|---------|
| check_type | `CONTENT_MATCH` |
| criteria_type | `KEYWORDS` |
| criteria | `[{"keyword":"ok"}]` |

---

## 11. CHANGE_DETECTION

**Purpose:** Extract a **change key** (version, tag, hash…).  
- First successful extract → bootstrap `last_change_key`  
- Later extract **≠** stored key → **CHANGE_DETECTED**  
- Extract fails → **keep** previous key (no false change)
- A JSON `null` (with or without `transform`) or an empty value is **no key**: the previous key is kept and no change is reported

**Set `criteria_type`:** usually `JSON` (or `REGEX` / `XPATH` / `KEYWORDS`).

### Recommended (simplified)

```json
[
  {
    "jsonpath": "$.tag_name",
    "index": 0,
    "transform": ["trim", "remove_prefix:v"]
  }
]
```

Single object is OK:

```json
{
  "jsonpath": "$.tag_name",
  "index": 0,
  "transform": ["trim", "remove_prefix:v"]
}
```

### Rule fields (JSON)

| Field | Meaning |
|-------|---------|
| `jsonpath` | jsonpath-ng expression |
| `index` | Which match if multiple (`0` = first) |
| `transform` | List: `trim`, `lower`, `upper`, `remove_prefix:v`, `remove_suffix:…`, `split::0`, … |
| `name` | Optional label in logs |
| `expected` | Optional; CD usually omits (value itself is the key) |

### REGEX extract

```json
[{"regex": "\"tag_name\"\\s*:\\s*\"([^\"]+)\"", "name": "tag"}]
```

### XPATH extract

```json
[{"xpath": "//span[@class='version']", "name": "ver"}]
```

### Legacy (still works)

```json
{
  "criteria_type": "JSON",
  "changedetection": true,
  "criteria": [
    {
      "name": "Git: ChangeDetection.io",
      "jsonpath": "$.tag_name",
      "index": 0,
      "transform": ["trim", "remove_prefix:v"]
    }
  ]
}
```

Prefer storing **`criteria_type=JSON` on the column** and only the inner list in **criteria**.

---


### Real-world examples (verified against current code)

Prefer **column** `criteria_type` + simplified `criteria` body. Legacy envelope
`{"criteria_type":"...","criteria":[...]}` still works if you paste the whole object into `criteria`.

#### CONTENT_MATCH + XPATH — multiple sites / DCs must be Operational

```json
[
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
```

- `criteria_type` = `XPATH`
- Rules are **AND**: every row must pass
- `expected` = case-insensitive **substring** of the extracted text

#### CONTENT_MATCH + KEYWORDS — several words

```json
[
  {"name": "Status Check", "keyword": "online"},
  {"name": "Service Ready", "keyword": "ready"}
]
```

Or one rule with `mode`:

```json
{"keywords": ["online", "ready"], "mode": "all"}
```

> In KEYWORDS rules, `keyword` / `keywords` drive matching. A separate `expected` field is only a fallback when `keyword` is absent.

#### CONTENT_MATCH / CHANGE_DETECTION + REGEX — no `expected`

```json
[
  {"name": "Version Check", "regex": "version[\"']\\s*:\\s*[\"']v2\\.\\d+"},
  {"name": "Status Code", "regex": "\"status\"\\s*:\\s*\"operational\""}
]
```

- Pass = each pattern matches at least once (AND across rules)
- Without `expected`, REGEX uses match text as the extract / change key
- Write patterns as **JSON strings** (no Python `r"..."` prefix)

#### CHANGE_DETECTION + JSON — extract tag / digest (no fixed expected)

```json
[
  {
    "name": "latest_version",
    "jsonpath": "$.tag_name",
    "index": 0,
    "transform": ["trim", "remove_prefix:v"]
  }
]
```

```json
{"name": "Git: S-UI Panel", "jsonpath": "$.results[0].digest", "index": 0}
```

```json
{"name": "digest (jmespath)", "jmespath": "results[0].digest"}
```

```json
{
  "name": "all digests joined",
  "jsonpath": "$.results[*].digest",
  "join": ",",
  "transform": ["trim", "lower"]
}
```

```json
{
  "name": "with default & cleanup",
  "jsonpath": "$.results[0].digest",
  "default": "unknown",
  "transform": ["remove_prefix:sha256:", "regex:^[0-9a-f]{12}"]
}
```

```json
{
  "name": "negative index (last)",
  "jsonpath": "$.results[*].digest",
  "index": -1
}
```

```json
{
  "name": "all_tags",
  "jsonpath": "$[*].tag_name",
  "all": true,
  "join": ",",
  "transform": "trim"
}
```

**JSON path field aliases:** `jsonpath` | `jmespath` | `xpath` | `path` (any one).  
**Transforms:** `trim`, `lower`, `upper`, `json`, `remove_prefix:…`, `remove_suffix:…`, `replace:old:new`, `regex:<pattern>[:group]`, `split:sep:index`, slice forms.  
`transform` may be a string or a list.

##### GitHub releases style (filter path)

If your `jsonpath-ng` / jmespath backend supports filters:

```json
[
  {
    "name": "latest_stable",
    "jsonpath": "$[?(@.prerelease==false & @.draft==false)].tag_name",
    "index": 0,
    "transform": ["trim", "remove_prefix:v"]
  }
]
```

Filter syntax is **engine-dependent**. Safer portable form: fetch the releases array and use `index` / client-side selection, or a `jmespath` expression your environment supports.

---

### Notes from code review (examples that are *not* accurate)

| Snippet / field | Reality in current code |
|-----------------|-------------------------|
| `"changedetection": true` inside rule/envelope | **Ignored** — use `check_type = CHANGE_DETECTION` |
| `"required": true/false` on a rule | **Not implemented** — all list rules are effectively required (AND) |
| JSON rule `"expected": "healthy"` | JSON branch **does not compare** to `expected`; any path hit sets pass and uses the **extracted** value as key |
| JSON `"expected": ""` | Treated as empty → stripped to “no key” after extract normalize if extract empty |
| Python `r"version..."` in JSON | Invalid JSON; use normal escaped strings |
| Nested only `{ "keyword": "online" }` without list | OK — normalizer wraps a single rule object into a list |

---

## Multiple rules (CONTENT_MATCH / CHANGE_DETECTION)

Rules in the list are evaluated together (AND-style summary in content checker).  
For CHANGE_DETECTION, the extracted **change key** comes from the last successful rule’s value (see `_check_multiple_criteria`). Prefer **one clear extract rule** for CD.

---

## Controls unrelated to criteria

| Control | Effect |
|---------|--------|
| **enabled** | Soft archive / visibility |
| **check_enabled** | Pause probes (PAUSED history, no real RTT) |
| **notify_enabled** | Mute notifications (checks still run) |
| **dnd_exempt** | May notify during global DND |

Latency charts **exclude** MAINTENANCE / PAUSED samples; **include** DND / MUTED (probe still runs).

---

## Admin tips

1. Pick **check_type** first — form shows criteria / max_age when relevant.  
2. For CD/CONTENT, set **criteria_type**, then paste **simplified** criteria JSON.  
3. `max_age_minutes = 0` disables expiry.  
4. Validate with one forced check cycle and History / status bar after save.

---

## Minimal cheat sheet

```text
HTTP              → (empty criteria)
HTTP_STATUS       → {"ok_codes":[200,204]}
HTTP_LATENCY      → {"max_ms":500}
HTTP_HEADER       → {"headers":[{"name":"Content-Type","contains":"json"}]}
TCP_PORT          → {"timeout":5}
TLS_CERT          → {"warn_days":14,"critical_days":3}
DNS               → {"record":"A","expect":["1.2.3.4"]}
HTTP_TIMESTAMP    → max_age_minutes=60, criteria empty
CONTENT_MATCH     → type KEYWORDS + {"keywords":["ok","ready"],"mode":"all"}
CHANGE_DETECTION  → type JSON + [{"jsonpath":"$.tag_name","transform":["trim"]}]
```


---

# Probe types: PING, DOCKER, POSTGRESQL, REDIS

### criteria vs criteria_type (PING / POSTGRESQL / REDIS)

| check_type | criteria_type column | criteria JSON |
|------------|----------------------|---------------|
| **PING** | Not used — leave empty | **Optional** — `{packet_size, timeout, count}` |
| **POSTGRESQL** | Not used — leave empty | **Optional** — `{query, timeout}` |
| **REDIS** | Not used — leave empty | **Optional** — `{timeout}` |
| **DOCKER** | Not used | Used for `{docker_host_id, expect_running}` (UI synthesizes) |

Backend always calls `parse_criteria(item)`. Empty criteria → `{}` → each checker applies **hard-coded defaults**. You only need criteria when you want non-default parameters.


These checkers use the same target fields as other types (`name`, `interval`, `notify_*`, tags, group, …).  
What differs is how **`url`** and **`criteria`** are interpreted.

Runtime prerequisites (Docker deployment):

| Type | Needs |
|------|--------|
| **PING** | Image package `iputils-ping`; compose `cap_add: [NET_RAW]`. LAN targets may need host networking. |
| **DOCKER** | A **Docker server** entry (`checkers.docker_hosts`). Socket mode needs `/var/run/docker.sock` mounted into the app container. |
| **POSTGRESQL** | Python `asyncpg` (in `requirements.txt`). |
| **REDIS** | Python `redis>=5` (in `requirements.txt`). |

Rebuild the backend image after Dockerfile / requirements changes.

---

## PING

ICMP echo via the system `ping` binary.

### Does it need criteria?

| Item | Required? |
|------|-----------|
| **url** | **Yes** — hostname or IP |
| **criteria** | **No** — optional overrides only |
| **criteria_type** | **No** — leave empty; not used by the checker |

Empty / null `criteria` → backend uses defaults (`parse_criteria` → `{}`).

### Fields

| Field | Meaning |
|-------|---------|
| **url** | Hostname or IPv4/IPv6 address (no `http://`) |
| **criteria** (JSON, optional) | Parameter overrides (below) |

```json
{
  "packet_size": 56,
  "timeout": 2,
  "count": 1
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `packet_size` / `size` | 56 | ICMP payload bytes (`ping -s`) |
| `timeout` | 2 | Per-ping wait seconds (`ping -W`) |
| `count` | 1 | Number of echoes (`ping -c`) |

### Backend handling

1. `rules = parse_criteria(item)` — missing criteria → `{}`.
2. Read `packet_size` / `timeout` / `count` with the defaults above.
3. Run system `ping -c … -W … -s … <host>`.
4. **Normal** iff process exit code is 0 (no RTT threshold).

### Success rule

- **Normal** if `ping` exits **0**
- **Abnormal** otherwise (timeout, unreachable, no binary, empty host, …)

There is **no** RTT threshold; latency is recorded when parseable from ping output.

### Examples

**LAN host**

- url: `192.0.2.10`
- criteria: `{"timeout":3,"count":1}`

**Hostname**

- url: `nas.local`
- criteria: `{"packet_size":32,"timeout":2,"count":2}`

**Notes**

- Inside Docker, `ping` must exist (`iputils-ping`) and the container needs `NET_RAW`.
- Host reachable from the hypervisor but not from the container is a **network namespace** issue, not a bad target URL.

---

## DOCKER

Inspect a container on a **configured Docker Engine** (local socket or remote TCP/HTTP API).

### Product model

1. **Docker server** = one entry in Settings `checkers.docker_hosts`  
   (`id`, `name`, `connection_type`, `endpoint`, `enabled`).
2. **Target** = monitor **one container** on that server:
   - **url** = container **name or ID** (Quick Edit label: Container name / ID; no HTTP URL)
   - **criteria.docker_host_id** = which server to use (UI fills this in)

**criteria_type** is not used. Leave it empty.

### How to add a Docker server

Two equivalent places (both write `checkers.docker_hosts`):

1. **Settings → Checkers → Docker hosts** — list editor, **Test connection**, save with Settings.
2. **New/Edit Target (DOCKER) → Docker server → “+ Add Docker server…”** — define on the fly; entry is stored in settings and appears in the dropdown next time.

| Field | Meaning |
|-------|---------|
| **name** | Display label in the dropdown |
| **id** | Stable id referenced by `criteria.docker_host_id` |
| **connection_type** | `socket` \| `tcp` \| `http` \| `https` |
| **endpoint** | Unix socket path, or Engine API base URL |
| **enabled** | If false, omitted from normal resolution |

There is no separate “Docker servers only” admin page in the first version.

### connection_type and what the *target* Docker must provide

#### 1. `socket` — Engine on the same host as uptime-guard

| Item | Value / requirement |
|------|---------------------|
| connection_type | `socket` |
| endpoint | usually `/var/run/docker.sock` |
| uptime-guard container | Mount host socket, e.g. `/var/run/docker.sock:/var/run/docker.sock:ro` |
| Target machine | The Docker Engine **on the machine running the app container** |

Use only when you intentionally monitor **local** containers.  
If you only monitor **remote** Engines, **do not** mount `docker.sock` (large host trust surface).

Example:

```json
{
  "id": "local",
  "name": "Local socket",
  "connection_type": "socket",
  "endpoint": "/var/run/docker.sock",
  "enabled": true
}
```

#### 2. `http` / `tcp` — remote Engine, plain HTTP API

| Item | Value / requirement |
|------|---------------------|
| connection_type | `http` or `tcp` (client treats both as HTTP to the Engine API) |
| endpoint | e.g. `http://192.0.2.20:2375` (scheme optional → `http://` is assumed) |
| uptime-guard host | **No** `docker.sock` mount required |
| Target Docker host | Engine API listening on TCP; reachable from uptime-guard; see below |

**On the target Docker host you must:**

1. Expose the Docker Engine API on TCP (by default it is **unix socket only**).
2. Allow network access from the uptime-guard host (firewall / security group).
3. Accept that the current checker uses **unauthenticated HTTP** (`GET /containers/…`, `GET /version`).

Example daemon exposure (**trusted LAN only** — unencrypted 2375 is powerful and risky):

```text
# e.g. dockerd hosts including:
#   unix:///var/run/docker.sock
#   tcp://0.0.0.0:2375
```

Verify from a host that can reach the Engine (ideally the uptime-guard network namespace):

```bash
curl -s http://192.0.2.20:2375/version
curl -s http://192.0.2.20:2375/containers/<name-or-id>/json
```

Example server entry:

```json
{
  "id": "lab-docker",
  "name": "Lab host",
  "connection_type": "http",
  "endpoint": "http://192.0.2.20:2375",
  "enabled": true
}
```

#### 3. `https` — remote Engine with TLS

| Item | Value / requirement |
|------|---------------------|
| connection_type | `https` |
| endpoint | e.g. `https://192.0.2.20:2376` |
| Target Docker host | TLS-enabled Engine (`tls` / `tlsverify`, certs); often port **2376** |

**Current client limits:** the checker uses a normal HTTPS request and does **not** yet expose UI fields for client certificates, custom CA bundles, or “insecure skip verify”.  
If the daemon requires **mTLS** or uses an untrusted self-signed cert, Test connection / checks may fail until those options are added. Prefer a cert chain trusted by the app container’s CA store when possible.

### Security notes

| Setup | Guidance |
|-------|----------|
| Plain `tcp://` / `http://` :2375 | Treat as full remote Docker control; restrict to private networks / VPN; avoid the public Internet |
| `docker.sock` mount into app | Broad host capability; only if local container checks are required |
| Production remote access | Prefer TLS (and ideally auth); validate against current client capabilities |

### Target (container check) criteria

Filled automatically by the DOCKER form; advanced users may still set JSON:

```json
{
  "docker_host_id": "lab-docker",
  "expect_running": true,
  "timeout": 10
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `docker_host_id` | first enabled host | Server `id` from `docker_hosts` |
| `expect_running` | true | Fail unless `State.Running` |
| `timeout` | 10 | API request timeout (seconds) |

### What the check does (success rule)

- `GET /containers/{id}/json` on the chosen Engine API.
- **Normal** if the container exists and (when `expect_running`) is running.
- **Abnormal** if missing, not running, API error, or host misconfigured.

**Test connection** (Docker hosts editor) uses `GET /version` and does not require a container name.

### Examples

**Local container (socket)**

- Server: `local` / socket / `/var/run/docker.sock` (+ sock mount on app)
- Container: `uptime-guard-dev-db-1`

**Remote named container**

- Server: `example-docker` → `http://192.0.2.20:2375`
- Container: `nginx-proxy`

**Short container ID**

- Container: `a1b2c3d4e5f6`

### Troubleshooting: Connection refused

`ConnectionRefusedError` / `Connect call failed ('<ip>', 2375)` means **nothing accepted the TCP connection** from the uptime-guard process (wrong host/port, firewall, or Engine API not bound to TCP).

It is **not** a wrong container name — the client never reached the API.

**Diagnose on the Docker host (example IP `192.0.2.17`):**

```bash
ss -lntp | grep 2375
# no output → Engine is not listening on 2375 (default is unix socket only)

curl -s -m 3 http://192.0.2.17:2375/version
curl -s -m 3 http://192.0.2.17:2375/containers/<name-or-id>/json
# both must return JSON before a DOCKER target can succeed
```

Also test from **inside the uptime-guard app container** (same network path the checker uses).

### Enable remote Engine API on TCP :2375 (trusted LAN only)

By default Docker only listens on `unix:///var/run/docker.sock`. For a **remote** DOCKER server (`connection_type: http`, endpoint `http://<host>:2375`), the **target Docker host** must expose the Engine API on TCP.

**Security:** plain `:2375` has **no TLS and no auth**. Anyone who can reach the port can control Docker (effectively high privilege on that host). Restrict with firewall to your management VLAN / VPN only. Prefer TLS (`:2376`) for anything beyond a lab network.

#### Recommended: systemd drop-in (`override.conf`)

On the **Docker host** (not necessarily the uptime-guard host):

```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
sudo tee /etc/systemd/system/docker.service.d/override.conf <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/bin/dockerd -H fd:// -H unix:///var/run/docker.sock -H tcp://0.0.0.0:2375
EOF
sudo systemctl daemon-reload
sudo systemctl restart docker
```

Notes:

- The empty `ExecStart=` clears the unit’s previous `ExecStart` before setting a new one (required by systemd).
- Keep `unix:///var/run/docker.sock` so local `docker` CLI still works.
- `tcp://0.0.0.0:2375` listens on all interfaces; tighten with firewall rules.

#### Alternative: `daemon.json` `hosts`

```json
{
  "hosts": ["unix:///var/run/docker.sock", "tcp://0.0.0.0:2375"]
}
```

On many distros this **conflicts** with systemd’s default `-H fd://`. If `docker` fails to start, use the **override.conf** approach above instead of (or in addition to carefully adjusting) `daemon.json`.

#### Verify after restart

```bash
ss -lntp | grep 2375
curl -s -m 3 http://127.0.0.1:2375/version
curl -s -m 3 http://<docker-host-ip>:2375/version
curl -s -m 3 http://<docker-host-ip>:2375/containers/<container-name>/json
```

When these succeed, create or recheck the DOCKER target in uptime-guard:

- Docker server: `connection_type: http`, `endpoint: http://<docker-host-ip>:2375`
- Container name / ID: e.g. `homepage`

### Checklist before a remote DOCKER target works

1. From uptime-guard’s network: `curl -s http://<engine-host>:<port>/version` returns JSON.
2. `curl -s http://<engine-host>:<port>/containers/<name>/json` returns that container.
3. Docker server saved in settings; **Test connection** succeeds.
4. Target: type **DOCKER**, select that server, set container name/ID, save.

---

## POSTGRESQL

Connect with a URI and run a SQL statement (default `SELECT 1`).

### Does it need criteria?

| Item | Required? |
|------|-----------|
| **url** | **Yes** — connection URI (`postgresql://…` / `postgres://…`) |
| **criteria** | **No** — optional; default query is `SELECT 1`, timeout 5s |
| **criteria_type** | **No** — leave empty; not used by the checker |

### Fields

| Field | Meaning |
|-------|---------|
| **url** | PostgreSQL connection URI |
| **criteria** (JSON, optional) | Query + timeout overrides |

```json
{
  "query": "SELECT 1",
  "timeout": 5
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `query` | `SELECT 1` | SQL executed via `fetchval` |
| `timeout` | 5 | Connect + query timeout (seconds) |

### Backend handling

1. `rules = parse_criteria(item)`.
2. `query = rules.query or "SELECT 1"`; `timeout = rules.timeout or 5`.
3. `asyncpg.connect(dsn=url)` then `fetchval(query)`.
4. **Normal** if connect + query succeed (result value is **not** asserted).

### URL examples

```text
postgresql://app:REDACTED@192.0.2.10:5432/appdb
postgresql://media_db:REDACTED@192.0.2.10:54321/media
postgres://user@127.0.0.1:5432/postgres
```

Password special characters must be **URL-encoded**.

### Query examples

**Liveness only**

```json
{"query": "SELECT 1", "timeout": 5}
```

**Table reachable**

```json
{"query": "SELECT 1 FROM health_check LIMIT 1"}
```

**Read-only probe**

```json
{"query": "SELECT pg_is_in_recovery()"}
```

### Success rule

- Connect + execute query without error → **Normal**
- Auth / network / SQL error → **Abnormal**

Does **not** assert on result row values (any successful execution counts).

---

## REDIS

Connect with a Redis URI and send **PING**.

### Does it need criteria?

| Item | Required? |
|------|-----------|
| **url** | **Yes** — `redis://…` or `rediss://…` |
| **criteria** | **No** — optional; only `timeout` (default 5s) |
| **criteria_type** | **No** — leave empty; not used by the checker |

### Fields

| Field | Meaning |
|-------|---------|
| **url** | `redis://` or `rediss://` URI |
| **criteria** (JSON, optional) | Timeout override |

```json
{"timeout": 5}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `timeout` | 5 | Socket connect/read timeout (seconds) |

### Backend handling

1. `rules = parse_criteria(item)`.
2. `redis.asyncio.from_url(url, socket_*_timeout=timeout)`.
3. `PING` — **Normal** if truthy response.

### URL examples

```text
redis://192.0.2.10:6379/0
redis://:<password>@192.0.2.10:6379/0
redis://myuser:REDACTED@192.0.2.10:6379/1
rediss://:<password>@192.0.2.10:6380/0
```

Only password (no username): `redis://:password@host:6379/0`  
Encode special characters in the password.

### Success rule

- `PING` returns truthy → **Normal**
- Connection / auth / timeout failure → **Abnormal**

---

## Admin UI tips (new types)

1. Set **check_type** first so the form switches labels and extra fields.
2. **DOCKER**: pick or add a **Docker server**, then set **Container name / ID** (`url`). Criteria JSON is filled automatically on save.
3. **PING / POSTGRESQL / REDIS**: put the host or connection URI in **url**; optional JSON still goes in **criteria** when shown.
4. After changing image packages or compose mounts/caps, **rebuild and recreate** the app container.
