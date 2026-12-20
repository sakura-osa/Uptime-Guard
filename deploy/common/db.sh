#!/bin/bash
# Database mode helpers for the build pipeline (sourced via utils.sh; needs ROOT_DIR / DEPLOY_DIR).
#
# db_mode (deploy build-vars) selects where the backend's PostgreSQL lives:
#   external  standalone server at db_host:db_port           (default)
#   container bundled `db` service from compose*.yml
# The rendered .env carries DB_MODE; the application (backend/app/db/url.py) derives the host from it,
# so PG_HOST / PG_PORT are always the standalone server's address and are ignored in container mode.
#
# A local, git-ignored layer deploy/build-vars.local.json (secrets, personal hosts, and the db_mode written by
# deploy/db_ctl.sh after a mode switch) overrides db_mode without dirtying the tracked build-vars.json, which the
# clean-worktree check of the build scripts would otherwise reject.

# db_local_vars_file  -> path of the git-ignored local override layer
db_local_vars_file() {
    echo "$DEPLOY_DIR/build-vars.local.json"
}

# db_build_mode_layer  -> path of a generated layer that pins production_mode to the build mode, or nothing
#   BUILD_MODE=dev      -> production_mode "Development"
#   BUILD_MODE=release  -> production_mode "Production"
# BUILD_MODE is exported by release.sh. Without it (e.g. deploy/db_ctl.sh) no layer is added.
db_build_mode_layer() {
    local pm
    case "${BUILD_MODE:-}" in
        dev) pm="Development" ;;
        release) pm="Production" ;;
        "") return 0 ;;
        *)
            echo "❌ BUILD_MODE must be dev|release, got '$BUILD_MODE'" >&2
            return 1
            ;;
    esac
    printf '{"production_mode": "%s"}\n' "$pm" >"$DEPLOY_DIR/.build-mode.json" || return 1
    echo "$DEPLOY_DIR/.build-mode.json"
}

# db_var_files  -> config files in merge order (later wins), one per line:
#   build-vars.json < build-vars.local.json (git-ignored: secrets, db_mode from db_ctl.sh)
#   < .build-mode.json (generated: production_mode follows the build mode, see db_build_mode_layer)
db_var_files() {
    echo "$DEPLOY_DIR/build-vars.json"
    [[ -f "$(db_local_vars_file)" ]] && db_local_vars_file
    db_build_mode_layer || return 1
    return 0
}

# db_merged_vars  -> merged build vars (JSON on stdout)
db_merged_vars() {
    local -a files
    mapfile -t files < <(db_var_files)
    jq -s 'reduce .[] as $i ({}; . + $i)' "${files[@]}"
}

# db_var <key>  -> single value from the merged build vars
db_var() {
    db_merged_vars | jq -r --arg k "$1" '.[$k] // empty'
}

# db_mode_of  -> external|container (validated)
db_mode_of() {
    local mode
    mode="$(db_var db_mode)"
    mode="${mode:-external}"
    case "$mode" in
        external | container) echo "$mode" ;;
        *)
            echo "❌ db_mode must be external|container, got '$mode' (build-vars)" >&2
            return 1
            ;;
    esac
}

# render_build_vars_config_args
# Print -c file pairs for render_config in the same merge order as db_var_files
# (base → build-vars.json → build-vars.local.json).
# Usage:
#   local -a cfg=()
#   mapfile -t cfg < <(render_build_vars_config_args)
#   render_config "${cfg[@]}" -t template -o out
render_build_vars_config_args() {
    local f
    local -a files
    mapfile -t files < <(db_var_files)
    for f in "${files[@]}"; do
        printf '%s\n' -c "$f"
    done
}

# render_env_file  -> renders $ROOT_DIR/.env (same inputs the build scripts use)
render_env_file() {
    local rc prev_mode=""
    [[ -z "${BUILD_MODE:-}" && -f "$ROOT_DIR/.env" ]] && prev_mode="$(db_env_value PRODUCTION_MODE)"
    local -a cfg=()
    mapfile -t cfg < <(render_build_vars_config_args)
    render_config "${cfg[@]}" \
        -t "$ROOT_DIR/.env.template" \
        -o "$ROOT_DIR/.env"
    rc=$?
    [[ $rc -eq 0 ]] || return $rc
    # render_config leaves {{key}} in place for empty values; optional secrets / hosts must be empty lines.
    sed -i.bak -E \
        -e 's/^GITHUB_TOKEN=\{\{github_token\}\}$/GITHUB_TOKEN=/' \
        -e 's/^BARK_DEVICE_KEY=\{\{bark_key\}\}$/BARK_DEVICE_KEY=/' \
        -e 's/^BARK_URL=https:\/\/\{\{bark_server\}\}\/push$/BARK_URL=/' \
        -e 's/^MQTT_HOST=\{\{mqtt_server\}\}$/MQTT_HOST=/' \
        -e 's/^MQTT_HOST_LOCAL=\{\{mqtt_server_local\}\}$/MQTT_HOST_LOCAL=/' \
        -e 's/^PG_PASS=\{\{db_pass\}\}$/PG_PASS=/' \
        -e 's/^API_AUTH_TOKEN=\{\{api_auth_token\}\}$/API_AUTH_TOKEN=/' \
        -e 's/^DATA_MGMT_ADMIN_TOKEN=\{\{data_mgmt_admin_token\}\}$/DATA_MGMT_ADMIN_TOKEN=/' \
        -e 's/^HTTP_PROXY=\{\{http_proxy\}\}$/HTTP_PROXY=/' \
        -e 's/^HTTPS_PROXY=\{\{https_proxy\}\}$/HTTPS_PROXY=/' \
        -e 's/^NO_PROXY=\{\{no_proxy\}\}$/NO_PROXY=/' \
        -e 's/^FRAME_ANCESTORS=\{\{frame_ancestors\}\}$/FRAME_ANCESTORS=/' \
        "$ROOT_DIR/.env" && rm -f "$ROOT_DIR/.env.bak"
    if [[ -n "$prev_mode" ]]; then
        sed -i.bak -E "s/^PRODUCTION_MODE=.*/PRODUCTION_MODE=$prev_mode/" "$ROOT_DIR/.env" && rm -f "$ROOT_DIR/.env.bak"
    fi
    db_assert_env_consistent || return $?
    # An empty password is legal to render (secrets live in build-vars.local.json) but nothing can run with it:
    # the backend refuses to start and dbctl refuses to dump/restore. Say so early instead of failing later.
    if [[ -z "$(db_env_value PG_PASS)" ]]; then
        echo "WARNING: PG_PASS is empty: set \"db_pass\" in deploy/build-vars.local.json (see deploy/SECRETS.md)" >&2
    fi
    if [[ -z "$(db_env_value API_AUTH_TOKEN)" ]]; then
        echo "WARNING: API_AUTH_TOKEN is empty: set \"api_auth_token\" in deploy/build-vars.local.json (see deploy/SECRETS.md)" >&2
    fi
}

# db_env_value <KEY>  -> value of KEY in the rendered .env
db_env_value() {
    grep -E "^$1=" "$ROOT_DIR/.env" | tail -1 | cut -d= -f2-
}

# db_assert_env_consistent  -> verify the rendered .env matches db_mode.
# Catches an out-of-date .env.template (unresolved placeholders, hard-coded COMPOSE_PROFILES)
# before compose starts the wrong services.
db_assert_env_consistent() {
    local mode unresolved profiles
    mode="$(db_mode_of)" || return 1

    unresolved="$(grep -nE '^[^#]*\{\{' "$ROOT_DIR/.env" || true)"
    if [[ -n "$unresolved" ]]; then
        echo "❌ unresolved placeholders in .env (missing or empty build var?):" >&2
        echo "$unresolved" >&2
        return 1
    fi

    local -a problems=()
    profiles="$(db_env_value COMPOSE_PROFILES)"
    [[ "$(db_env_value DB_MODE)" == "$mode" ]] || problems+=("DB_MODE=$(db_env_value DB_MODE), expected $mode")
    # a literal db-\${DB_MODE} is the intended form; db-<mode> is equivalent
    [[ "$profiles" == 'db-${DB_MODE}' || "$profiles" == "db-$mode" ]] ||
        problems+=("COMPOSE_PROFILES=$profiles, expected db-\${DB_MODE}")
    if ((${#problems[@]})); then
        echo "❌ rendered .env is inconsistent with db_mode=$mode; .env.template is out of date (see docs/DB_MODES.md):" >&2
        printf '   - %s\n' "${problems[@]}" >&2
        return 1
    fi
}

# db_set_mode <external|container>  -> persist the mode in the local layer
db_set_mode() {
    local f tmp
    f="$(db_local_vars_file)"
    tmp="$(mktemp)" || return 1
    if [[ -f "$f" ]]; then
        jq --arg m "$1" '.db_mode = $m' "$f" >"$tmp" || { rm -f "$tmp"; return 1; }
    else
        jq -n --arg m "$1" '{db_mode: $m}' >"$tmp" || { rm -f "$tmp"; return 1; }
    fi
    cat "$tmp" >"$f"
    rm -f "$tmp"
}

# db_prepare_dirs  -> host dirs used by the bundled db (build var db_data_dir) and by backups
db_prepare_dirs() {
    local data_dir
    data_dir="$(db_var db_data_dir)"
    data_dir="${data_dir:-./database/pgdata/dev}"
    case "$data_dir" in
        /*) ;;
        *) data_dir="$ROOT_DIR/${data_dir#./}" ;;
    esac
    mkdir -p "$ROOT_DIR/database/backups/.dm" "$data_dir"
}
