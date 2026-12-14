#!/usr/bin/env bash
# =============================================================================
# config-check.sh — End-user config drift checker (.env + compose.yml)
#
# Compares your local deployment files against the shipped templates (latest
# bundle / release examples) and reports keys / sections / notable lines that
# exist only on one side. Simpler than a full unified diff.
#
# Layout (same level as dbctl.sh):
#   bundle/
#     dbctl.sh
#     config-check.sh    ← this tool
#     .env.example       (optional template next to script)
#     compose.yml        (the reference compose of this bundle)
#
# Usage:
#   ./config-check.sh
#   ./config-check.sh --dir /path/to/deploy
#   ./config-check.sh --env .env --compose compose.yml \
#       --ref-env .env.example --ref-compose /path/to/latest-bundle/compose.yml
#   ./config-check.sh --only env
#   ./config-check.sh --only compose
#   ./config-check.sh -h
#
# Exit codes:
#   0  no drift (or only informational)
#   1  drift found (extras and/or missing vs reference)
#   2  usage / file error
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Deploy root: parent of bundle/ when script lives in bundle/, else cwd
DEFAULT_ROOT="$(cd "${SCRIPT_DIR}/.." 2>/dev/null && pwd || pwd)"

ROOT=""
LOCAL_ENV=""
LOCAL_COMPOSE=""
REF_ENV=""
REF_COMPOSE=""
ONLY="all"   # all | env | compose
QUIET=0

usage() {
  cat <<'EOF'
config-check.sh — compare local .env / compose.yml to release templates

Usage:
  config-check.sh [options]

Options:
  --dir DIR           Deployment directory (default: parent of this script, or .)
  --env PATH          Local .env path
  --compose PATH      Local compose file (compose.yml / docker-compose.yml)
  --ref-env PATH      Reference .env template (.env.example)
  --ref-compose PATH  Reference compose (the compose.yml of the latest bundle)
  --only env|compose  Check only one kind of file
  -q, --quiet         Exit code only; minimal stdout
  -h, --help          Show this help

What is reported:
  • Keys / sections only in LOCAL   (you added, or removed upstream)
  • Keys / sections only in REFERENCE (new in latest template — consider adding)
  • For compose: top-level keys and service names under "services:"

Templates are resolved in order:
  1) explicit --ref-* paths
  2) this script's directory (bundle/)  ← release template
  3) same directory as the local file
  4) --dir / deploy root
EOF
}

log() { [[ "$QUIET" -eq 1 ]] || printf '%s\n' "$*"; }
err() { printf 'error: %s\n' "$*" >&2; }

# --- args --------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) ROOT="${2:-}"; shift 2 ;;
    --env) LOCAL_ENV="${2:-}"; shift 2 ;;
    --compose) LOCAL_COMPOSE="${2:-}"; shift 2 ;;
    --ref-env) REF_ENV="${2:-}"; shift 2 ;;
    --ref-compose) REF_COMPOSE="${2:-}"; shift 2 ;;
    --only)
      ONLY="${2:-}"
      case "$ONLY" in env|compose|all) ;; *)
        err "--only must be env, compose, or all"; exit 2 ;;
      esac
      shift 2
      ;;
    -q|--quiet) QUIET=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      err "unknown option: $1"
      usage >&2
      exit 2
      ;;
  esac
done

ROOT="${ROOT:-$DEFAULT_ROOT}"
if [[ ! -d "$ROOT" ]]; then
  err "directory not found: $ROOT"
  exit 2
fi
ROOT="$(cd "$ROOT" && pwd)"

# --- resolve local paths -----------------------------------------------------
resolve_local_env() {
  if [[ -n "$LOCAL_ENV" ]]; then
    [[ -f "$LOCAL_ENV" ]] || { err "local env not found: $LOCAL_ENV"; exit 2; }
    LOCAL_ENV="$(cd "$(dirname "$LOCAL_ENV")" && pwd)/$(basename "$LOCAL_ENV")"
    return
  fi
  for c in "$ROOT/.env" "$SCRIPT_DIR/../.env" "./.env"; do
    if [[ -f "$c" ]]; then
      LOCAL_ENV="$(cd "$(dirname "$c")" && pwd)/$(basename "$c")"
      return
    fi
  done
  LOCAL_ENV=""
}

resolve_local_compose() {
  if [[ -n "$LOCAL_COMPOSE" ]]; then
    [[ -f "$LOCAL_COMPOSE" ]] || { err "local compose not found: $LOCAL_COMPOSE"; exit 2; }
    LOCAL_COMPOSE="$(cd "$(dirname "$LOCAL_COMPOSE")" && pwd)/$(basename "$LOCAL_COMPOSE")"
    return
  fi
  for c in \
    "$ROOT/compose.yml" \
    "$ROOT/docker-compose.yml" \
    "$ROOT/compose.yaml" \
    "$ROOT/docker-compose.yaml" \
    "$SCRIPT_DIR/../compose.yml" \
    "./compose.yml"
  do
    if [[ -f "$c" ]]; then
      LOCAL_COMPOSE="$(cd "$(dirname "$c")" && pwd)/$(basename "$c")"
      return
    fi
  done
  LOCAL_COMPOSE=""
}

# Prefer the template shipped next to this script (bundle/), then local dir, then root.
# Deploy roots often keep a stale .env.example; bundle/ is the release authority.
pick_ref() {
  # $1 = kind: env|compose
  local kind="$1"
  local explicit="$2"
  local local_file="$3"
  local name_a name_b name_c
  if [[ "$kind" == "env" ]]; then
    name_a=".env.example"
    name_b=""
    name_c=""
  else
    name_a="compose.yml.example"
    name_b="docker-compose.yml.example"
    name_c="compose.yaml.example"
  fi

  if [[ -n "$explicit" ]]; then
    [[ -f "$explicit" ]] || { err "reference not found: $explicit"; exit 2; }
    printf '%s\n' "$(cd "$(dirname "$explicit")" && pwd)/$(basename "$explicit")"
    return
  fi

  local dir candidates=()
  # 1) bundle / script directory (latest release template)
  if [[ "$kind" == "compose" && -f "$SCRIPT_DIR/compose.yml" && "$SCRIPT_DIR/compose.yml" != "$local_file" ]]; then
    candidates+=("$SCRIPT_DIR/compose.yml")
  fi
  candidates+=("$SCRIPT_DIR/$name_a")
  [[ -n "$name_b" ]] && candidates+=("$SCRIPT_DIR/$name_b")
  [[ -n "$name_c" ]] && candidates+=("$SCRIPT_DIR/$name_c")

  # 2) next to the local file being checked
  if [[ -n "$local_file" ]]; then
    dir="$(dirname "$local_file")"
    candidates+=("$dir/$name_a")
    [[ -n "$name_b" ]] && candidates+=("$dir/$name_b")
    [[ -n "$name_c" ]] && candidates+=("$dir/$name_c")
  fi

  # 3) deploy root (--dir)
  candidates+=("$ROOT/$name_a")
  [[ -n "$name_b" ]] && candidates+=("$ROOT/$name_b")
  [[ -n "$name_c" ]] && candidates+=("$ROOT/$name_c")

  local c
  for c in "${candidates[@]}"; do
    if [[ -f "$c" ]]; then
      printf '%s\n' "$(cd "$(dirname "$c")" && pwd)/$(basename "$c")"
      return
    fi
  done
  printf '\n'
}

# --- parsers -----------------------------------------------------------------

# Extract KEY names from a dotenv-style file (no values printed).
# - strips export prefix, ignores comments/blank, supports KEY= and KEY=
# - does not execute the file
extract_env_keys() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  # shellcheck disable=SC2016
  awk '
    BEGIN { FS="=" }
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*$/ { next }
    {
      line=$0
      sub(/\r$/, "", line)
      sub(/^[[:space:]]*export[[:space:]]+/, "", line)
      # skip lines without =
      if (index(line, "=") == 0) next
      key=line
      sub(/=.*/, "", key)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      if (key ~ /^[A-Za-z_][A-Za-z0-9_]*$/) print key
    }
  ' "$file" | sort -u
}

# Top-level YAML keys (simple, indentation-based; no full YAML parser).
# Prints: TOP:<key>  and  SVC:<service_name>
extract_compose_sections() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  awk '
    function ltrim(s) { sub(/^[ \t]+/, "", s); return s }
    function rtrim(s) { sub(/[ \t]+$/, "", s); return s }
    BEGIN { in_services=0 }
    {
      line=$0
      sub(/\r$/, "", line)
      # full-line comments
      if (line ~ /^[ \t]*#/) next
      if (line ~ /^[ \t]*$/) next

      # top-level key: no indent, ends with :
      if (match(line, /^[A-Za-z0-9_.-]+:/)) {
        key=line
        sub(/:.*/, "", key)
        key=rtrim(key)
        print "TOP:" key
        if (key == "services") in_services=1
        else in_services=0
        next
      }

      # service name: exactly 2-space (or 1 tab) indent under services
      if (in_services && match(line, /^[ \t]+[A-Za-z0-9_.-]+:/)) {
        # only one indent level for service id
        indent=line
        sub(/[^ \t].*/, "", indent)
        n=length(indent)
        # treat 2 spaces or 1 tab as service level; deeper = nested
        if (n == 2 || (n == 1 && index(indent, "\t") == 1)) {
          rest=ltrim(line)
          sub(/:.*/, "", rest)
          rest=rtrim(rest)
          if (rest != "") print "SVC:" rest
        }
      }
    }
  ' "$file" | sort -u
}

# Optional: sample of non-key lines only in local (comments with marker patterns)
# Kept minimal — key/section report is the main output.

comm_only_left() {
  # lines only in file1
  comm -23 "$1" "$2"
}

comm_only_right() {
  # lines only in file2
  comm -13 "$1" "$2"
}

DRIFT=0

print_section() {
  local title="$1"
  log ""
  log "── $title"
}

print_list() {
  local label="$1"
  local file="$2"
  local n
  n=$(wc -l < "$file" | tr -d ' ')
  if [[ "$n" -eq 0 ]]; then
    log "  $label: (none)"
    return
  fi
  DRIFT=1
  log "  $label ($n):"
  while IFS= read -r line || [[ -n "$line" ]]; do
    log "    + $line"
  done < "$file"
}

compare_env() {
  local local_f="$1"
  local ref_f="$2"

  print_section ".env"
  log "  local:     $local_f"
  log "  reference: $ref_f"

  local tmp
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/config-check.XXXXXX")"
  # shellcheck disable=SC2064
  trap 'rm -rf "'"$tmp"'"' RETURN

  extract_env_keys "$local_f" >"$tmp/local.keys"
  extract_env_keys "$ref_f" >"$tmp/ref.keys"

  comm_only_left "$tmp/local.keys" "$tmp/ref.keys" >"$tmp/only_local"
  comm_only_right "$tmp/local.keys" "$tmp/ref.keys" >"$tmp/only_ref"

  print_list "Only in LOCAL (extra vs template)" "$tmp/only_local"
  print_list "Only in REFERENCE (missing locally — consider adding)" "$tmp/only_ref"

  local nl nr
  nl=$(wc -l < "$tmp/local.keys" | tr -d ' ')
  nr=$(wc -l < "$tmp/ref.keys" | tr -d ' ')
  log "  totals: local=$nl keys, reference=$nr keys"
}

compare_compose() {
  local local_f="$1"
  local ref_f="$2"

  print_section "compose"
  log "  local:     $local_f"
  log "  reference: $ref_f"

  local tmp
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/config-check.XXXXXX")"
  # shellcheck disable=SC2064
  trap 'rm -rf "'"$tmp"'"' RETURN

  extract_compose_sections "$local_f" >"$tmp/local.sec"
  extract_compose_sections "$ref_f" >"$tmp/ref.sec"

  # Split TOP and SVC for clearer report
  grep '^TOP:' "$tmp/local.sec" | sed 's/^TOP://' | sort -u >"$tmp/local.top" || true
  grep '^TOP:' "$tmp/ref.sec" | sed 's/^TOP://' | sort -u >"$tmp/ref.top" || true
  grep '^SVC:' "$tmp/local.sec" | sed 's/^SVC://' | sort -u >"$tmp/local.svc" || true
  grep '^SVC:' "$tmp/ref.sec" | sed 's/^SVC://' | sort -u >"$tmp/ref.svc" || true

  comm_only_left "$tmp/local.top" "$tmp/ref.top" >"$tmp/only_local_top"
  comm_only_right "$tmp/local.top" "$tmp/ref.top" >"$tmp/only_ref_top"
  comm_only_left "$tmp/local.svc" "$tmp/ref.svc" >"$tmp/only_local_svc"
  comm_only_right "$tmp/local.svc" "$tmp/ref.svc" >"$tmp/only_ref_svc"

  log "  [top-level sections]"
  print_list "Only in LOCAL" "$tmp/only_local_top"
  print_list "Only in REFERENCE" "$tmp/only_ref_top"

  log "  [services]"
  print_list "Only in LOCAL" "$tmp/only_local_svc"
  print_list "Only in REFERENCE" "$tmp/only_ref_svc"
}

# --- main --------------------------------------------------------------------
resolve_local_env
resolve_local_compose

if [[ "$ONLY" == "all" || "$ONLY" == "env" ]]; then
  if [[ -z "$REF_ENV" ]]; then
    REF_ENV="$(pick_ref env "$REF_ENV" "$LOCAL_ENV")"
  else
    REF_ENV="$(pick_ref env "$REF_ENV" "$LOCAL_ENV")"
  fi
fi
if [[ "$ONLY" == "all" || "$ONLY" == "compose" ]]; then
  REF_COMPOSE="$(pick_ref compose "${REF_COMPOSE:-}" "$LOCAL_COMPOSE")"
fi

log "config-check — local vs template"
log "  deploy dir: $ROOT"
log "  script:     $SCRIPT_DIR"

ran=0

if [[ "$ONLY" == "all" || "$ONLY" == "env" ]]; then
  if [[ -z "$LOCAL_ENV" ]]; then
    log ""
    log "── .env"
    log "  skip: no local .env found under $ROOT"
  elif [[ -z "$REF_ENV" ]]; then
    log ""
    log "── .env"
    log "  skip: no reference template (.env.example) found"
    log "  tip: pass --ref-env /path/to/.env.example from the latest release/bundle"
    DRIFT=1
  else
    compare_env "$LOCAL_ENV" "$REF_ENV"
    ran=1
  fi
fi

if [[ "$ONLY" == "all" || "$ONLY" == "compose" ]]; then
  if [[ -z "$LOCAL_COMPOSE" ]]; then
    log ""
    log "── compose"
    log "  skip: no local compose.yml / docker-compose.yml under $ROOT"
  elif [[ -z "$REF_COMPOSE" ]]; then
    log ""
    log "── compose"
    log "  skip: no reference compose (the compose.yml of the latest bundle) found"
    log "  tip: pass --ref-compose /path/to/compose.yml from the latest release/bundle"
    DRIFT=1
  else
    compare_compose "$LOCAL_COMPOSE" "$REF_COMPOSE"
    ran=1
  fi
fi

log ""
if [[ "$DRIFT" -eq 0 ]]; then
  log "Result: no key/section drift detected${ran:+ (checked)}."
  exit 0
else
  log "Result: differences found (see lists above)."
  log "Note: value changes for the same key are not listed — only presence of keys/sections."
  exit 1
fi
