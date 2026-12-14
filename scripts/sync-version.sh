#!/usr/bin/env bash
# Sync the single source of truth (root VERSION) into deploy/build-vars.json
# so template rendering ({{version}}, image refs, .env, etc.) stays consistent.
#
# Usage:
#   scripts/sync-version.sh           # write VERSION -> build-vars.json
#   scripts/sync-version.sh --check   # exit 1 if build-vars version (or image tags) drift
#   scripts/sync-version.sh --print   # print VERSION only (for CI / make)
#
# CI (GitHub Actions) can:
#   - run this before render / release-images
#   - or set APP_VERSION from github.ref_name and still run --check after writing VERSION
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=common/version.sh
source "$ROOT_DIR/scripts/common/version.sh"

VARS_FILE="$ROOT_DIR/deploy/build-vars.json"
MODE="sync"

usage() {
  cat <<'EOF'
Usage: scripts/sync-version.sh [--check|--print|-h]

  (default)  Read root VERSION and update deploy/build-vars.json:
               - "version"
               - tag suffix of UPTIME_GUARD_IMAGE / UPTIME_GUARD_WEB_IMAGE (if present)
  --check    Verify build-vars match VERSION; non-zero exit on drift (CI-friendly)
  --print    Print the bare version from VERSION and exit
  -h         This help
EOF
}

for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    --print) MODE="print" ;;
    -h | --help | help)
      usage
      exit 0
      ;;
    *)
      echo "sync-version: unknown argument: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

VERSION="$(read_project_version "$ROOT_DIR")"
if ! version_is_usable "$VERSION"; then
  echo "sync-version: root VERSION is missing or empty (expected a single line like 1.2.3)" >&2
  exit 1
fi

if [[ "$MODE" == "print" ]]; then
  printf '%s\n' "$VERSION"
  exit 0
fi

if [[ ! -f "$VARS_FILE" ]]; then
  echo "sync-version: $VARS_FILE not found" >&2
  exit 1
fi

# Python is always available in this project's environment; avoids requiring jq for JSON edits.
apply_or_check() {
  local mode="$1"
  python3 - "$VARS_FILE" "$VERSION" "$mode" <<'PY'
import json, sys
from pathlib import Path

path = Path(sys.argv[1])
version = sys.argv[2]
mode = sys.argv[3]  # sync | check

data = json.loads(path.read_text(encoding="utf-8"))
if not isinstance(data, dict):
    sys.stderr.write("sync-version: build-vars.json root must be an object\n")
    sys.exit(1)

errors = []
current = str(data.get("version") or "").strip().lstrip("vV")
if current != version:
    errors.append(f'version: {current!r} != VERSION {version!r}')

image_keys = ("UPTIME_GUARD_IMAGE", "UPTIME_GUARD_WEB_IMAGE")
expected_tags = {}
for key in image_keys:
    val = data.get(key)
    if not isinstance(val, str) or not val.strip():
        continue
    # Replace only the tag after the last ':' when it looks like name:tag (not host:port alone).
    if ":" not in val:
        continue
    base, _, tag = val.rpartition(":")
    if not base or "/" not in base:
        # e.g. bare host:port without a path — leave alone
        continue
    expected_tags[key] = f"{base}:{version}"
    if tag != version:
        errors.append(f'{key} tag: {tag!r} != VERSION {version!r}')

if mode == "check":
    if errors:
        sys.stderr.write("sync-version: drift detected (run scripts/sync-version.sh to fix):\n")
        for e in errors:
            sys.stderr.write(f"  - {e}\n")
        sys.exit(1)
    print(f"sync-version: OK (version={version})")
    sys.exit(0)

# sync
data["version"] = version
for key, new_val in expected_tags.items():
    data[key] = new_val

text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
path.write_text(text, encoding="utf-8")
print(f"sync-version: wrote version={version} -> {path}")
for key in expected_tags:
    print(f"  {key}={data[key]}")
PY
}

apply_or_check "$MODE"
