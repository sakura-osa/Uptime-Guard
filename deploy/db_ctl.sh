#!/bin/bash
# Database control for the build pipeline: a thin wrapper around bundle/dbctl.sh.
#
# Usage: deploy/db_ctl.sh <command> [options]     (commands and options: see bundle/dbctl.sh)
#
# What the wrapper adds:
#   - uses compose.yml, which builds the images from source
#   - renders .env from the build vars first (same as release.sh)
#   - persists a mode switch into deploy/build-vars.local.json (git-ignored), so the next build
#     keeps the mode you switched to
#   - keeps backups in database/backups/

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"
export ROOT_DIR DEPLOY_DIR
# shellcheck source=deploy/utils.sh
source "$DEPLOY_DIR/utils.sh"

if [[ $# -eq 0 ]]; then
    sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 1
fi
command -v jq >/dev/null || { echo "db_ctl: jq not found" >&2; exit 1; }

COMPOSE_FILE="$ROOT_DIR/compose.yml"

render_env_file >/dev/null || { echo "db_ctl: cannot render .env" >&2; exit 1; }
db_prepare_dirs

export DBCTL_BUILD=1
export DBCTL_NAME="deploy/db_ctl.sh"
export DBCTL_ON_MODE_CHANGE="$DEPLOY_DIR/common/db_persist_mode.sh"
export DB_BACKUP_DIR="${DB_BACKUP_DIR:-$ROOT_DIR/database/backups}"
exec "$ROOT_DIR/bundle/dbctl.sh" -f "$COMPOSE_FILE" "$@"
