#!/usr/bin/env bash
# Promote the project version and synchronize generated build metadata.
#
# Usage:
#   bash scripts/promote-version.sh 1.2.3
#
# This script updates VERSION and deploy/build-vars.json only.
# It does not commit, tag, push, build, or publish anything.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
VERSION_FILE="$ROOT_DIR/VERSION"
VARS_FILE="$ROOT_DIR/deploy/build-vars.json"

usage() {
  cat <<'EOF'
Usage: bash scripts/promote-version.sh <version>

Examples:
  bash scripts/promote-version.sh 1.2.3
  bash scripts/promote-version.sh 1.2.3-rc.1

Updates root VERSION and synchronizes deploy/build-vars.json.
The script does not commit, tag, push, build, or publish.
EOF
}

if [[ $# -ne 1 || "$1" == "-h" || "$1" == "--help" ]]; then
  usage
  [[ $# -eq 1 ]] && exit 0
  exit 2
fi

NEW_VERSION="${1#v}"
NEW_VERSION="${NEW_VERSION#V}"

# Accept SemVer core versions with optional prerelease and build metadata.
if [[ ! "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  echo "promote-version: invalid version: $1" >&2
  echo "Expected a version like 1.2.3, optionally with prerelease/build metadata." >&2
  exit 2
fi

if [[ ! -f "$VERSION_FILE" || ! -f "$VARS_FILE" ]]; then
  echo "promote-version: run this script from a complete Uptime-Guard repository." >&2
  exit 1
fi

if ! git -C "$ROOT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "promote-version: Git repository not found." >&2
  exit 1
fi

# Avoid overwriting an in-progress edit to either file.
for file in VERSION deploy/build-vars.json; do
  if ! git -C "$ROOT_DIR" diff --quiet HEAD -- "$file"; then
    echo "promote-version: $file has local changes; commit or revert them first." >&2
    exit 1
  fi
done

CURRENT_VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
CURRENT_VERSION="${CURRENT_VERSION#v}"
CURRENT_VERSION="${CURRENT_VERSION#V}"

if [[ "$CURRENT_VERSION" == "$NEW_VERSION" ]]; then
  echo "promote-version: version is already $NEW_VERSION; checking synchronization."
else
  echo "promote-version: $CURRENT_VERSION -> $NEW_VERSION"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/uptime-guard-promote-version.XXXXXX")"
cp -p "$VERSION_FILE" "$TMP_DIR/VERSION"
cp -p "$VARS_FILE" "$TMP_DIR/build-vars.json"
UPDATED=0

cleanup() {
  status=$?
  if [[ $status -ne 0 && $UPDATED -eq 1 ]]; then
    cp -p "$TMP_DIR/VERSION" "$VERSION_FILE"
    cp -p "$TMP_DIR/build-vars.json" "$VARS_FILE"
    echo "promote-version: restored original version files after failure." >&2
  fi
  rm -rf "$TMP_DIR"
  exit "$status"
}
trap cleanup EXIT

UPDATED=1
printf '%s\n' "$NEW_VERSION" > "$VERSION_FILE"

"$ROOT_DIR/scripts/sync-version.sh"
"$ROOT_DIR/scripts/sync-version.sh" --check
git -C "$ROOT_DIR" diff --check -- VERSION deploy/build-vars.json

echo
echo "promote-version: prepared version $NEW_VERSION."
echo "Review the changes below, then commit them when ready:"
git -C "$ROOT_DIR" --no-pager diff -- VERSION deploy/build-vars.json
