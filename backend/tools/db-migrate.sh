#!/bin/sh
# db-migrate.sh - back up, restore and copy the full uptime_monitor schema+data.
#
# Runs inside the `dbtool` container (postgres client tools), or anywhere pg_dump/psql exist.
#
#   db-migrate.sh dump      SRC_* -> $BACKUP_DIR/<ts>-<db>.dump  (+ .manifest, + .cron.sql)
#   db-migrate.sh restore   RESTORE_FILE -> DST_*                (verified against the manifest)
#   db-migrate.sh copy      SRC_* -> DST_*                       (dump + restore + verify)
#
# Environment:
#   SRC_HOST SRC_PORT SRC_USER SRC_PASS SRC_DB     source server (dump, copy)
#   DST_HOST DST_PORT DST_USER DST_PASS DST_DB     target server (restore, copy)
#   RESTORE_FILE   dump file to restore (restore); <file>.manifest / <file>.cron.sql are used if present
#   FORCE=1        replace an existing uptime_monitor schema on the target
#                  (the target is dumped to $BACKUP_DIR first)
#   SKIP_CRON=1    do not copy pg_cron jobs (default: refuse if they cannot be hosted)
#   QUIESCED=1     (dump only) the caller guarantees no writers, so row counts go in the manifest
#   OUT_NAME       (dump only) file name stem instead of <ts>-<db>; an existing backup is never overwritten
#   BACKUP_DIR     default /backups
#   BACKUP_UMASK   umask for every file written here (default 077: owner-only; backups hold credentials)
#   BACKUP_TRIGGER (dump only) cli | manual | scheduled   -> manifest trigger= (default cli)
#   BACKUP_NOTE    (dump only) free text, one line, max 200 chars -> manifest note=
#   APP_VERSION_HINT / APP_COMMIT_HINT   (dump only) app image version / commit -> manifest (optional)
#   RESTORE_LOCK_TIMEOUT  seconds; (restore/copy) fail and roll back instead of waiting longer than this
#                  for the locks DROP SCHEMA needs (default: wait forever, the historical behaviour)
#
# Exit codes (the caller decides what is safe to do next):
#   0  success, verified
#   1  failure BEFORE the target was modified (rolled back / refused / busy): the target is as it was
#   3  failure AFTER the target was modified (pg_cron re-creation or verification failed): the target was
#      replaced and may be inconsistent. Callers must NOT start the application automatically.
#
# Guarantees:
#   * A backup becomes visible atomically: files are written under $BACKUP_DIR/.partial and the .manifest is
#     renamed into place LAST, so "a .manifest exists" means "the .dump is complete".
#   * The source is only ever read.
#   * DROP SCHEMA (FORCE) + restore run in ONE transaction: the target ends up fully
#     replaced or exactly as it was.
#   * A dump's integrity (sha256, readable TOC) and, when quiesced, per-table row counts,
#     sequence positions, constraint/index counts, alembic revision and pg_cron jobs are
#     verified after every restore/copy.
#   * pg_cron jobs live in the `cron` schema, which a schema dump does not carry; they are
#     saved next to the dump as <file>.cron.sql and re-created on restore.

set -eu

SCHEMA="uptime_monitor"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
FORCE="${FORCE:-0}"
SKIP_CRON="${SKIP_CRON:-0}"
QUIESCED="${QUIESCED:-0}"
OUT_NAME="${OUT_NAME:-}"
RESTORE_FILE="${RESTORE_FILE:-}"
BACKUP_UMASK="${BACKUP_UMASK:-077}"
BACKUP_TRIGGER="${BACKUP_TRIGGER:-cli}"
BACKUP_NOTE="${BACKUP_NOTE:-}"
APP_VERSION_HINT="${APP_VERSION_HINT:-}"
APP_COMMIT_HINT="${APP_COMMIT_HINT:-}"
RESTORE_LOCK_TIMEOUT="${RESTORE_LOCK_TIMEOUT:-}"
PARTIAL_DIR="$BACKUP_DIR/.partial"
LOCK_DIR="$BACKUP_DIR/.dm/locks"
EXIT_COMMITTED=3   # failure after the target was modified (see "Exit codes")

# Everything this script writes holds database contents (and pg_cron commands): owner-only by default.
case "$BACKUP_UMASK" in [0-7][0-7][0-7]) umask "$BACKUP_UMASK" ;; *) printf '%s\n' "[db-migrate] ERROR: BACKUP_UMASK must be 3 octal digits" >&2; exit 1 ;; esac
case "$RESTORE_LOCK_TIMEOUT" in "" | *[!0-9]*) [ -z "$RESTORE_LOCK_TIMEOUT" ] || { printf '%s\n' "[db-migrate] ERROR: RESTORE_LOCK_TIMEOUT must be whole seconds" >&2; exit 1; } ;; esac

OBJ_SQL="SELECT (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='$SCHEMA')||' constraints, '||(SELECT count(*) FROM pg_indexes WHERE schemaname='$SCHEMA')||' indexes'"

log()  { printf '%s\n' "[db-migrate] $*"; }
fail() { printf '%s\n' "[db-migrate] ERROR: $*" >&2; exit 1; }
# fail_committed: the target was already modified, so the caller must treat it as possibly inconsistent.
fail_committed() { printf '%s\n' "[db-migrate] ERROR: $*" >&2; exit "$EXIT_COMMITTED"; }

# ---- cleanup: never leave half-written backups or plaintext restore scripts behind ---------------
CLEAN_STEM=""      # set while a dump is being written under .partial
CLEAN_FILES=""     # extra temp files to remove on exit (space separated; names never contain spaces)
cleanup() {
  if [ -n "$CLEAN_STEM" ]; then rm -f "$PARTIAL_DIR/$CLEAN_STEM" "$PARTIAL_DIR/$CLEAN_STEM".* 2>/dev/null || true; fi
  # shellcheck disable=SC2086
  if [ -n "$CLEAN_FILES" ]; then rm -f $CLEAN_FILES 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# sweep_stale <exclusive>: remove leftovers of runs that were killed. With the exclusive lock held no other
# run exists, so every .restore-*.sql is stale; .partial files are only swept by age while others may run.
sweep_stale() {
  [ -d "$BACKUP_DIR" ] || return 0
  if [ "$1" = "exclusive" ]; then rm -f "$BACKUP_DIR"/.restore-*.sql 2>/dev/null || true; fi
  if [ -d "$PARTIAL_DIR" ]; then find "$PARTIAL_DIR" -type f -mmin +1440 -exec rm -f {} + 2>/dev/null || true; fi
}

# ---- locking: one destructive database operation at a time (CLI and, later, the worker share the file) ----
HAVE_FLOCK=1; command -v flock >/dev/null 2>&1 || HAVE_FLOCK=0
# acquire_lock <shared|exclusive>: dumps may run side by side; restore/copy need the database to themselves.
acquire_lock() {
  [ "$HAVE_FLOCK" = 1 ] || { log "WARN: flock not available; concurrent operations are not prevented"; return 0; }
  mkdir -p "$LOCK_DIR" || fail "cannot create $LOCK_DIR"
  exec 9>"$LOCK_DIR/db.lock" || fail "cannot open lock file $LOCK_DIR/db.lock"
  _flag="-x"; [ "$1" = "shared" ] && _flag="-s"
  flock -n "$_flag" 9 || fail "another database operation is in progress (lock: $LOCK_DIR/db.lock). Wait for it to finish, then retry."
}

need() { eval "v=\${$1:-}"; [ -n "$v" ] || fail "missing required env var $1"; }
need_side() { for s in HOST PORT USER PASS DB; do need "$1_$s"; done; }

# side_vars <SRC|DST>: set h p u w d for that side
side_vars() { eval "h=\$${1}_HOST p=\$${1}_PORT u=\$${1}_USER w=\$${1}_PASS d=\$${1}_DB"; }

# q <side> <sql>: unaligned, tuples-only output
q() {
  side_vars "$1"
  PGPASSWORD="$w" PGCONNECT_TIMEOUT=10 psql -X -h "$h" -p "$p" -U "$u" -d "$d" -v ON_ERROR_STOP=1 -At -c "$2"
}

# side_exec <side> <cmd> [args...]: run a pg_* tool against that side
side_exec() {
  side_vars "$1"; shift; cmd="$1"; shift
  PGPASSWORD="$w" "$cmd" -h "$h" -p "$p" -U "$u" "$@" -d "$d"
}

# side_psql_file <side> <file> [psql args...]: apply a SQL file in a single transaction
side_psql_file() {
  side_vars "$1"; f="$2"; shift 2
  PGPASSWORD="$w" psql -X -q -h "$h" -p "$p" -U "$u" -d "$d" -v ON_ERROR_STOP=1 --single-transaction "$@" -f "$f"
}

major_of() { echo $(($1 / 10000)); }

check_side() {
  need_side "$1"
  q "$1" "SELECT 1" >/dev/null 2>&1 || fail "cannot connect to $1 database"
  ver="$(q "$1" "SHOW server_version_num")"
  log "$1 server_version_num=$ver"
  eval "${1}_VER=$ver"
}

has_schema() { [ "$(q "$1" "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='$SCHEMA')")" = "t" ]; }
table_list() {
  q "$1" "SELECT table_name FROM information_schema.tables
          WHERE table_schema='$SCHEMA' AND table_type='BASE TABLE' ORDER BY 1"
}

warn_other_schemas() {
  other="$(q "$1" "SELECT string_agg(nspname, ', ') FROM pg_namespace n
                   WHERE nspname NOT IN ('$SCHEMA','information_schema','cron') AND nspname NOT LIKE 'pg\\_%'
                     AND EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace=n.oid AND c.relkind IN ('r','p','v','m'))")"
  [ -z "$other" ] || log "WARN: $1 also has other schemas with tables that are NOT included: $other"
}

# ---- pg_cron ---------------------------------------------------------------------
has_cron() { [ "$(q "$1" "SELECT to_regclass('cron.job') IS NOT NULL")" = "t" ]; }

cron_job_count() { if has_cron "$1"; then q "$1" "SELECT count(*) FROM cron.job WHERE database = current_database()"; else echo 0; fi; }

# Can DST host pg_cron for DST_DB? (installed, preloaded, cron.database_name matches)
cron_capable() {
  [ "$(q DST "SELECT count(*) FROM pg_available_extensions WHERE name='pg_cron'")" = "1" ] || return 1
  q DST "SHOW shared_preload_libraries" | grep -q pg_cron || return 1
  [ "$(q DST "SHOW cron.database_name" 2>/dev/null)" = "$DST_DB" ] || return 1
}

# SQL that re-creates this database's jobs. The database name and the job owner are the psql variables
# :'target_db' and :'target_user', so the same file restores into a differently named database and onto a
# server that has other roles: jobs always run as the role that performs the restore (DST_USER).
cron_jobs_sql() {
  q "$1" "SELECT CASE WHEN jobname IS NULL
            THEN format('SELECT cron.alter_job(cron.schedule(%L, %L), database => :''target_db'', username => :''target_user'', active => %L);', schedule, command, active)
            ELSE format('SELECT cron.schedule_in_database(%L, %L, %L, :''target_db'', :''target_user'', %L);', jobname, schedule, command, active)
          END
          FROM cron.job WHERE database = current_database() ORDER BY jobid"
}

# ---- state listing / manifest ------------------------------------------------------
# Normalised "what is in this database" lines; counts/sequences only when quiesced.
state_listing() {
  _side="$1"; _quiesced="$2"
  echo "alembic=$(q "$_side" "SELECT version_num FROM $SCHEMA.alembic_version" 2>/dev/null || echo MISSING)"
  echo "objects=$(q "$_side" "$OBJ_SQL")"
  for _t in $(table_list "$_side"); do
    if [ "$_quiesced" = "1" ]; then _c="$(q "$_side" "SELECT count(*) FROM $SCHEMA.$_t")"; else _c="-"; fi
    echo "table.$_t=$_c"
  done
  if [ "$_quiesced" = "1" ]; then
    q "$_side" "SELECT 'seq.'||sequencename||'='||COALESCE(last_value::text,'null') FROM pg_sequences WHERE schemaname='$SCHEMA' ORDER BY 1"
  fi
  if has_cron "$_side"; then
    q "$_side" "SELECT 'cronjob2='||md5(coalesce(jobname,'')||'|'||schedule||'|'||command||'|'||active::text)
                FROM cron.job WHERE database = current_database() ORDER BY 1"
  fi
}

# one_line <text> <max>: strip control characters (incl. newlines) and cut, so a value can never add manifest keys
one_line() { printf '%s' "$1" | tr -d '\000-\037\177' | cut -c1-"$2"; }

write_manifest() { # side dumpfile out quiesced trigger
  {
    echo "format=1"
    echo "created=$(date -u +%Y%m%dT%H%M%SZ)"
    echo "source_db=$(q "$1" "SELECT current_database()")"
    echo "server_version_num=$(q "$1" "SHOW server_version_num")"
    echo "quiesced=$4"
    echo "sha256=$(sha256sum "$2" | cut -d' ' -f1)"
    echo "cron_jobs=$(cron_job_count "$1")"
    # Additive keys (manifest v1 stays readable by older tooling: verification only reads the keys below).
    echo "schema=$SCHEMA"
    echo "size_bytes=$(wc -c <"$2" | tr -d ' ')"
    echo "pg_dump_version=$(pg_dump --version | sed 's/^[^0-9]*//' | cut -d' ' -f1)"
    echo "trigger=$(one_line "${5:-cli}" 32)"
    [ -z "$APP_VERSION_HINT" ] || echo "app_version=$(one_line "$APP_VERSION_HINT" 64)"
    [ -z "$APP_COMMIT_HINT" ] || echo "app_commit=$(one_line "$APP_COMMIT_HINT" 64)"
    [ -z "$BACKUP_NOTE" ] || echo "note=$(one_line "$BACKUP_NOTE" 200)"
    state_listing "$1" "$4"
  } >"$3"
}

manifest_get() { grep "^$2=" "$1" | head -n 1 | cut -d= -f2-; }

# verify_against_manifest <side> <manifest>: 0 = identical
verify_against_manifest() {
  _m="$2"; _q="$(manifest_get "$_m" quiesced)"
  _exp="$(mktemp)"; _act="$(mktemp)"
  # Manifests written before cronjob2= fingerprint the job OWNER too, which a restore onto another role replaces on
  # purpose: for those the fingerprints are left out on both sides and the job count (cron_jobs=) is compared instead.
  _cron_skip="$SKIP_CRON"; _legacy_cron=0
  if grep -q '^cronjob=' "$_m"; then _legacy_cron=1; _cron_skip=1; fi
  grep -E '^(alembic|objects|table\.|seq\.|cronjob)' "$_m" | { if [ "$_cron_skip" = "1" ]; then grep -v '^cronjob'; else cat; fi; } | sort >"$_exp"
  state_listing "$1" "$_q" | { if [ "$_cron_skip" = "1" ]; then grep -v '^cronjob'; else cat; fi; } | sort >"$_act"
  if [ "$_legacy_cron" = 1 ] && [ "$SKIP_CRON" != "1" ]; then
    _want="$(manifest_get "$_m" cron_jobs)"; _have="$(cron_job_count "$1")"
    if [ "${_want:-0}" != "$_have" ]; then
      log "  MISMATCH: backup had ${_want:-0} pg_cron job(s), target has $_have"
      rm -f "$_exp" "$_act"; return 1
    fi
  fi
  if diff "$_exp" "$_act" >/dev/null; then
    _tables="$(grep -c '^table\.' "$_exp" || true)"
    if [ "$_q" = "1" ]; then
      log "  verified: $_tables tables (row counts), sequences, $(grep '^objects=' "$_exp" | cut -d= -f2), alembic $(grep '^alembic=' "$_exp" | cut -d= -f2)"
    else
      log "  verified: $_tables tables, $(grep '^objects=' "$_exp" | cut -d= -f2), alembic $(grep '^alembic=' "$_exp" | cut -d= -f2) (row counts not recorded: backup was taken from a live database)"
    fi
    [ "$_cron_skip" = "1" ] || [ "$(grep -c '^cronjob' "$_exp" || true)" = "0" ] || log "  verified: $(grep -c '^cronjob' "$_exp") pg_cron job(s)"
    [ "$_legacy_cron" = 0 ] || [ "$SKIP_CRON" = "1" ] || [ "${_want:-0}" = "0" ] || log "  verified: $_want pg_cron job(s) (by count: this backup predates job fingerprints without the owner role)"
    rm -f "$_exp" "$_act"; return 0
  fi
  log "  MISMATCH (< expected from backup, > found on target):"
  diff "$_exp" "$_act" | sed 's/^/[db-migrate]    /' | head -n 30
  rm -f "$_exp" "$_act"; return 1
}

# ---- dump / restore building blocks -------------------------------------------------
# do_dump <side> <final-file> <quiesced> [trigger]: dump + sidecar files into .partial/, prove the dump is
# readable, then publish with renames; the .manifest goes last, so a visible manifest means a complete backup.
do_dump() {
  _final="$2"; _dir="$(dirname "$_final")"; _base="$(basename "$_final")"
  mkdir -p "$_dir" "$PARTIAL_DIR"
  [ ! -e "$_final" ] || fail "backup already exists, refusing to overwrite: $_final"
  CLEAN_STEM="$_base"
  _part="$PARTIAL_DIR/$_base"
  side_exec "$1" pg_dump -Fc -n "$SCHEMA" --no-owner --no-privileges -f "$_part"
  [ -s "$_part" ] || fail "dump file is empty: $_final"
  pg_restore --list "$_part" >/dev/null 2>&1 || fail "dump is not readable by pg_restore: $_final"
  _cron=0
  if has_cron "$1" && [ "$(cron_job_count "$1")" -gt 0 ]; then cron_jobs_sql "$1" >"$_part.cron.sql"; _cron=1; fi
  write_manifest "$1" "$_part" "$_part.manifest" "$3" "${4:-$BACKUP_TRIGGER}"
  _size="$(wc -c <"$_part" | tr -d ' ')"
  # publish: sidecars first, manifest last (same filesystem, so every mv is an atomic rename)
  if [ "$_cron" = 1 ]; then mv "$_part.cron.sql" "$_final.cron.sql"; fi
  mv "$_part" "$_final"
  mv "$_part.manifest" "$_final.manifest"
  CLEAN_STEM=""
  log "dump written: $_final ($_size bytes) + manifest$([ "$_cron" = 1 ] && echo ' + cron jobs')"
}

# restore_failure_cause <psql stderr>: " -- <last ERROR line>" plus what to do about the usual cause of a role mismatch
# (an existing target schema that belongs to another role than DST_USER). Prints nothing when there is no error line.
restore_failure_cause() {
  _line="$(printf '%s\n' "$1" | grep -E '(ERROR|FATAL):' | tail -n 1 | sed -E 's/^.*(ERROR|FATAL): *//')"
  [ -n "$_line" ] || return 0
  printf ' -- PostgreSQL said: %s' "$_line"
  case "$_line" in
    *"must be owner"*)
      _owner="$(q DST "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname='$SCHEMA'" 2>/dev/null || true)"
      printf '. The existing %s schema on the target belongs to role %s, not to the configured user %s. Connect as the owning role (PG_USER / PG_PASS), or as a superuser run: REASSIGN OWNED BY %s TO %s;' \
        "$SCHEMA" "${_owner:-<unknown>}" "$DST_USER" "${_owner:-<owner>}" "$DST_USER"
      ;;
  esac
}

# apply_restore <dumpfile>: (optional DROP) + restore into DST in one transaction
apply_restore() {
  q DST "CREATE EXTENSION IF NOT EXISTS btree_gist" >/dev/null 2>&1 || \
    fail "cannot create extension btree_gist on target (needs CREATE privilege on the database; the schema uses a GiST exclusion constraint)"
  # The rendered script is the whole schema in plain SQL: owner-only (umask) and removed on every exit path.
  _sql="$BACKUP_DIR/.restore-$$.sql"
  CLEAN_FILES="$CLEAN_FILES $_sql"
  {
    # Optional: give up (and roll back) instead of queueing behind long-running sessions. A waiting
    # DROP SCHEMA also blocks every new reader of the schema, so an unbounded wait is not harmless.
    if [ -n "$RESTORE_LOCK_TIMEOUT" ]; then printf "SET lock_timeout = '%ss';\n" "$RESTORE_LOCK_TIMEOUT"; fi
    printf 'DROP SCHEMA IF EXISTS %s CASCADE;\n' "$SCHEMA"
    pg_restore --no-owner --no-privileges -f - "$1"
  } >"$_sql" || fail "could not render restore script from $1"
  # The script is rendered by the pg_restore CLIENT (the image ships a recent one) but applied by the target SERVER,
  # which may be older. Client 17+ writes `SET transaction_timeout`, a parameter servers before 17 do not know, and
  # the whole restore would fail on it. The setting only guards against long transactions: dropping it is harmless.
  if [ "$(major_of "${DST_VER:-0}")" -lt 17 ]; then
    sed '/^SET transaction_timeout = /d' "$_sql" >"$_sql.tmp" && mv "$_sql.tmp" "$_sql" || fail "could not adapt the restore script to the target server version"
  fi
  log "restoring into target (single transaction)"
  _rerr="$(side_psql_file DST "$_sql" 2>&1 >/dev/null)" || \
    fail "restore failed and was rolled back: the target is exactly as it was before. Source/backup untouched: $1$(restore_failure_cause "$_rerr")"
  rm -f "$_sql"
}

# cron_sql_for_target <sidecar>: the job SQL with the job owner set to the psql variable :'target_user'. Sidecars
# written by older versions carry the SOURCE role as a literal ('alice'), a role the target server usually does not
# have; those are rewritten here. Current sidecars already use the variable and pass through unchanged.
cron_sql_for_target() {
  sed -E "s/(:'target_db', )'([^']|'')*'(, )/\1:'target_user'\3/; s/(username => )'([^']|'')*'/\1:'target_user'/" "$1"
}

# apply_cron <dumpfile>: re-create pg_cron jobs from <dumpfile>.cron.sql on DST (owned by DST_USER)
apply_cron() {
  [ -s "$1.cron.sql" ] || return 0
  [ "$SKIP_CRON" != "1" ] || return 0
  q DST "CREATE EXTENSION IF NOT EXISTS pg_cron" >/dev/null 2>&1 || fail_committed "schema restored, but extension pg_cron could not be created on the target. Fix pg_cron, then re-run with FORCE=1."
  log "re-creating pg_cron job(s)"
  _cs="$(mktemp)"
  CLEAN_FILES="$CLEAN_FILES $_cs"
  {
    echo "SELECT cron.unschedule(jobid) FROM cron.job WHERE database = :'target_db';"
    cron_sql_for_target "$1.cron.sql"
  } >"$_cs"
  side_psql_file DST "$_cs" -v "target_db=$DST_DB" -v "target_user=$DST_USER" >/dev/null || fail_committed "schema restored, but re-creating pg_cron jobs failed. Re-run with FORCE=1 after fixing pg_cron on the target."
  rm -f "$_cs"
}

# target_guard <dumped-server-major>: shared checks before replacing/creating on DST
target_guard() {
  check_side DST
  _dm="$(major_of "$DST_VER")"
  [ "$1" -le "$_dm" ] || fail "backup comes from PostgreSQL $1 but target is $_dm; it cannot be restored into an older major. Use a newer db_image for the bundled db."
  DST_HAS_SCHEMA=f
  if has_schema DST; then
    DST_HAS_SCHEMA=t
    [ "$FORCE" = "1" ] || fail "target already contains schema $SCHEMA. Refusing to overwrite. Re-run with FORCE=1 to replace it (the target is dumped first)."
  fi
}

safety_dump_target() { # ts
  [ "$DST_HAS_SCHEMA" = "t" ] || return 0
  _f="$BACKUP_DIR/$1-${DST_DB}-target-before-replace.dump"
  log "FORCE=1: saving existing target schema to $_f"
  do_dump DST "$_f" 1 pre-restore
}

# ---- commands --------------------------------------------------------------------------
cmd_dump() {
  need_side SRC
  check_side SRC
  warn_other_schemas SRC
  _stem="${OUT_NAME:-$(date -u +%Y%m%dT%H%M%SZ)-${SRC_DB}}"
  case "$_stem" in "" | .* | *[!A-Za-z0-9._-]*) fail "OUT_NAME may only contain letters, digits, . _ - and must not start with a dot" ;; esac
  do_dump SRC "$BACKUP_DIR/$_stem.dump" "$QUIESCED" "$BACKUP_TRIGGER"
}

# restore_unreadable_hint <pg_restore stderr> <manifest>: what to do about the two usual causes (prints nothing otherwise)
restore_unreadable_hint() {
  case "$1" in
    *"unsupported version"*)
      _w=""; [ -s "$2" ] && _w="$(manifest_get "$2" pg_dump_version)"
      printf ' -- This tool image has %s but the dump was written by pg_dump %s. A pg_restore cannot read dumps written by a newer pg_dump. Restore with a tool whose PostgreSQL major version is >= the dump'"'"'s (the application image has the same client as the web UI), or restore from the web UI.' \
        "$(pg_restore --version 2>/dev/null | head -n 1)" "${_w:-of a newer version}"
      ;;
    *"ermission denied"*)
      printf ' -- The file is not readable by the user running this tool (backups are created owner-only). Run the tool as the file owner or as root, or relax the mode of the .dump file.'
      ;;
  esac
}

cmd_restore() {
  need_side DST
  [ -n "$RESTORE_FILE" ] || fail "missing RESTORE_FILE"
  [ -s "$RESTORE_FILE" ] || fail "restore file not found or empty: $RESTORE_FILE"
  _man="$RESTORE_FILE.manifest"; _dmaj=0
  # Keep pg_restore's own complaint: "not readable" has several very different causes (see restore_unreadable_hint).
  _lerr="$(pg_restore --list "$RESTORE_FILE" 2>&1 >/dev/null)" || \
    fail "not a readable pg_dump custom-format file: $RESTORE_FILE. pg_restore said: $(printf '%s' "$_lerr" | head -n 3 | tr '\n' ' ')$(restore_unreadable_hint "$_lerr" "$_man")"
  if [ -s "$_man" ]; then
    [ "$(manifest_get "$_man" sha256)" = "$(sha256sum "$RESTORE_FILE" | cut -d' ' -f1)" ] || fail "checksum mismatch: $RESTORE_FILE does not match its manifest (file changed or corrupted)"
    log "checksum ok; backup of '$(manifest_get "$_man" source_db)' taken $(manifest_get "$_man" created), alembic $(manifest_get "$_man" alembic)"
    _dmaj="$(major_of "$(manifest_get "$_man" server_version_num)")"
    _cj="$(manifest_get "$_man" cron_jobs)"
  else
    log "WARN: no manifest next to the dump; integrity and contents cannot be verified against it"
    _cj=0
  fi
  target_guard "$_dmaj"
  if [ "${_cj:-0}" -gt 0 ] && [ "$SKIP_CRON" != "1" ]; then
    cron_capable || fail "backup contains $_cj pg_cron job(s) but the target cannot host pg_cron in database $DST_DB (needs the extension available, shared_preload_libraries=pg_cron and cron.database_name=$DST_DB). Fix the target, or re-run with SKIP_CRON=1 to restore WITHOUT the jobs."
  fi
  _ts="$(date -u +%Y%m%dT%H%M%SZ)"
  safety_dump_target "$_ts"
  apply_restore "$RESTORE_FILE"
  apply_cron "$RESTORE_FILE"
  log "verifying"
  if [ -s "$_man" ]; then
    verify_against_manifest DST "$_man" || fail_committed "verification failed AFTER the target was replaced. The target may be inconsistent; the backup file is untouched: $RESTORE_FILE"
  else
    [ "$(q DST "SELECT to_regclass('$SCHEMA.alembic_version') IS NOT NULL")" = "t" ] || fail_committed "restored schema has no alembic_version (the target was replaced)"
  fi
  log "OK: restore verified."
}

cmd_copy() {
  need_side SRC; need_side DST
  check_side SRC
  _smaj="$(major_of "$SRC_VER")"
  target_guard "$_smaj"

  [ "$(q SRC "SELECT to_regclass('$SCHEMA.alembic_version') IS NOT NULL")" = "t" ] || \
    fail "source has no $SCHEMA.alembic_version (nothing to migrate, or an uninitialised database). Initialise it first: make db-init"
  log "source alembic revision: $(q SRC "SELECT version_num FROM $SCHEMA.alembic_version")"
  warn_other_schemas SRC

  _jobs="$(cron_job_count SRC)"
  if has_cron SRC; then
    log "source has pg_cron with $_jobs job(s) for this database"
    _other="$(q SRC "SELECT count(*) FROM cron.job WHERE database <> current_database()")"
    [ "$_other" = "0" ] || log "WARN: $_other pg_cron job(s) belong to OTHER databases and are not copied"
    if [ "$_jobs" -gt 0 ] && [ "$SKIP_CRON" != "1" ]; then
      cron_capable || fail "source has $_jobs pg_cron job(s) but the target cannot host pg_cron in database $DST_DB (needs the extension available, shared_preload_libraries=pg_cron and cron.database_name=$DST_DB). Fix the target, or re-run with SKIP_CRON=1 to migrate WITHOUT the jobs."
    fi
  fi

  _ts="$(date -u +%Y%m%dT%H%M%SZ)"
  safety_dump_target "$_ts"
  _f="$BACKUP_DIR/$_ts-${SRC_DB}.dump"
  do_dump SRC "$_f" 1 migrate  # copy is only run with writers stopped
  apply_restore "$_f"
  apply_cron "$_f"
  log "verifying"
  verify_against_manifest DST "$_f.manifest" || fail_committed "verification failed AFTER the target was replaced. The target may be inconsistent; the source is untouched. Dump: $_f"
  log "OK: migration verified. Source left untouched."
}

case "${1:-}" in
  dump) acquire_lock shared; sweep_stale shared; cmd_dump ;;
  restore) acquire_lock exclusive; sweep_stale exclusive; cmd_restore ;;
  copy) acquire_lock exclusive; sweep_stale exclusive; cmd_copy ;;
  lockcheck) acquire_lock exclusive; log "no other database operation is running" ;;
  *) fail "usage: db-migrate.sh dump|restore|copy|lockcheck" ;;
esac
