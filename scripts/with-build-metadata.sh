#!/usr/bin/env bash
# Populate build metadata from the current checkout before invoking Docker Compose.
# APP_VERSION: environment / .env wins; otherwise the root VERSION file (scheme 2).
# BUILD_TIME, BUILD_GIT_*, BUILD_I18N_CHECK come from scripts/common/build-meta.sh.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=common/version.sh
source "$ROOT_DIR/scripts/common/version.sh"
# shellcheck source=common/build-meta.sh
source "$ROOT_DIR/scripts/common/build-meta.sh"

if [[ -z "${APP_VERSION:-}" ]]; then
  APP_VERSION="$(read_project_version "$ROOT_DIR")"
  export APP_VERSION
fi

collect_build_metadata "$ROOT_DIR"

exec "$@"
