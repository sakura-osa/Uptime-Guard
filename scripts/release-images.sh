#!/usr/bin/env bash
# Build and publish the backend and web images to a registry (GHCR or Docker Hub).
# Configuration: environment variables, then the merged build vars (deploy/build-vars.json <
# deploy/build-vars.local.json; put credentials in the git-ignored local file).
# Variables that are already set in the environment WIN over the build vars, so
#   REGISTRY_PROVIDER=dockerhub ./scripts/release-images.sh     (or `make release-dockerhub`)
# behaves as written even when the build vars say ghcr. The files are parsed, never executed.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

die() {
  echo "release-images: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  scripts/release-images.sh [options] [all|backend|web]

Options:
  --no-push    build only
  --dry-run    print the docker commands instead of running them (no login either)
  -h, --help   this help

Configuration (environment variables win over the build vars in deploy/build-vars*.json):
  REGISTRY_PROVIDER     ghcr|dockerhub          (default: ghcr)
  REGISTRY_HOST         custom registry host    (default: ghcr.io or docker.io)
  REGISTRY_NAMESPACE    organisation or user    (required; names are lower-cased)
  REGISTRY_USERNAME     docker login user       (optional; without it you must already be logged in)
  REGISTRY_PASSWORD     docker login password or token
  REGISTRY_TOKEN        alternative to REGISTRY_PASSWORD
  IMAGE_TAG             tag to publish          (default: latest)
  APP_IMAGE_NAME        backend image name      (default: uptime-guard-app)
  WEB_IMAGE_NAME        web image name          (default: uptime-guard-web)
  BACKEND_IMAGE         full backend image name (overrides the computed one)
  WEB_IMAGE             full web image name     (overrides the computed one)
  APP_VERSION           version stamped into the images (default: root VERSION file,
                        then IMAGE_TAG without leading v if not "latest",
                        then deploy/build-vars.json "version")
  BUILD_TIME            build timestamp stamped into the images (default: now, UTC)
  HTTP_PROXY / HTTPS_PROXY / NO_PROXY   forwarded to docker build when set
  PG_CLIENT_MAJOR       PostgreSQL client major installed in the backend image for the data-management
                        worker (default: the Dockerfile's, 18); must be >= your database server's major
  REFRESH_BUNDLE_ENV    1 (default): after building both images, re-render bundle/.env.example so it references
                        exactly the images built here; 0 skips it

The data-management worker (compose service dm-worker) runs from the BACKEND image, so there is no separate
worker image: the backend image is verified to contain it (module + PostgreSQL tools) before anything is pushed.

Examples:
  REGISTRY_NAMESPACE=my-org IMAGE_TAG=1.2.3 scripts/release-images.sh all
  REGISTRY_PROVIDER=dockerhub REGISTRY_NAMESPACE=my-user scripts/release-images.sh web
  scripts/release-images.sh --dry-run all
EOF
}

# ---- load the release settings from the merged build vars; the environment keeps priority ------
# Layers (later wins): deploy/build-vars.json < deploy/build-vars.local.json.
# Only non-empty values of the keys below are used. IMAGE_TAG falls back to the build var "version".
# REGISTRY_HOST is ignored when the environment picked a different REGISTRY_PROVIDER than the build vars
# (otherwise `make release-dockerhub` would push to the ghcr.io host named in the build vars).
load_build_vars() {
  local key val
  while IFS= read -r -d '' key && IFS= read -r -d '' val; do
    if [[ -z "${!key+x}" ]]; then
      printf -v "$key" '%s' "$val"
      export "${key?}"
    fi
  done < <(python3 - "$ROOT_DIR/deploy" <<'PY'
import json, os, sys

deploy = sys.argv[1]
merged = {}
for name in ("build-vars.json", "build-vars.local.json"):
    path = os.path.join(deploy, name)
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            merged.update(data)

KEYS = ("REGISTRY_PROVIDER", "REGISTRY_HOST", "REGISTRY_NAMESPACE", "REGISTRY_USERNAME", "REGISTRY_PASSWORD",
        "REGISTRY_TOKEN", "IMAGE_TAG", "APP_IMAGE_NAME", "WEB_IMAGE_NAME")
out = {k: str(merged[k]) for k in KEYS if merged.get(k) not in (None, "")}
if "IMAGE_TAG" not in out and merged.get("version") not in (None, ""):
    out["IMAGE_TAG"] = str(merged["version"])
env_provider = os.environ.get("REGISTRY_PROVIDER")
if env_provider and out.get("REGISTRY_PROVIDER") and env_provider != out["REGISTRY_PROVIDER"]:
    out.pop("REGISTRY_HOST", None)
for k, v in out.items():
    sys.stdout.buffer.write(k.encode() + b"\0" + v.encode() + b"\0")
PY
  )
}

PUSH=1
DRY_RUN=0
TARGET="all"
for arg in "$@"; do
  case "$arg" in
    --no-push) PUSH=0 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help | help)
      usage
      exit 0
      ;;
    all | backend | web) TARGET="$arg" ;;
    *)
      usage >&2
      exit 1
      ;;
  esac
done

load_build_vars

REGISTRY_PROVIDER="${REGISTRY_PROVIDER:-ghcr}"
case "$REGISTRY_PROVIDER" in
  ghcr) REGISTRY_HOST="${REGISTRY_HOST:-ghcr.io}" ;;
  dockerhub) REGISTRY_HOST="${REGISTRY_HOST:-docker.io}" ;;
  *) die "unsupported REGISTRY_PROVIDER='$REGISTRY_PROVIDER' (expected ghcr|dockerhub)" ;;
esac

REGISTRY_NAMESPACE="${REGISTRY_NAMESPACE:-}"
REGISTRY_USERNAME="${REGISTRY_USERNAME:-}"
REGISTRY_PASSWORD="${REGISTRY_PASSWORD:-}"
REGISTRY_TOKEN="${REGISTRY_TOKEN:-}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
APP_IMAGE_NAME="${APP_IMAGE_NAME:-uptime-guard-app}"
WEB_IMAGE_NAME="${WEB_IMAGE_NAME:-uptime-guard-web}"
BACKEND_CONTEXT="${BACKEND_CONTEXT:-$ROOT_DIR/backend}"
WEB_CONTEXT="${WEB_CONTEXT:-$ROOT_DIR/web}"

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

if [[ -z "${BACKEND_IMAGE:-}" || -z "${WEB_IMAGE:-}" ]]; then
  [[ -n "$REGISTRY_NAMESPACE" ]] || die "REGISTRY_NAMESPACE is not set (set it in the environment or in deploy/build-vars.local.json)"
  case "$REGISTRY_NAMESPACE" in
    my-org | my-org-or-user | my-user | your-org | your-user | your-github-user-or-org | your-github-user | unknown)
      die "REGISTRY_NAMESPACE='$REGISTRY_NAMESPACE' is still a placeholder: set the real one in the environment or in deploy/build-vars.local.json"
      ;;
  esac
fi
PREFIX="$REGISTRY_HOST/$(lower "$REGISTRY_NAMESPACE")"
BACKEND_IMAGE="${BACKEND_IMAGE:-$PREFIX/$(lower "$APP_IMAGE_NAME"):$IMAGE_TAG}"
WEB_IMAGE="${WEB_IMAGE:-$PREFIX/$(lower "$WEB_IMAGE_NAME"):$IMAGE_TAG}"

# Version stamped into the images, so end users never have to maintain it in their .env.
# Priority: explicit APP_VERSION > root VERSION > IMAGE_TAG (if not latest) > build-vars.json.
# shellcheck source=common/version.sh
source "$ROOT_DIR/scripts/common/version.sh"
if [[ -z "${APP_VERSION:-}" ]]; then
  APP_VERSION="$(read_project_version "$ROOT_DIR")"
fi
if [[ -z "${APP_VERSION:-}" && "$IMAGE_TAG" != "latest" && -n "$IMAGE_TAG" ]]; then
  APP_VERSION="${IMAGE_TAG#v}"
fi
if [[ -z "${APP_VERSION:-}" ]] && command -v jq >/dev/null 2>&1 && [[ -f "$ROOT_DIR/deploy/build-vars.json" ]]; then
  APP_VERSION="$(jq -r '.version // empty' "$ROOT_DIR/deploy/build-vars.json")"
fi
APP_VERSION="${APP_VERSION:-}"
if [[ "$IMAGE_TAG" != "latest" && -n "$APP_VERSION" && "${IMAGE_TAG#v}" != "$APP_VERSION" ]]; then
  echo "release-images: warning: images are tagged '$IMAGE_TAG' but will carry app version '$APP_VERSION' (VERSION wins over IMAGE_TAG; set APP_VERSION to override)" >&2
fi
# BUILD_TIME / BUILD_GIT_* / BUILD_I18N_CHECK: shared with scripts/with-build-metadata.sh
# shellcheck source=common/build-meta.sh
source "$ROOT_DIR/scripts/common/build-meta.sh"
collect_build_metadata "$ROOT_DIR"

BUILD_ARGS=(--build-arg "APP_VERSION=$APP_VERSION" --build-arg "BUILD_TIME=$BUILD_TIME" \
  --build-arg "BUILD_GIT_BRANCH=$BUILD_GIT_BRANCH" \
  --build-arg "BUILD_GIT_COMMIT=$BUILD_GIT_COMMIT" \
  --build-arg "BUILD_GIT_TAG=$BUILD_GIT_TAG" \
  --build-arg "BUILD_GIT_DIRTY=$BUILD_GIT_DIRTY" \
  --build-arg "BUILD_I18N_CHECK=$BUILD_I18N_CHECK")
for v in HTTP_PROXY HTTPS_PROXY NO_PROXY; do
  if [[ -n "${!v:-}" ]]; then
    BUILD_ARGS+=(--build-arg "${v}=${!v}")
  fi
done

# Only the backend image has a PostgreSQL client to choose (the web build would just warn about an unused arg).
BACKEND_BUILD_ARGS=("${BUILD_ARGS[@]}")
if [[ -n "${PG_CLIENT_MAJOR:-}" ]]; then
  BACKEND_BUILD_ARGS+=(--build-arg "PG_CLIENT_MAJOR=$PG_CLIENT_MAJOR")
fi

run() {
  if [[ "$DRY_RUN" == 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

if [[ "$DRY_RUN" == 0 ]]; then
  command -v docker >/dev/null 2>&1 || die "docker not found"
  if [[ -n "$REGISTRY_USERNAME" && "$PUSH" == 1 ]]; then
    secret="${REGISTRY_PASSWORD:-$REGISTRY_TOKEN}"
    if [[ -z "$secret" ]]; then
      echo "release-images: REGISTRY_USERNAME is set but REGISTRY_PASSWORD/REGISTRY_TOKEN is empty; skipping docker login." >&2
    else
      echo ">>> Logging in to registry: $REGISTRY_HOST"
      printf '%s' "$secret" | docker login "$REGISTRY_HOST" -u "$REGISTRY_USERNAME" --password-stdin >/dev/null
    fi
  fi
fi

echo ">>> Version ${APP_VERSION:-<unset>}, build time $BUILD_TIME"

if [[ "$TARGET" == all || "$TARGET" == backend ]]; then
  echo ">>> Building backend image: $BACKEND_IMAGE"
  run docker build "${BACKEND_BUILD_ARGS[@]}" -t "$BACKEND_IMAGE" "$BACKEND_CONTEXT"
  # Never publish a backend image that cannot run the dm-worker service (it would crash-loop on every deployment).
  echo ">>> Verifying the backend image carries the data-management worker"
  run docker run --rm --entrypoint python "$BACKEND_IMAGE" -c "import app.data_mgmt.worker"
  run docker run --rm --entrypoint sh "$BACKEND_IMAGE" -c "pg_dump --version && pg_restore --version && psql --version && flock --version >/dev/null && test -x /usr/local/bin/docker-entrypoint.sh"
fi
if [[ "$TARGET" == all || "$TARGET" == web ]]; then
  echo ">>> Building web image: $WEB_IMAGE"
  run docker build "${BUILD_ARGS[@]}" -t "$WEB_IMAGE" "$WEB_CONTEXT"
fi

# The bundle's .env.example must name the images that were really built (and, below, pushed): its image
# references otherwise come from build-vars and can point at a tag that was never published.
refresh_bundle_env() {
  [[ "${REFRESH_BUNDLE_ENV:-1}" == 1 && "$TARGET" == all ]] || return 0
  echo ">>> Refreshing bundle/.env.example with the images built here"
  run env BUNDLE_APP_IMAGE="$BACKEND_IMAGE" BUNDLE_WEB_IMAGE="$WEB_IMAGE" bash "$ROOT_DIR/scripts/render-bundle-env.sh"
}

if [[ "$PUSH" == 1 ]]; then
  if [[ "$TARGET" == all || "$TARGET" == backend ]]; then
    echo ">>> Pushing backend image: $BACKEND_IMAGE"
    run docker push "$BACKEND_IMAGE"
  fi
  if [[ "$TARGET" == all || "$TARGET" == web ]]; then
    echo ">>> Pushing web image: $WEB_IMAGE"
    run docker push "$WEB_IMAGE"
  fi
fi

refresh_bundle_env

echo ">>> Done:"
if [[ "$TARGET" == all || "$TARGET" == backend ]]; then echo "   backend: $BACKEND_IMAGE   (also runs the dm-worker service)"; fi
if [[ "$TARGET" == all || "$TARGET" == web ]]; then echo "   web:     $WEB_IMAGE"; fi
