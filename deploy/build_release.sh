#!/bin/bash
# Release build: clean first (stop + remove old containers), then a forced no-cache rebuild.
# Sourced by release.sh: ./release.sh release
# set -e
# set -x
#
# Build-vars merge order (later wins; see deploy/common/db.sh db_var_files):
#   build-vars.json                (tracked: defaults, version, local build settings)
#   build-vars.local.json          (git-ignored: secrets, personal hosts, db_mode from db_ctl)

source "$DEPLOY_DIR/utils.sh"

check_release_branch

if [[ "${RELEASE_SKIP_GIT_PULL:-false}" == "true" ]]; then
    echo ">>> [RELEASE] Skip git pull per branch selection"
else
    echo ">>> [RELEASE] git pull"
    # Do not use git clean here: untracked local artefacts must survive a release build cycle.
    ensure_clean_worktree "[RELEASE]"

    git fetch --all --prune
    git pull --ff-only
fi

# The end-user bundle example must be current before anything is built (fix: make bundle-env, then commit it).
bash "$ROOT_DIR/scripts/render-bundle-env.sh" --check >/dev/null || {
  echo ">>> ❌ [RELEASE] bundle/.env.example is stale. Run: make bundle-env (details below)" >&2
  bash "$ROOT_DIR/scripts/render-bundle-env.sh" --check 2>&1 >/dev/null | tail -20 >&2
  exit 1
}

local_cfg=()
mapfile -t local_cfg < <(render_build_vars_config_args)
echo ">>> [RELEASE] build-vars layers:"
printf '    %s\n' "${local_cfg[@]}"

render_config "${local_cfg[@]}"

# .env (includes db_mode -> PG_HOST/PG_PORT/COMPOSE_PROFILES, see common/db.sh)
render_env_file || exit 1
db_prepare_dirs

# Generate config.json for frontend
render_config "${local_cfg[@]}" \
  -t $ROOT_DIR/web/src/config.json.template \
  -o $ROOT_DIR/web/dist/config.json

# START=0 (default): rebuild images / dist only, running containers are left alone.
# START=1: stop and clean the old stack first, rebuild, then start.
START="${START:-${UP:-0}}"
echo ">>> [RELEASE] START=$START (0 = build only, leave running containers alone)"

if [[ "$START" == "1" || "$START" == "true" || "$START" == "yes" ]]; then
  echo ">>> [RELEASE] Stop and clean up old containers + volumes"
  docker compose down -v --remove-orphans
else
  echo ">>> [RELEASE] START=$START — skip docker compose down"
fi

echo ">>> [RELEASE] Force no-cache build for backend + frontend"
docker compose build --no-cache

echo ">>> [RELEASE] Build backend (START=$START)"
START="$START" $DEPLOY_DIR/compile_backend.sh release

echo ">>> [RELEASE] Build frontend / sync dist (START=$START)"
START="$START" $DEPLOY_DIR/compile_frontend.sh release

echo ">>> ✅ [RELEASE] Completed"
