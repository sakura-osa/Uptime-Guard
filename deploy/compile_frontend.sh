#!/usr/bin/env bash
# Usage:
#   ./compile_frontend.sh          # Default to dev
#   ./compile_frontend.sh dev
#   ./compile_frontend.sh release

set -e

MODE=${1:-dev}
# START=1 (default) up -d after build; START=0 build only
START="${START:-1}"

if [ "$MODE" != "dev" ] && [ "$MODE" != "release" ]; then
  echo "Usage: $0 [dev|release]"
  exit 1
fi
COMPOSE_FILE="$ROOT_DIR/compose.yml"
SERVICE="web"
MODE_UP=$(printf '%s' "$MODE" | tr '[:lower:]' '[:upper:]')
echo ">>> [${MODE_UP}] Using $COMPOSE_FILE"

echo ">>> Building frontend (START=$START MODE=$MODE)"

if [ "$MODE" = "dev" ]; then
  echo ">>> [DEV] Building frontend image..."
  docker compose -f "$COMPOSE_FILE" build "$SERVICE"

  if [[ "$START" == "1" || "$START" == "true" || "$START" == "yes" ]]; then
    echo ">>> [DEV] Stopping old frontend container (if exists)..."
    docker compose -f "$COMPOSE_FILE" stop "$SERVICE" 2>/dev/null || true
    docker compose -f "$COMPOSE_FILE" rm -f "$SERVICE" 2>/dev/null || true
    echo ">>> [DEV] Starting frontend service..."
    docker compose -f "$COMPOSE_FILE" up -d --remove-orphans "$SERVICE"
  else
    echo ">>> [DEV] START=$START — skip stop/rm/up (image built only)"
  fi

else
  echo ">>> [RELEASE] Building frontend image..."
  docker compose -f "$COMPOSE_FILE" build "$SERVICE"

  echo ">>> [RELEASE] Copying compiled files to ./web/dist ..."

  # More stable image lookup: read the image name from compose config
  # and then resolve the image ID.
  IMAGE_NAME=$(docker compose -f "$COMPOSE_FILE" config --images | grep -E "${SERVICE}|web" | head -n1)

  if [ -z "$IMAGE_NAME" ]; then
    echo "Error: could not obtain the frontend image name from the compose configuration"
    exit 1
  fi

  echo "    Image name: $IMAGE_NAME"

  IMAGE_ID=$(docker images -q "$IMAGE_NAME" | head -n1)

  if [ -z "$IMAGE_ID" ]; then
    echo "Error: could not obtain the frontend image ID (image name: $IMAGE_NAME)"
    echo "Current related image list:"
    docker images | grep -E "uptime-guard|web" || true
    exit 1
  fi

  echo "    Image ID: $IMAGE_ID"

  # Clean up any leftover temporary containers.
  docker rm -f temp-web 2>/dev/null || true

  docker create --name temp-web "$IMAGE_ID"

  # Replace the existing build output completely so deleted
  # source files do not remain in ./web/dist.
  rm -rf "$ROOT_DIR/web/dist"
  mkdir -p "$ROOT_DIR/web/dist"

  docker cp temp-web:/usr/share/nginx/html/. "$ROOT_DIR/web/dist/"

  docker rm -f temp-web

  echo ">>> [RELEASE] Build output copied to ./web/dist"

  if [[ "$START" == "1" || "$START" == "true" || "$START" == "yes" ]]; then
    echo ">>> [RELEASE] Starting frontend service..."
    docker compose -f "$COMPOSE_FILE" up -d --remove-orphans "$SERVICE"
  else
    echo ">>> [RELEASE] START=$START — skip up (image built and dist copied only)"
  fi
fi

echo ">>> Done. ($MODE)"
