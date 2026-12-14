#!/usr/bin/env bash
# Render bundle/.env.example (and optionally bundle/.env) from bundle/.env.template.
# The bundle is for end users: only PUBLIC inputs are used. The tracked deploy/build-vars.json supplies the
# UPTIME_GUARD_* image references; deploy/build-vars.local.json (secrets, personal hosts) and the build-mode layer are
# never read, and every other value in the template is a literal end-user default. A {{placeholder}} left in the
# output is an error.
#
# Usage:
#   scripts/render-bundle-env.sh              # → bundle/.env.example
#   scripts/render-bundle-env.sh --env        # also write bundle/.env (git-ignored)
#   scripts/render-bundle-env.sh --check      # fail when bundle/.env.example is stale (image registry/namespace ignored)
#   BUNDLE_APP_IMAGE=ghcr.io/me/uptime-guard-app:1.2.3 BUNDLE_WEB_IMAGE=... scripts/render-bundle-env.sh
#       (the image references that were really built/published win over the build-vars; release-images.sh
#        does this, so the bundle never points at a tag that was not pushed)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"
export ROOT_DIR DEPLOY_DIR

# shellcheck source=../deploy/utils.sh
source "$DEPLOY_DIR/utils.sh"

WRITE_ENV=0
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --env) WRITE_ENV=1 ;;
    --check) CHECK=1 ;;
    -h|--help)
      echo "Usage: scripts/render-bundle-env.sh [--env | --check]"
      exit 0
      ;;
  esac
done

TEMPLATE="$ROOT_DIR/bundle/.env.template"
OUT_EXAMPLE="$ROOT_DIR/bundle/.env.example"
OUT_ENV="$ROOT_DIR/bundle/.env"

[[ -f "$TEMPLATE" ]] || { echo "render-bundle-env: missing $TEMPLATE" >&2; exit 1; }

_out_tmp="$(mktemp)"
_override=""
trap 'rm -f "$_out_tmp" "$_override"' EXIT

# The template may only name the image references; any other {{placeholder}} would pull a developer value into the bundle.
if _bad="$(grep -oE '\{\{[^}]*\}\}' "$TEMPLATE" | grep -vE '^\{\{(UPTIME_GUARD_IMAGE|UPTIME_GUARD_WEB_IMAGE)\}\}$' | sort -u)" && [[ -n "$_bad" ]]; then
  echo "render-bundle-env: $TEMPLATE renders developer values: $(echo $_bad)" >&2
  echo "  only {{UPTIME_GUARD_IMAGE}} / {{UPTIME_GUARD_WEB_IMAGE}} may be placeholders; use literal end-user defaults for everything else." >&2
  exit 1
fi

# Public inputs only: never the local layer, never the build-mode layer.
cfg=(-c "$DEPLOY_DIR/build-vars.json")

if [[ -n "${BUNDLE_APP_IMAGE:-}" || -n "${BUNDLE_WEB_IMAGE:-}" ]]; then
  _override="$(mktemp)"
  python3 - "$_override" <<'PY'
import json, os, sys

out = {}
if os.environ.get("BUNDLE_APP_IMAGE"):
    out["UPTIME_GUARD_IMAGE"] = os.environ["BUNDLE_APP_IMAGE"]
if os.environ.get("BUNDLE_WEB_IMAGE"):
    out["UPTIME_GUARD_WEB_IMAGE"] = os.environ["BUNDLE_WEB_IMAGE"]
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(out, fh)
PY
  cfg+=(-c "$_override")  # last layer wins
fi

echo ">>> render-bundle-env: layers"
printf '    %s\n' "${cfg[@]}"

# Write via temp then install: some environments mishandle in-place write under bundle/.
render_config "${cfg[@]}" -t "$TEMPLATE" -o "$_out_tmp"

if grep -nE '\{\{[^}]*\}\}' "$_out_tmp" >&2; then
  echo "render-bundle-env: unresolved {{placeholder}} above. The bundle may only render UPTIME_GUARD_IMAGE / UPTIME_GUARD_WEB_IMAGE" >&2
  echo "  (set them in deploy/build-vars.json or pass BUNDLE_APP_IMAGE / BUNDLE_WEB_IMAGE); use literal defaults for everything else." >&2
  exit 1
fi

if [[ "$CHECK" == 1 ]]; then
  # Compare without the registry/namespace of the two image references: release-images.sh renders the real ones.
  _norm() { sed -E 's#^(UPTIME_GUARD_(WEB_)?IMAGE)=.*:([^:/]*)$#\1=<image>:\3#' "$1"; }
  if diff <(_norm "$OUT_EXAMPLE") <(_norm "$_out_tmp") >/tmp/render-bundle-env.diff.$$ 2>&1; then
    rm -f /tmp/render-bundle-env.diff.$$
    echo ">>> bundle/.env.example is up to date"
    exit 0
  fi
  echo "render-bundle-env: bundle/.env.example is out of date with bundle/.env.template / build-vars (run: make bundle-env):" >&2
  cat /tmp/render-bundle-env.diff.$$ >&2; rm -f /tmp/render-bundle-env.diff.$$
  exit 1
fi

cp -f "$_out_tmp" "$OUT_EXAMPLE"
echo ">>> wrote $OUT_EXAMPLE"

if [[ "$WRITE_ENV" == 1 ]]; then
  cp -f "$_out_tmp" "$OUT_ENV"
  echo ">>> wrote $OUT_ENV (local; do not commit)"
fi