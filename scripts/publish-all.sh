#!/usr/bin/env bash
# Publish Uptime-Guard images to both GHCR and Docker Hub.
# Tags: <version> and latest
#
# Usage:
#   ./scripts/publish-all.sh 0.0.3                 # promote version + publish
#   ./scripts/publish-all.sh 0.0.3 --dry-run
#   ./scripts/publish-all.sh                       # use current VERSION file
#   ./scripts/publish-all.sh --dry-run
#
# Credentials are optional (script uses existing docker login if not set).

set -euo pipefail

VERSION=""
DRY_RUN=0
PROMOTE=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      cat <<EOF
Usage: $0 [<version>] [--dry-run]

  <version>   Optional. If given, runs promote-version.sh first
              (updates VERSION + deploy/build-vars.json).
              If omitted, uses the current value in the VERSION file.

Examples:
  $0 0.0.3
  $0 0.0.3 --dry-run
  $0                  # publish whatever is already in VERSION
EOF
      exit 0
      ;;
    *)
      if [[ -z "$VERSION" && "$arg" != --* ]]; then
        VERSION="$arg"
        PROMOTE=1
      else
        echo "Unknown argument: $arg" >&2
        exit 1
      fi
      ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# ---------------------------------------------------------------
# Optional credentials
# ---------------------------------------------------------------
GHCR_NAMESPACE="${GHCR_NAMESPACE:-sakura-osa}"
GHCR_USERNAME="${GHCR_USERNAME:-sakura-osa}"
GHCR_TOKEN="${GHCR_TOKEN:-}"

DOCKERHUB_NAMESPACE="${DOCKERHUB_NAMESPACE:-sakuraosa}"
DOCKERHUB_USERNAME="${DOCKERHUB_USERNAME:-$DOCKERHUB_NAMESPACE}"
DOCKERHUB_PASSWORD="${DOCKERHUB_PASSWORD:-}"

# ---------------------------------------------------------------
# 1. Version handling
# ---------------------------------------------------------------
if [[ $PROMOTE -eq 1 ]]; then
  echo ">>> Promoting version to $VERSION ..."
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "[dry-run] bash scripts/promote-version.sh $VERSION"
  else
    bash scripts/promote-version.sh "$VERSION"
  fi
else
  # Use whatever is currently in the VERSION file
  VERSION="$(tr -d '[:space:]' < VERSION)"
  echo ">>> Using existing VERSION: $VERSION"
fi

if [[ -z "$VERSION" ]]; then
  echo "Error: VERSION is empty" >&2
  exit 1
fi

echo ">>> Publishing version $VERSION (+ latest) to GHCR and Docker Hub"
[[ $DRY_RUN -eq 1 ]] && echo ">>> DRY-RUN mode – no real push"

# ---------------------------------------------------------------
# 2. Common preparation
# ---------------------------------------------------------------
echo ">>> Running release-prep..."
if [[ $DRY_RUN -eq 0 ]]; then
  make release-prep
else
  echo "[dry-run] make release-prep"
fi

# ---------------------------------------------------------------
# Helper
# ---------------------------------------------------------------
push_registry() {
  local provider="$1"
  local namespace="$2"
  local username="$3"
  local secret="$4"
  local host="$5"

  echo ""
  echo "============================================================"
  echo ">>> Publishing to $provider ($host/$namespace)"
  echo "============================================================"

  if [[ $DRY_RUN -eq 1 ]]; then
    echo "[dry-run] would run:"
    echo "  REGISTRY_PROVIDER=$provider \\"
    echo "  REGISTRY_NAMESPACE=$namespace \\"
    echo "  IMAGE_TAG=$VERSION \\"
    [[ -n "$username" ]] && echo "  REGISTRY_USERNAME=$username \\"
    [[ -n "$secret" ]] && echo "  REGISTRY_TOKEN=*** \\" && echo "  REGISTRY_PASSWORD=*** \\"
    echo "  make release-$provider"
  else
    local -a env_vars=(
      "REGISTRY_PROVIDER=$provider"
      "REGISTRY_NAMESPACE=$namespace"
      "IMAGE_TAG=$VERSION"
    )
    [[ -n "$username" ]] && env_vars+=("REGISTRY_USERNAME=$username")
    [[ -n "$secret" ]] && env_vars+=("REGISTRY_TOKEN=$secret" "REGISTRY_PASSWORD=$secret")

    env "${env_vars[@]}" make "release-$provider"
  fi

  # Re-tag as latest
  local ns_lower
  ns_lower=$(echo "$namespace" | tr '[:upper:]' '[:lower:]')
  local app_image="$host/$ns_lower/uptime-guard-app"
  local web_image="$host/$ns_lower/uptime-guard-web"

  for img in "$app_image" "$web_image"; do
    echo ">>> Tagging $img:$VERSION → $img:latest"
    if [[ $DRY_RUN -eq 0 ]]; then
      docker tag  "${img}:${VERSION}"  "${img}:latest"
      docker push "${img}:latest"
    else
      echo "[dry-run] docker tag  ${img}:${VERSION}  ${img}:latest"
      echo "[dry-run] docker push ${img}:latest"
    fi
  done
}

# ---------------------------------------------------------------
# 3. Push to both registries
# ---------------------------------------------------------------
push_registry "ghcr"      "$GHCR_NAMESPACE"      "$GHCR_USERNAME"      "$GHCR_TOKEN"      "ghcr.io"
push_registry "dockerhub" "$DOCKERHUB_NAMESPACE" "$DOCKERHUB_USERNAME" "$DOCKERHUB_PASSWORD" "docker.io"

echo ""
echo ">>> Done."
echo "    Version:   $VERSION"
echo "    GHCR:      ghcr.io/$GHCR_NAMESPACE/uptime-guard-{app,web}:$VERSION  and  :latest"
echo "    DockerHub: docker.io/$DOCKERHUB_NAMESPACE/uptime-guard-{app,web}:$VERSION  and  :latest"
echo ""
echo "Remember to commit the version change if you promoted:"
echo "  git add VERSION deploy/build-vars.json bundle/.env.example"
echo "  git commit -m \"chore: release $VERSION\""
echo "  git tag v$VERSION"
