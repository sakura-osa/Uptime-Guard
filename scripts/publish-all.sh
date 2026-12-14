#!/usr/bin/env bash
# Complete Uptime Guard release:
# promote version -> validate -> publish GHCR + Docker Hub -> bundle -> commit/push
# -> create GitHub Release (without triggering the image-build workflow).
#
# Usage:
#   ./scripts/publish-all.sh 1.2.3
#
# Requirements:
#   git, docker, make, python3, zip, gh
#   Docker login for ghcr.io and Docker Hub (unless registry credentials are supplied)
#   gh auth login with repo write permission
#
# The GitHub Release is created through the Releases API after images are published.
# This intentionally does NOT push a Git tag: .github/workflows/release.yml listens
# for tag pushes and would rebuild/re-push GHCR images that this script just published.

set -euo pipefail

VERSION=""
DRY_RUN=0
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

usage() {
  cat <<EOF
Usage: $0 <version> [--dry-run]

Runs the complete release pipeline:
  1. Validate clean main branch and release prerequisites.
  2. Promote VERSION and synchronize deploy/build-vars.json.
  3. Run release-prep and publish version + latest to GHCR and Docker Hub.
  4. Build uptime-guard-bundle.zip.
  5. Commit release metadata and push main.
  6. Create GitHub Release v<version> and upload the bundle.

The release is created via gh release create (not by pushing a tag), avoiding
the tag-push workflow's duplicate GHCR build and push.

Examples:
  $0 1.2.3
  $0 1.2.3 --dry-run
EOF
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      if [[ -z "$VERSION" ]]; then
        VERSION="${arg#v}"
        VERSION="${VERSION#V}"
      else
        echo "Unknown argument: $arg" >&2
        usage >&2
        exit 2
      fi
      ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  usage >&2
  exit 2
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version: $VERSION" >&2
  exit 2
fi

for cmd in git docker make python3 zip gh; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "Required command not found: $cmd" >&2
    exit 1
  }
done

BRANCH="$(git branch --show-current)"
if [[ "$BRANCH" != "main" ]]; then
  echo "Refusing release from branch '$BRANCH'; switch to main first." >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree is not clean. Commit, stash, or revert local changes first." >&2
  git status --short
  exit 1
fi

git fetch origin main --tags
LOCAL_HEAD="$(git rev-parse HEAD)"
REMOTE_HEAD="$(git rev-parse origin/main)"
if [[ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]]; then
  echo "Local main is not exactly aligned with origin/main." >&2
  echo "Local:  $LOCAL_HEAD"
  echo "Origin: $REMOTE_HEAD"
  echo "Run 'git pull --ff-only origin main' and retry." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "GitHub CLI is not authenticated. Run: gh auth login" >&2
  exit 1
fi

REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
TAG="v$VERSION"
if gh release view "$TAG" >/dev/null 2>&1; then
  echo "GitHub Release $TAG already exists; refusing to overwrite it." >&2
  exit 1
fi
if git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null 2>&1; then
  echo "Remote tag $TAG already exists; refusing to reuse it." >&2
  exit 1
fi

GHCR_NAMESPACE="${GHCR_NAMESPACE:-sakura-osa}"
GHCR_USERNAME="${GHCR_USERNAME:-sakura-osa}"
GHCR_TOKEN="${GHCR_TOKEN:-}"
DOCKERHUB_NAMESPACE="${DOCKERHUB_NAMESPACE:-sakuraosa}"
DOCKERHUB_USERNAME="${DOCKERHUB_USERNAME:-$DOCKERHUB_NAMESPACE}"
DOCKERHUB_PASSWORD="${DOCKERHUB_PASSWORD:-}"

echo ">>> Release target: $REPO / main / $TAG"
echo ">>> Preflight passed."

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Would promote VERSION to $VERSION"
  echo "[dry-run] Would run: make release-prep"
  echo "[dry-run] Would publish $TAG and latest to GHCR and Docker Hub"
  echo "[dry-run] Would build uptime-guard-bundle.zip"
  echo "[dry-run] Would commit VERSION, deploy/build-vars.json, bundle/.env.example"
  echo "[dry-run] Would push main and create GitHub Release $TAG (no tag push)"
  exit 0
fi

# Promote before release preparation. promote-version.sh refuses to overwrite edits.
echo ">>> Promoting version to $VERSION ..."
bash scripts/promote-version.sh "$VERSION"

echo ">>> Running release-prep ..."
make release-prep

push_registry() {
  local provider="$1"
  local namespace="$2"
  local username="$3"
  local secret="$4"
  local host="$5"

  echo
  echo "============================================================"
  echo ">>> Publishing to $provider ($host/$namespace)"
  echo "============================================================"

  local -a env_vars=(
    "REGISTRY_PROVIDER=$provider"
    "REGISTRY_NAMESPACE=$namespace"
    "IMAGE_TAG=$VERSION"
  )
  [[ -n "$username" ]] && env_vars+=("REGISTRY_USERNAME=$username")
  [[ -n "$secret" ]] && env_vars+=("REGISTRY_TOKEN=$secret" "REGISTRY_PASSWORD=$secret")
  env "${env_vars[@]}" make "release-$provider"

  local ns_lower app_image web_image
  ns_lower="$(printf '%s' "$namespace" | tr '[:upper:]' '[:lower:]')"
  app_image="$host/$ns_lower/uptime-guard-app"
  web_image="$host/$ns_lower/uptime-guard-web"

  for img in "$app_image" "$web_image"; do
    echo ">>> Tagging $img:$VERSION -> $img:latest"
    docker tag "${img}:${VERSION}" "${img}:latest"
    docker push "${img}:latest"
  done
}

push_registry ghcr "$GHCR_NAMESPACE" "$GHCR_USERNAME" "$GHCR_TOKEN" ghcr.io
push_registry dockerhub "$DOCKERHUB_NAMESPACE" "$DOCKERHUB_USERNAME" "$DOCKERHUB_PASSWORD" docker.io

# Ensure the bundle references the exact version just published.
export BUNDLE_APP_IMAGE="ghcr.io/$(printf '%s' "$GHCR_NAMESPACE" | tr '[:upper:]' '[:lower:]')/uptime-guard-app:$VERSION"
export BUNDLE_WEB_IMAGE="ghcr.io/$(printf '%s' "$GHCR_NAMESPACE" | tr '[:upper:]' '[:lower:]')/uptime-guard-web:$VERSION"
bash scripts/render-bundle-env.sh
make bundle-zip

BUNDLE="$ROOT_DIR/uptime-guard-bundle.zip"
[[ -s "$BUNDLE" ]] || { echo "Bundle was not created: $BUNDLE" >&2; exit 1; }

# Only stage release-generated, tracked metadata. Never stage unrelated files.
git add VERSION deploy/build-vars.json bundle/.env.example
if git diff --cached --quiet; then
  echo "No release metadata changes to commit." >&2
  exit 1
fi
git diff --cached --check
git commit -m "chore: release $VERSION"

echo ">>> Pushing main ..."
git push origin main

echo ">>> Creating GitHub Release $TAG ..."
gh release create "$TAG" \
  --repo "$REPO" \
  --target main \
  --title "$TAG" \
  --generate-notes \
  "$BUNDLE#Uptime Guard deployment bundle"

echo
echo ">>> Release completed."
echo "    Version:   $VERSION"
echo "    GHCR:      ghcr.io/$GHCR_NAMESPACE/uptime-guard-{app,web}:$VERSION and :latest"
echo "    DockerHub: docker.io/$DOCKERHUB_NAMESPACE/uptime-guard-{app,web}:$VERSION and :latest"
echo "    Release:   https://github.com/$REPO/releases/tag/$TAG"
