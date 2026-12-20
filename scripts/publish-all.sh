#!/usr/bin/env bash
# Complete Uptime Guard release from an already-promoted and committed VERSION:
# validate -> publish GHCR + Docker Hub -> create GitHub Release/tag.
#
# Usage:
#   ./scripts/publish-all.sh [1.2.3]
#
# Requirements:
#   git, docker, make, python3, zip, gh
#   Docker login for ghcr.io and Docker Hub (unless registry credentials are supplied)
#   gh auth login with repo write permission
#
# The version must already be promoted, release-prepared, and committed. The final
# release-tag step pushes main if needed and creates the GitHub Release/tag through
# the Releases API, avoiding the tag-push image workflow.

set -euo pipefail

VERSION=""
DRY_RUN=0
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

usage() {
  cat <<EOF
Usage: $0 [version] [--dry-run]

Publishes the already-committed VERSION to GHCR and Docker Hub, then calls
make release-tag to push committed main (if needed) and create the GitHub
Release/tag with the deployment bundle.

Run make promote-version VERSION=x.y.z, make release-prep, and commit the
release metadata before running this command.

Examples:
  $0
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

FILE_VERSION="$(tr -d '[:space:]' < VERSION)"
FILE_VERSION="${FILE_VERSION#v}"
FILE_VERSION="${FILE_VERSION#V}"
if [[ -z "$VERSION" ]]; then
  VERSION="$FILE_VERSION"
fi
VERSION="${VERSION#v}"
VERSION="${VERSION#V}"

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version: $VERSION" >&2
  exit 2
fi
if [[ "$VERSION" != "$FILE_VERSION" ]]; then
  echo "Requested version $VERSION does not match VERSION file value $FILE_VERSION." >&2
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
if ! git merge-base --is-ancestor "$REMOTE_HEAD" "$LOCAL_HEAD"; then
  echo "Local main is behind or diverged from origin/main." >&2
  echo "Run 'git pull --ff-only origin main' and review the result before retrying." >&2
  exit 1
fi

"$ROOT_DIR/scripts/sync-version.sh" --check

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
if git show-ref --verify --quiet "refs/tags/$TAG"; then
  echo "Local tag $TAG already exists; refusing to reuse it." >&2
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
  echo "[dry-run] Would run: make release-prep"
  echo "[dry-run] Would publish $TAG and latest to GHCR and Docker Hub"
  echo "[dry-run] Would run: make release-tag VERSION=$VERSION"
  echo "[dry-run] release-tag builds uptime-guard-bundle.zip, pushes committed main if needed, and creates GitHub Release/tag $TAG"
  exit 0
fi

echo ">>> Running release-prep ..."
make release-prep
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Release preparation changed tracked files." >&2
  echo "Review, commit the generated release metadata, and retry publish-all." >&2
  git status --short
  exit 1
fi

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
    "REFRESH_BUNDLE_ENV=0"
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

echo ">>> Creating GitHub Release/tag through the shared release-tag target ..."
BUNDLE_APP_IMAGE="ghcr.io/$(printf '%s' "$GHCR_NAMESPACE" | tr '[:upper:]' '[:lower:]')/uptime-guard-app:$VERSION" \
BUNDLE_WEB_IMAGE="ghcr.io/$(printf '%s' "$GHCR_NAMESPACE" | tr '[:upper:]' '[:lower:]')/uptime-guard-web:$VERSION" \
  make release-tag VERSION="$VERSION"

echo
echo ">>> Release completed."
echo "    Version:   $VERSION"
echo "    GHCR:      ghcr.io/$GHCR_NAMESPACE/uptime-guard-{app,web}:$VERSION and :latest"
echo "    DockerHub: docker.io/$DOCKERHUB_NAMESPACE/uptime-guard-{app,web}:$VERSION and :latest"
echo "    Release:   https://github.com/$REPO/releases/tag/$TAG"
