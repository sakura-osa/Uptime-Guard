#!/bin/bash
# One-click startup for the development build (sourced by release.sh: ./release.sh dev [target] [local|remote])
# Usage:
#   ./release.sh dev              # Build and start frontend + backend by default
#   ./release.sh dev all
#   ./release.sh dev backend | be
#   ./release.sh dev frontend | fe | web
#
# Build-vars merge order (later wins; see deploy/common/db.sh db_var_files):
#   build-vars.json                (tracked: defaults, version, local build settings)
#   build-vars.local.json          (git-ignored: secrets, personal hosts, db_mode from db_ctl)

# set -x

source "$DEPLOY_DIR/utils.sh"


RELEASE_SOURCE="${RELEASE_SOURCE:-remote}"


# must be dev branch
# ensure_dev_branch
if [[ "$RELEASE_SOURCE" != "local" ]]; then
    ensure_dev_branch
fi

# echo ">>> [DEV] git pull"

# # Keep the working tree intact for local dev assets.
# ensure_clean_worktree "[DEV]"

# git fetch --all --prune
# git pull --ff-only
if [[ "$RELEASE_SOURCE" == "local" ]]; then
    echo ">>> [DEV] Source: local working tree"
    echo ">>> [DEV] Branch: $(git branch --show-current)"

else
    echo ">>> [DEV] Using remote git source"

    ensure_clean_worktree "[DEV]"

    git fetch --all --prune
    git pull --ff-only
fi

local_cfg=()
mapfile -t local_cfg < <(render_build_vars_config_args)
echo ">>> [DEV] build-vars layers:"
printf '    %s\n' "${local_cfg[@]}"

render_config "${local_cfg[@]}"

# .env (includes db_mode -> PG_HOST/PG_PORT/COMPOSE_PROFILES, see common/db.sh)
render_env_file || exit 1
db_prepare_dirs

# Generate config.json for frontend
render_config "${local_cfg[@]}" \
  -t $ROOT_DIR/web/src/config.json.template \
  -o $ROOT_DIR/web/src/config.json

case "$BUILD_TARGET" in
  all|"")
    echo ">>> ✳️ [DEV] Build and start 🔶[backend + frontend]"
    $DEPLOY_DIR/compile_backend.sh dev
    $DEPLOY_DIR/compile_frontend.sh dev
    ;;
  backend|be)
    echo ">>> ✳️ [DEV] Build and start only 🔶[backen]"
    $DEPLOY_DIR/compile_backend.sh dev
    ;;
  frontend|fe|web)
    echo ">>> ✳️ [DEV] Build and start only 🔶[frontend]"
    $DEPLOY_DIR/compile_frontend.sh dev
    ;;
  *)
    echo "Usage: $0 [all|backend|be|frontend|fe|web]"
    exit 1
    ;;
esac

echo ">>> ✅ [DEV] Completed 🔶[$BUILD_TARGET]"
