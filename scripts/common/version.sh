#!/usr/bin/env bash
# Shared project version helpers. Source from other scripts:
#
#   source "$ROOT_DIR/scripts/common/version.sh"
#   ver="$(read_project_version "$ROOT_DIR")"
#
# Single source of truth for the app version is the root VERSION file (one line,
# optional leading "v"). build-vars and image stamps are derived from it via
# scripts/sync-version.sh / release-images.sh / with-build-metadata.sh.
# Safe for local private use and for GitHub Actions (CI can also export
# APP_VERSION from a git tag; env wins over the file).

# Read VERSION from repo root. Prints the bare semver (no leading "v"). Empty if missing.
read_project_version() {
  local root="${1:-.}"
  local file="$root/VERSION"
  local raw=""
  if [[ ! -f "$file" ]]; then
    return 0
  fi
  # first non-empty, non-comment line
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    raw="$line"
    break
  done <"$file"
  raw="${raw#v}"
  raw="${raw#V}"
  printf '%s' "$raw"
}

# True if string looks like a usable version (non-empty, no spaces, not a template).
version_is_usable() {
  local v="${1:-}"
  [[ -n "$v" && "$v" != *[[:space:]]* && "$v" != \{\{*\} ]]
}
