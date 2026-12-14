#!/usr/bin/env bash
# Usage:
#   ./compile_backend.sh          # Default to dev
#   ./compile_backend.sh dev
#   ./compile_backend.sh release
#
# Builds the backend image and (by default) starts both services that run it: `app` (API) and `dm-worker`
# (data-management worker: same image, entrypoint `python -m app.data_mgmt.worker`).
#
# Both services are BUILT here, not just started: each has its own `build:` block and therefore its own image
# tag (<project>-app, <project>-dm-worker). Building only `app` would leave dm-worker on whatever image it was
# first built with, i.e. running stale code after every change. The second build is a layer-cache hit.
#
# START=1 (default) — docker compose up -d after build
# START=0           — build images only (no up)

set -e

MODE=${1:-dev}
# Prefer START; fall back to UP (alias). Default 1 = start containers.
START="${START:-${UP:-1}}"

if [ "$MODE" != "dev" ] && [ "$MODE" != "release" ]; then
  echo "Usage: $0 [dev|release]"
  exit 1
fi
COMPOSE_FILE="$ROOT_DIR/compose.yml"
MODE_UP=$(printf '%s' "$MODE" | tr '[:lower:]' '[:upper:]')
echo ">>> [${MODE_UP}] Using $COMPOSE_FILE"

SERVICE="app"
WORKER_SERVICE="dm-worker"
SERVICES=("$SERVICE")
# A compose file from before data management has no worker: still build and start the backend.
if docker compose -f "$COMPOSE_FILE" config --services 2>/dev/null | grep -qx "$WORKER_SERVICE"; then
  SERVICES+=("$WORKER_SERVICE")
fi

echo ">>> Building backend image(s): ${SERVICES[*]} (START=$START)"
docker compose -f "$COMPOSE_FILE" build "${SERVICES[@]}"

if [[ "$START" == "1" || "$START" == "true" || "$START" == "yes" ]]; then
  echo ">>> Stopping old backend containers (if exist): ${SERVICES[*]}"
  docker compose -f "$COMPOSE_FILE" stop "${SERVICES[@]}" 2>/dev/null || true
  docker compose -f "$COMPOSE_FILE" rm -f "${SERVICES[@]}" 2>/dev/null || true
  echo ">>> Starting backend services: ${SERVICES[*]}"
  docker compose -f "$COMPOSE_FILE" up -d --remove-orphans "${SERVICES[@]}"
  echo ">>> Done. ($MODE) — ${SERVICES[*]} up"
else
  echo ">>> START=$START — skip stop/rm/up (images built only; running containers left as-is)"
  echo ">>> Done. ($MODE) — ${SERVICES[*]} built (not started)"
fi
