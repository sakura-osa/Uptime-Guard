#!/bin/bash
# Called by bundle/dbctl.sh (DBCTL_ON_MODE_CHANGE) after it switched DB_MODE in .env, so the next
# build renders the same mode. Usage: db_persist_mode.sh <external|container>
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"
export ROOT_DIR DEPLOY_DIR
# shellcheck source=deploy/utils.sh
source "$DEPLOY_DIR/utils.sh"

db_set_mode "$1"
