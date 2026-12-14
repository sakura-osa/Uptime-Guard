#!/bin/bash
# dbctl.sh - database operations for Uptime Guard (needs only docker compose and the .env file).
#
# Usage: ./dbctl.sh [-f COMPOSE_FILE] <command> [options]
#
#   status                              current DB_MODE and containers
#   init   [--seed FILE] [--seed-mode merge|replace|empty]
#                                       create schema + required data in an EMPTY database, optionally
#                                       import a seed snapshot, then verify (safe to re-run)
#   verify                              read-only readiness check
#   backup [--name NAME] [--note TEXT] [--quiesce]
#                                       schema backup into ./backups (dump + manifest + cron jobs).
#                                       --quiesce stops the backend meanwhile, so row counts are recorded
#                                       and can be verified after a restore
#   restore FILE [--force] [--skip-cron] [-y]
#                                       restore a backup file into the ACTIVE database. Exit status: 0 ok;
#                                       otherwise the message says whether the database was changed. If the
#                                       restore fails AFTER the database was replaced, the backend stays stopped.
#   seed-export FILE                    settings + time_windows snapshot (JSON)
#   seed-import FILE [--mode merge|replace|empty]
#   use external|container [-y]         switch DB_MODE WITHOUT moving data (new deployments)
#   to-container [--force] [--skip-cron] [-y]   move all data standalone -> bundled DB, then switch
#   to-external  [--force] [--skip-cron] [-y]   move all data bundled DB -> standalone, then switch
#   psql                                interactive psql on the active database
#
# Configuration comes from .env (next to the compose file): DB_MODE, PG_DB, PG_USER, PG_PASS and, for
# external mode, PG_HOST / PG_PORT. In container mode PG_HOST / PG_PORT are ignored by the application;
# to-container / to-external still use them as the address of your standalone database.
# In container mode the bundled database is also published on the host (DB_BIND_ADDRESS, DB_PUBLISH_PORT)
# so pgAdmin / psql can connect; status, use, init and to-container print the address.
# The source database / backup file is only ever read; rolling back a migration = switch back.
#
# Environment: DB_BACKUP_DIR (default ./backups next to the compose file).
#              BACKUP_UMASK (default 077: backups are readable by their owner only),
#              RESTORE_LOCK_TIMEOUT (seconds; give up instead of waiting for locks during a restore).

set -euo pipefail

DB_SERVICE="db"   # compose service name of the bundled PostgreSQL
BACKEND_SERVICE="app"
WORKER_SERVICE="dm-worker"   # data-management worker: same database, so it follows DB_MODE changes
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"

SELF="${DBCTL_NAME:-./dbctl.sh}"   # how messages refer to this tool (the dev wrapper overrides it)
YES=0
FORCE=0
SKIP_CRON=0
QUIESCE=0
NOTE=""
RESUME_BACKEND=0   # set while the backend is stopped on purpose and must come back on ANY exit
NAME=""
SEED_FILE=""
SEED_MODE="merge"
POSITIONAL=()
TOOL_RUN_ARGS=()
ADMIN_RUN_ARGS=()

die() {
    echo "dbctl: $*" >&2
    exit 1
}
info() { echo "dbctl: $*"; }

usage() {
    # the header comment block (everything up to the first non-comment line)
    awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
    exit 1
}

# ---- args -----------------------------------------------------------------
if [[ "${1:-}" == "-f" || "${1:-}" == "--file" ]]; then
    [[ -n "${2:-}" ]] || die "option $1 needs a value"
    COMPOSE_FILE="$2"
    shift 2
fi
CMD="${1:-}"
[[ -n "$CMD" ]] || usage
shift

need_value() { [[ $# -ge 2 && -n "$2" ]] || die "option $1 needs a value"; }
while [[ $# -gt 0 ]]; do
    case "$1" in
        -y | --yes) YES=1 ;;
        --force) FORCE=1 ;;
        --skip-cron) SKIP_CRON=1 ;;
        --quiesce) QUIESCE=1 ;;
        --note) need_value "$@"; NOTE="$2"; shift ;;
        --name) need_value "$@"; NAME="$2"; shift ;;
        --seed) need_value "$@"; SEED_FILE="$2"; shift ;;
        --seed-mode | --mode) need_value "$@"; SEED_MODE="$2"; shift ;;
        -h | --help) usage ;;
        -*) die "unknown option: $1" ;;
        *) POSITIONAL+=("$1") ;;
    esac
    shift
done
case "$SEED_MODE" in merge | replace | empty) ;; *) die "seed mode must be merge|replace|empty" ;; esac

command -v docker >/dev/null || die "docker not found"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"

[[ -f "$COMPOSE_FILE" ]] || die "compose file not found: $COMPOSE_FILE"
COMPOSE_DIR="$(cd "$(dirname "$COMPOSE_FILE")" && pwd)"
COMPOSE_FILE="$COMPOSE_DIR/$(basename "$COMPOSE_FILE")"
ENV_PATH="$COMPOSE_DIR/.env"
[[ -f "$ENV_PATH" ]] || die "$ENV_PATH not found (copy .env.example to .env and edit it)"
cd "$COMPOSE_DIR"

# `db` and `dbtool` sit behind profiles, so tool runs enable both.
dc() { docker compose -f "$COMPOSE_FILE" "$@"; }
dc_all() { docker compose -f "$COMPOSE_FILE" --profile db-container --profile tools "$@"; }

# A backend stopped on purpose (quiesced backup) is started again on every exit path, including Ctrl-C.
resume_backend_on_exit() {
    if [[ "$RESUME_BACKEND" == 1 ]]; then
        echo "dbctl: restarting backend" >&2
        dc up -d "$BACKEND_SERVICE" >/dev/null 2>&1 || echo "dbctl: WARNING: could not restart the backend; run: docker compose -f $COMPOSE_FILE up -d $BACKEND_SERVICE" >&2
    fi
}
trap resume_backend_on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---- .env access (same precedence as compose: shell environment first) ----------------
env_file_value() { # KEY -> value as compose would read a plain KEY=value line
    local line val
    line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_PATH" 2>/dev/null | tail -n 1)" || true
    [[ -n "$line" ]] || return 1
    val="${line#*=}"
    val="${val#"${val%%[![:space:]]*}"}"
    case "$val" in
        \"*) val="${val#\"}"; val="${val%%\"*}" ;;
        \'*) val="${val#\'}"; val="${val%%\'*}" ;;
        *)
            val="${val%% #*}"
            val="${val%"${val##*[![:space:]]}"}"
            ;;
    esac
    printf '%s' "$val"
}

get_env() { # KEY -> value (empty if unset)
    local v
    if [[ -n "${!1+x}" ]]; then
        printf '%s' "${!1}"
    else
        v="$(env_file_value "$1" || true)"
        printf '%s' "$v"
    fi
}

set_env_value() { # KEY VALUE  (edit the line in .env, append if missing)
    local tmp
    tmp="$(mktemp)"
    awk -v k="$1" -v v="$2" 'BEGIN{done=0}
        $0 ~ "^[[:space:]]*(export[[:space:]]+)?"k"=" { if(!done){print k"="v; done=1}; next }
        {print}
        END{if(!done) print k"="v}' "$ENV_PATH" >"$tmp"
    cat "$tmp" >"$ENV_PATH"
    rm -f "$tmp"
}

current_mode() {
    local m
    m="$(get_env DB_MODE | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    m="${m:-external}"
    case "$m" in
        external | container) echo "$m" ;;
        *) die "DB_MODE must be external or container, got '$m'" ;;
    esac
}

confirm() {
    [[ "$YES" == 1 ]] && return 0
    local a
    read -r -p "$1 Type 'yes' to continue: " a
    [[ "$a" == "yes" ]] || die "aborted"
}

backups_dir() {
    local d
    d="$(get_env DB_BACKUP_DIR)"
    d="${d:-$COMPOSE_DIR/backups}"
    mkdir -p "$d"
    (cd "$d" && pwd)
}

# host_path_for_env KEY FALLBACK: host path of a directory setting (.env value or the compose default),
# made absolute and tidied without GNU-only tools (macOS has no `realpath -m`).
host_path_for_env() {
    local key="$1" fallback="$2" raw resolved
    raw="$(get_env "$key")"
    raw="${raw:-$fallback}"
    if [[ "$raw" = /* ]]; then
        resolved="$raw"
    else
        resolved="$COMPOSE_DIR/$raw"
    fi
    while [[ "$resolved" == *"/./"* ]]; do resolved="${resolved//\/.\//\/}"; done
    resolved="${resolved%/.}"
    printf '%s\n' "$resolved"
}

print_storage_locations() {
    local mode
    mode="$(current_mode)"
    if [[ "$mode" == container ]]; then
        info "database data dir (host): $(host_path_for_env DB_DATA_DIR "data/postgres")"
    else
        info "database data dir (host): not used in external mode"
    fi
    info "database backup dir (host): $(host_path_for_env DB_BACKUP_DIR "backups")"
}

# Compose must define the bundled db service, and it must follow DB_MODE: .env has to carry
# COMPOSE_PROFILES=db-${DB_MODE}. Checked by asking compose what DB_MODE=<mode> would start.
check_compose_for_mode() { # external|container
    local services
    services="$(DB_MODE="$1" docker compose -f "$COMPOSE_FILE" config --services)" ||
        die "docker compose cannot load the configuration (see the message above; are the image variables set in .env?)"
    if [[ "$1" == container ]]; then
        grep -qx "$DB_SERVICE" <<<"$services" ||
            die "DB_MODE=container would not start '$DB_SERVICE'. In .env set: COMPOSE_PROFILES=db-\${DB_MODE}"
    else
        ! grep -qx "$DB_SERVICE" <<<"$services" ||
            die "DB_MODE=external would still start '$DB_SERVICE'. In .env set: COMPOSE_PROFILES=db-\${DB_MODE}"
    fi
}

prepare() {
    local services
    services="$(dc_all config --services)" || die "docker compose cannot load the configuration"
    grep -qx "$DB_SERVICE" <<<"$services" || die "compose file has no service '$DB_SERVICE'"
    grep -qx dbtool <<<"$services" || die "compose file has no service 'dbtool'"
    check_compose_for_mode "$(current_mode)"
}

start_db_if_container() {
    if [[ "$(current_mode)" == container ]]; then
        info "starting bundled db ($DB_SERVICE)"
        dc_all up -d --wait "$DB_SERVICE" || db_start_failed
    fi
}

# print_db_access: where external tools (pgAdmin, psql) can reach the bundled database. Asks docker
# for the real mapping of the running container, so it never disagrees with compose.
print_db_access() {
    [[ "$(current_mode)" == container ]] || return 0
    local mapped addr port pass lower
    mapped="$(dc_all port "$DB_SERVICE" 5432 2>/dev/null | head -n 1)" || true
    if [[ -z "$mapped" ]]; then
        info "bundled database: no host port published (or the database is not running)"
        return 0
    fi
    addr="${mapped%:*}"
    port="${mapped##*:}"
    info "bundled database for external tools (pgAdmin, psql): host=<this server> port=$port database=$(get_env PG_DB) user=$(get_env PG_USER) password=PG_PASS"
    case "$addr" in
        127.0.0.1 | ::1 | "[::1]")
            info "  published on $addr = this machine only; from another machine use an SSH tunnel or set DB_BIND_ADDRESS=0.0.0.0 in .env"
            ;;
        *)
            echo "dbctl: WARNING: the bundled database accepts connections from the network ($addr:$port). Use a strong PG_PASS and a firewall; DB_BIND_ADDRESS=127.0.0.1 restricts it to this machine." >&2
            pass="$(get_env PG_PASS)"
            lower="$(printf '%s' "$pass" | tr '[:upper:]' '[:lower:]')"
            case "$lower" in
                admin | password | postgres | change-me | changeme | root | secret | 123456)
                    echo "dbctl: WARNING: PG_PASS is a well-known default while the database is reachable from the network." >&2
                    ;;
                *)
                    if [[ ${#pass} -lt 8 ]]; then echo "dbctl: WARNING: PG_PASS is shorter than 8 characters while the database is reachable from the network." >&2; fi
                    ;;
            esac
            ;;
    esac
}

db_start_failed() {
    die "bundled db did not start or become healthy. If the message above is a port conflict, set a free DB_PUBLISH_PORT in .env."
}

backend_running() { [[ -n "$(dc ps --status running -q "$BACKEND_SERVICE" 2>/dev/null)" ]]; }

# export_side SRC|DST external|container -> SRC_*/DST_* for db-migrate.sh
export_side() {
    local side="$1" mode="$2" host port v name val
    if [[ "$mode" == container ]]; then
        host="$DB_SERVICE"
        port=5432
    else
        host="$(get_env PG_HOST)"
        port="$(get_env PG_PORT)"
        [[ -n "$host" && -n "$port" ]] || die "PG_HOST and PG_PORT must be set in .env (address of the standalone database)"
    fi
    export "${side}_HOST=$host" "${side}_PORT=$port"
    export "${side}_USER=$(get_env PG_USER)" "${side}_PASS=$(get_env PG_PASS)" "${side}_DB=$(get_env PG_DB)"
    for v in USER PASS DB; do
        name="${side}_$v"
        val="${!name}"
        [[ -n "$val" ]] || die "PG_$v is empty in .env"
    done
}

# run_tool dump|restore|copy  (SRC_*/DST_* etc. exported by the caller). Secrets are passed by
# name, never on the command line.
# check_tool_image: the backup tool lives INSIDE the application image (/opt/tools/db-migrate.sh). A compose.yml / dbctl.sh
# that is newer than the image it runs would otherwise fail deep inside a tool run with a misleading message.
TOOL_IN_IMAGE=/opt/tools/db-migrate.sh
TOOL_CHECKED=0
check_tool_image() {
    [[ "$TOOL_CHECKED" == 1 ]] && return 0
    local out
    # Decide by what the container PRINTS, not by its exit status: `docker compose run` also exits 1 on its own
    # errors (bad config, image pull failure...), which must not be reported as "the tool is missing".
    out="$(dc_all run --rm --no-deps --entrypoint sh dbtool -c \
        "if test -s $TOOL_IN_IMAGE; then echo __TOOL_OK__; else echo __TOOL_MISSING__; fi" 2>&1)" || true
    case "$out" in
        *__TOOL_OK__*) TOOL_CHECKED=1 ;;
        *__TOOL_MISSING__*)
            die "the dbtool container (image: $(dbtool_image)) does not contain $TOOL_IN_IMAGE: that image is older than this compose.yml and dbctl.sh. Pull or rebuild the image that UPTIME_GUARD_IMAGE (in .env) points to, then run this again. Nothing was changed." ;;
        *)
            die "could not check the dbtool container: ${out:-no output}. Nothing was changed." ;;
    esac
}

# dbtool_image: the image compose resolves for the dbtool service (best effort, for messages only)
dbtool_image() {
    local img
    img="$(dc_all config --images 2>/dev/null | grep -v -e postgres -e web | head -n 1)"
    echo "${img:-unknown}"
}

run_tool() {
    check_tool_image
    local -a envs=()
    local v
    for v in SRC_HOST SRC_PORT SRC_USER SRC_PASS SRC_DB DST_HOST DST_PORT DST_USER DST_PASS DST_DB RESTORE_FILE OUT_NAME \
        QUIESCED BACKUP_TRIGGER BACKUP_NOTE APP_VERSION_HINT APP_COMMIT_HINT BACKUP_UMASK RESTORE_LOCK_TIMEOUT; do
        if [[ -n "${!v+x}" ]]; then envs+=(-e "$v"); fi
    done
    dc_all run --rm --no-deps "${envs[@]}" \
        -e FORCE="$FORCE" -e SKIP_CRON="$SKIP_CRON" \
        -v "$(backups_dir):/backups" \
        ${TOOL_RUN_ARGS[@]+"${TOOL_RUN_ARGS[@]}"} dbtool "$1"
}

# detect_app_version: best-effort version/commit of the backend IMAGE, recorded in the manifest so a backup says
# which release produced it. Never fails: with no answer the manifest simply has no app_version line.
detect_app_version() {
    local img v c
    img="$(dc images -q "$BACKEND_SERVICE" 2>/dev/null | head -n 1)" || true
    [[ -n "$img" ]] || return 0
    v="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$img" 2>/dev/null || true)"
    c="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$img" 2>/dev/null || true)"
    [[ "$v" == "<no value>" ]] && v=""
    [[ "$c" == "<no value>" ]] && c=""
    if [[ -n "$v" ]]; then export APP_VERSION_HINT="$v"; fi
    if [[ -n "$c" ]]; then export APP_COMMIT_HINT="$c"; fi
    return 0
}

# run_admin <db_admin args...>: app-side CLI in a one-off backend container. The image's
# entrypoint (which would migrate first) is bypassed so `verify` stays read-only.
run_admin() {
    local -a build=()
    [[ "${DBCTL_BUILD:-0}" == 1 ]] && build=(--build)
    dc_all run --rm --no-deps -T ${build[@]+"${build[@]}"} --entrypoint python \
        ${ADMIN_RUN_ARGS[@]+"${ADMIN_RUN_ARGS[@]}"} \
        "$BACKEND_SERVICE" -m app.scripts.db_admin "$@"
}

# host_dir_and_name <path> -> HDIR (absolute dir) and HBASE
host_dir_and_name() {
    HDIR="$(cd "$(dirname "$1")" 2>/dev/null && pwd)" || die "directory of $1 does not exist"
    HBASE="$(basename "$1")"
}

# Persist the new mode in .env (and, for the dev/release wrapper, via DBCTL_ON_MODE_CHANGE),
# then recreate the backend so it re-reads its environment.
apply_mode() {
    set_env_value DB_MODE "$1"
    if [[ -n "${DBCTL_ON_MODE_CHANGE:-}" ]]; then "$DBCTL_ON_MODE_CHANGE" "$1"; fi
    info "backend -> $1 mode"
    dc up -d --force-recreate "$BACKEND_SERVICE"
    recreate_worker
}

# The worker reads the same .env as the backend: after a DB_MODE change it must be recreated, or it would keep
# dumping the OLD database. Best effort (older compose files have no worker).
recreate_worker() {
    dc up -d --force-recreate "$WORKER_SERVICE" ||
        echo "dbctl: WARNING: could not recreate $WORKER_SERVICE; run: docker compose -f $COMPOSE_FILE up -d --force-recreate $WORKER_SERVICE" >&2
}

# ---- commands ---------------------------------------------------------------
cmd_status() {
    local mode
    mode="$(current_mode)"
    info "DB_MODE=$mode"
    if [[ "$mode" == container ]]; then
        info "backend connects to: $DB_SERVICE:5432 (bundled; PG_HOST/PG_PORT are ignored)"
    else
        info "backend connects to: $(get_env PG_HOST):$(get_env PG_PORT) (standalone)"
    fi
    print_storage_locations
    dc ps || true
    print_db_access
}

cmd_use() {
    [[ ${#POSITIONAL[@]} -eq 1 && ( "${POSITIONAL[0]}" == external || "${POSITIONAL[0]}" == container ) ]] ||
        die "usage: use external|container [-y]"
    local to="${POSITIONAL[0]}" orig
    orig="$(current_mode)"
    if [[ "$orig" == "$to" ]]; then
        info "already in $to mode"
        return 0
    fi
    check_compose_for_mode "$to"
    confirm "Switch to $to mode WITHOUT moving any data: the backend will use a different (possibly empty) database. Use to-$to to carry the data over instead."
    dc stop "$BACKEND_SERVICE" || true
    set_env_value DB_MODE "$to"
    if [[ -n "${DBCTL_ON_MODE_CHANGE:-}" ]]; then "$DBCTL_ON_MODE_CHANGE" "$to"; fi
    prepare
    start_db_if_container
    recreate_worker
    print_db_access
    info "now in $to mode; backend stopped. Next: $SELF init   (creates schema + required data, then starts the backend)"
}

cmd_init() {
    local was_running=0
    prepare
    print_storage_locations
    local -a args=(init --seed-mode "$SEED_MODE")
    ADMIN_RUN_ARGS=()
    if [[ -n "$SEED_FILE" ]]; then
        [[ -f "$SEED_FILE" ]] || die "seed file not found: $SEED_FILE"
        host_dir_and_name "$SEED_FILE"
        ADMIN_RUN_ARGS=(-v "$HDIR:/seed:ro")
        args+=(--seed "/seed/$HBASE")
    fi
    start_db_if_container
    if backend_running; then
        was_running=1
        info "stopping backend during init"
        dc stop "$BACKEND_SERVICE" || true
    fi
    if ! run_admin "${args[@]}"; then
        if [[ "$was_running" == 1 ]]; then dc up -d "$BACKEND_SERVICE" || true; fi
        die "init failed; see messages above."
    fi
    info "database initialised; starting backend"
    dc up -d "$BACKEND_SERVICE"
    print_db_access
}

cmd_verify() {
    prepare
    start_db_if_container
    ADMIN_RUN_ARGS=()
    run_admin verify
}

cmd_backup() {
    prepare
    local mode rc=0
    mode="$(current_mode)"
    export_side SRC "$mode"
    start_db_if_container
    if [[ -n "$NAME" ]]; then
        [[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "--name may only contain letters, digits, . _ -"
        export OUT_NAME="$NAME"
    fi
    if [[ -n "$NOTE" ]]; then export BACKUP_NOTE="$NOTE"; fi
    export BACKUP_TRIGGER="${BACKUP_TRIGGER:-cli}"
    detect_app_version
    TOOL_RUN_ARGS=()
    if [[ "$QUIESCE" == 1 ]]; then
        export QUIESCED=1
        if backend_running; then
            info "stopping backend for a quiesced backup (monitoring pauses until it finishes)"
            RESUME_BACKEND=1
            dc stop "$BACKEND_SERVICE" || true
        fi
    fi
    run_tool dump || rc=$?
    if [[ "$RESUME_BACKEND" == 1 ]]; then
        RESUME_BACKEND=0
        dc up -d "$BACKEND_SERVICE" || true
    fi
    [[ "$rc" -eq 0 ]] || die "backup failed (exit $rc). Nothing usable was published: a backup exists only when its .manifest exists."
    info "backup written to $(backups_dir) (the .dump, .manifest and .cron.sql files belong together)"
}

cmd_restore() {
    [[ ${#POSITIONAL[@]} -eq 1 ]] || die "usage: restore FILE [--force] [--skip-cron] [-y]"
    local file="${POSITIONAL[0]}" was_running=0 mode rc=0
    [[ -f "$file" ]] || die "backup file not found: $file"
    prepare
    mode="$(current_mode)"
    host_dir_and_name "$file"
    confirm "Restore '$file' into the ACTIVE $mode database (schema uptime_monitor is replaced; the backend is stopped meanwhile)."
    export_side DST "$mode"
    export RESTORE_FILE="/restore-src/$HBASE"
    TOOL_RUN_ARGS=(-v "$HDIR:/restore-src:ro")
    start_db_if_container
    # Refuse BEFORE touching the backend if another database operation is running.
    if run_tool lockcheck >/dev/null; then :; else
        case "$?" in
            1) die "another database operation is in progress (see the message above); nothing was changed and the backend was not stopped." ;;
            *) die "the pre-check could not run (see the message above); nothing was changed and the backend was not stopped." ;;
        esac
    fi
    if backend_running; then
        was_running=1
        dc stop "$BACKEND_SERVICE" || true
    fi
    run_tool restore || rc=$?
    case "$rc" in
        0)
            info "restored. Starting backend (it applies newer migrations if the backup is older), then run: $SELF verify"
            dc up -d "$BACKEND_SERVICE"
            ;;
        1)
            # Failed before the swap (refused, unreadable, rolled back): the database is as it was.
            if [[ "$was_running" == 1 ]]; then dc up -d "$BACKEND_SERVICE" || true; fi
            die "restore failed; the target database is unchanged. Backend restarted if it was running."
            ;;
        3)
            # The swap happened, a later step failed: do NOT bring an application up on a doubtful database.
            echo "dbctl: restore FAILED AFTER the database was replaced; its contents may be inconsistent." >&2
            echo "dbctl: the backend was left STOPPED on purpose. The previous schema was saved next to the backup" >&2
            echo "dbctl: ($(backups_dir)/*-target-before-replace.dump, newest file) when --force replaced an existing one." >&2
            echo "dbctl: next: fix the cause shown above and run '$SELF verify', or put the previous schema back with" >&2
            echo "dbctl:       $SELF restore <that file> --force   and start the backend: docker compose -f $COMPOSE_FILE up -d $BACKEND_SERVICE" >&2
            exit 3
            ;;
        *)
            echo "dbctl: restore ended abnormally (exit $rc); the state of the database is unknown." >&2
            echo "dbctl: the backend was left STOPPED on purpose. Run '$SELF verify' to inspect the database." >&2
            exit "$rc"
            ;;
    esac
}

cmd_seed_export() {
    [[ ${#POSITIONAL[@]} -eq 1 ]] || die "usage: seed-export FILE"
    prepare
    start_db_if_container
    host_dir_and_name "${POSITIONAL[0]}"
    ADMIN_RUN_ARGS=(-v "$HDIR:/seed")
    run_admin seed-export "/seed/$HBASE"
}

cmd_seed_import() {
    [[ ${#POSITIONAL[@]} -eq 1 ]] || die "usage: seed-import FILE [--mode merge|replace|empty]"
    [[ -f "${POSITIONAL[0]}" ]] || die "seed file not found: ${POSITIONAL[0]}"
    prepare
    start_db_if_container
    host_dir_and_name "${POSITIONAL[0]}"
    ADMIN_RUN_ARGS=(-v "$HDIR:/seed:ro")
    run_admin seed-import "/seed/$HBASE" --mode "$SEED_MODE"
}

migrate() {
    local from="$1" to="$2" orig started_db=0
    orig="$(current_mode)"
    [[ "$orig" == "$from" ]] || die "DB_MODE is $orig; nothing to migrate $from -> $to"

    check_compose_for_mode "$to"
    prepare
    confirm "Migrate ALL data $from -> $to. The backend is stopped during the copy (monitoring pauses). The $from database is left untouched."

    export_side SRC "$from"
    export_side DST "$to"
    TOOL_RUN_ARGS=()

    info "stopping backend"
    dc stop "$BACKEND_SERVICE" || true

    info "starting bundled db"
    if dc_all up -d --wait "$DB_SERVICE"; then
        started_db=1
    else
        dc up -d "$BACKEND_SERVICE" || true
        die "bundled db did not start or become healthy; nothing was migrated. Backend restarted in $orig mode. If the message above is a port conflict, set a free DB_PUBLISH_PORT in .env."
    fi

    if ! run_tool copy; then
        info "migration FAILED; source untouched. Restarting backend in $orig mode."
        if [[ "$to" == container && "$started_db" == 1 ]]; then dc_all stop "$DB_SERVICE" || true; fi
        dc up -d "$BACKEND_SERVICE" || true
        exit 1
    fi

    apply_mode "$to"
    if [[ "$to" == external ]]; then
        # keep the container's data directory as a fallback copy, but stop the service
        dc_all stop "$DB_SERVICE" || true
    fi
    info "done. Roll back any time with: $SELF to-$from   ($from data was not modified)"
    if [[ "$to" == container ]]; then print_db_access; fi
}

cmd_psql() {
    local mode
    mode="$(current_mode)"
    prepare
    if [[ "$mode" == container ]]; then
        dc_all exec "$DB_SERVICE" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    else
        export_side SRC external
        dc_all run --rm --no-deps -e PGPASSWORD="$SRC_PASS" --entrypoint psql dbtool \
            -h "$SRC_HOST" -p "$SRC_PORT" -U "$SRC_USER" -d "$SRC_DB"
    fi
}

case "$CMD" in
    status) cmd_status ;;
    use) cmd_use ;;
    init) cmd_init ;;
    verify) cmd_verify ;;
    backup) cmd_backup ;;
    restore) cmd_restore ;;
    seed-export) cmd_seed_export ;;
    seed-import) cmd_seed_import ;;
    to-container) migrate external container ;;
    to-external) migrate container external ;;
    psql) cmd_psql ;;
    *) usage ;;
esac
