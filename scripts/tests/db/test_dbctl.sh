#!/usr/bin/env bash
# Behaviour tests for bundle/dbctl.sh: what it does with the backend and with exit codes.
#
# A fake `docker` CLI stands in for Docker: it records every compose call, keeps a "backend running" flag, and
# runs the REAL backend/tools/db-migrate.sh against a REAL PostgreSQL when dbctl asks for the dbtool container.
# So the orchestration (stop/start the backend, exit-code handling) is exercised for real; only the container
# runtime is simulated.
#
# Same connection variables as test_db_migrate.sh: TEST_PG_HOST/PORT/USER/PASS (the user may CREATE DATABASE).

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DBCTL="$ROOT/bundle/dbctl.sh"
TOOL="$ROOT/backend/tools/db-migrate.sh"

PGH="${TEST_PG_HOST:-127.0.0.1}"
PGP="${TEST_PG_PORT:-5432}"
PGU="${TEST_PG_USER:-postgres}"
PGW="${TEST_PG_PASS:-}"
DB="dm_c_$$"
WORK="$(mktemp -d)"
FAKE="$WORK/fake"
BK="$WORK/backups"
REAL_PSQL="$(command -v psql)"
PASS=0
FAIL=0

mkdir -p "$FAKE/bin" "$BK"

sql() { PGPASSWORD="$PGW" "$REAL_PSQL" -X -q -At -h "$PGH" -p "$PGP" -U "$PGU" -d "$1" -v ON_ERROR_STOP=1 -c "$2"; }
cleanup() { sql postgres "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1; rm -rf "$WORK"; }
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; [[ -n "${2:-}" ]] && printf '       %s\n' "$2"; }
eq() { [[ "$2" == "$3" ]] && ok "$1" || bad "$1" "expected '$3', got '$2'"; }
has() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1" "output lacks '$3'"; }
mkey() { grep -m1 "^$2=" "$1" | cut -d= -f2-; }

# ---- fake docker -----------------------------------------------------------------------------
cat >"$FAKE/bin/docker" <<'EOF'
#!/usr/bin/env bash
# Minimal stand-in for the docker CLI used by bundle/dbctl.sh.
echo "$*" >>"$FAKE_DIR/calls"
if [[ "${1:-}" == image && "${2:-}" == inspect ]]; then
    case "$*" in
        *image.version*) echo "${FAKE_APP_VERSION:-}" ;;
        *image.revision*) echo "${FAKE_APP_COMMIT:-}" ;;
    esac
    exit 0
fi
[[ "${1:-}" == compose ]] || exit 0
shift
profiles=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        -f) shift 2 ;;
        --profile) profiles=1; shift 2 ;;
        *) break ;;
    esac
done
sub="${1:-}"
shift || true
case "$sub" in
    version) exit 0 ;;
    config)
        echo app; echo web
        [[ "$profiles" == 1 ]] && { echo db; echo dbtool; }
        [[ "$profiles" != 1 && "${DB_MODE:-}" == container ]] && echo db
        exit 0 ;;
    ps) [[ -e "$FAKE_DIR/running" ]] && echo fakecid; exit 0 ;;
    stop) rm -f "$FAKE_DIR/running"; exit 0 ;;
    up) touch "$FAKE_DIR/running"; exit 0 ;;
    images) echo "sha256:fakeimage"; exit 0 ;;
    run)
        envs=(); backups=""; restore_dir=""; tool=""; cmd=""; entry=""
        while [[ $# -gt 0 ]]; do
            case "$1" in
                -e) [[ "$2" == *=* ]] && envs+=("$2"); shift 2 ;;
                -v)
                    src="${2%%:*}"; rest="${2#*:}"; dst="${rest%%:*}"
                    case "$dst" in
                        /backups) backups="$src" ;;
                        /restore-src) restore_dir="$src" ;;
                        *db-migrate.sh) exit 98 ;;   # dbctl must not mount the script: it lives in the image
                    esac
                    shift 2 ;;
                --entrypoint) entry="$2"; shift 2 ;;   # dbctl's check that the image contains the tool
                --rm | --no-deps | -T) shift ;;
                dbtool) cmd="$2"; break ;;
                *) shift ;;
            esac
        done
        if [[ -n "${entry:-}" ]]; then   # dbctl's check that the image contains the tool
            [[ -e "$FAKE_DIR/docker-broken" ]] && { echo "boom: cannot pull image" >&2; exit 1; }
            [[ -e "$FAKE_DIR/no-tool" ]] && echo __TOOL_MISSING__ || echo __TOOL_OK__
            exit 0
        fi
        # The real dbtool container runs /opt/tools/db-migrate.sh from the application image; stand in for it.
        tool="${FAKE_TOOL_SCRIPT:?}"
        [[ -n "${RESTORE_FILE:-}" ]] && export RESTORE_FILE="${RESTORE_FILE/#\/restore-src/$restore_dir}"
        export BACKUP_DIR="$backups"
        exec env "${envs[@]}" sh "$tool" "$cmd" ;;
esac
exit 0
EOF
chmod +x "$FAKE/bin/docker"

# ---- environment for dbctl -----------------------------------------------------------------------------
CF="$WORK/compose.yml"
echo "services: {}" >"$CF"
cat >"$WORK/.env" <<EOF
DB_MODE=external
PG_HOST=REDACTED
PG_PORT=$PGP
PG_DB=$DB
PG_USER=$PGU
PG_PASS=REDACTED
DB_BACKUP_DIR=$BK
EOF

seed() {
    sql postgres "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null
    sql postgres "CREATE DATABASE $DB" >/dev/null
    PGPASSWORD="$PGW" "$REAL_PSQL" -X -q -h "$PGH" -p "$PGP" -U "$PGU" -d "$DB" -v ON_ERROR_STOP=1 >/dev/null <<'EOF'
CREATE SCHEMA uptime_monitor;
CREATE TABLE uptime_monitor.alembic_version (version_num varchar(32) PRIMARY KEY);
INSERT INTO uptime_monitor.alembic_version VALUES ('d3f8a1c92e57');
CREATE TABLE uptime_monitor.entity (id serial PRIMARY KEY, name text NOT NULL);
INSERT INTO uptime_monitor.entity(name) VALUES ('a'), ('b'), ('c');
EOF
}
entities() { sql "$DB" "SELECT count(*) FROM uptime_monitor.entity"; }
running() { [[ -e "$FAKE/running" ]] && echo yes || echo no; }

# dbctl <args...>: sets OUT and RC; the backend flag is set by the caller beforehand
dbctl() {
    : >"$FAKE/calls"
    OUT="$(env PATH="$FAKE/bin:$PATH" FAKE_DIR="$FAKE" FAKE_TOOL_SCRIPT="$TOOL" FAKE_APP_VERSION="${FAKE_APP_VERSION:-}" FAKE_APP_COMMIT="${FAKE_APP_COMMIT:-}" \
        bash "$DBCTL" -f "$CF" "$@" 2>&1)"
    RC=$?
}
calls() { cat "$FAKE/calls"; }
latest_backup() { ls -t "$BK"/*.dump 2>/dev/null | grep -v target-before | head -n 1; }

echo "dbctl.sh behaviour tests (server ${PGH}:${PGP})"
seed

echo "== backup"
touch "$FAKE/running"
FAKE_APP_VERSION=9.9.9 FAKE_APP_COMMIT=cafe123 dbctl backup --name plain --note "nightly check"
eq "backup exits 0" "$RC" 0
M="$BK/plain.dump.manifest"
eq "manifest trigger is cli" "$(mkey "$M" trigger)" cli
eq "app version from the image label is recorded" "$(mkey "$M" app_version)" 9.9.9
eq "app commit from the image label is recorded" "$(mkey "$M" app_commit)" cafe123
eq "note is recorded" "$(mkey "$M" note)" "nightly check"
eq "a plain backup is not quiesced" "$(mkey "$M" quiesced)" 0
eq "a plain backup leaves the backend alone" "$(calls | grep -c ' stop ')" 0
eq "backup file is owner-only" "$(stat -c %a "$BK/plain.dump")" 600

dbctl backup --name nover
eq "no image labels -> no app_version" "$(grep -c '^app_version=' "$BK/nover.dump.manifest")" 0

dbctl backup --name 'bad name'
eq "an invalid --name is refused" "$RC" 1

dbctl backup --name plain
eq "reusing a backup name is refused" "$RC" 1
has "and says so" "$OUT" "refusing to overwrite"

echo "== backup --quiesce"
touch "$FAKE/running"
dbctl backup --name quiet --quiesce
eq "quiesced backup exits 0" "$RC" 0
eq "row counts are in the manifest" "$(mkey "$BK/quiet.dump.manifest" table.entity)" 3
eq "manifest says quiesced" "$(mkey "$BK/quiet.dump.manifest" quiesced)" 1
eq "backend was stopped for it" "$(calls | grep -c ' stop app')" 1
eq "backend is running again afterwards" "$(running)" yes

# ---- an image older than compose.yml / dbctl.sh (no tool inside) -----------------------------------------
touch "$FAKE/running" "$FAKE/no-tool"
dbctl backup --name nothool
eq "an image without the tool makes dbctl stop with a non-zero status" "$([[ $RC -ne 0 ]] && echo 1 || echo 0)" 1
has "the message says the image is too old" "$OUT" "does not contain /opt/tools/db-migrate.sh"
has "...and what to do" "$OUT" "Pull or rebuild"
lacks "it is not reported as a busy database" "$OUT" "another database operation"
eq "the backend was left running" "$(running)" yes
rm -f "$FAKE/no-tool"
# docker/compose failing for its own reasons (exit 1 too) is not "the tool is missing"
touch "$FAKE/docker-broken"
dbctl backup --name brokendocker
eq "a docker failure also stops dbctl" "$([[ $RC -ne 0 ]] && echo 1 || echo 0)" 1
has "the real docker error is shown" "$OUT" "boom: cannot pull image"
lacks "...and it is not blamed on an old image" "$OUT" "is older than this compose.yml"
rm -f "$FAKE/docker-broken"

SHIM="$WORK/shim"; mkdir -p "$SHIM"
printf '#!/bin/sh\nexit 1\n' >"$SHIM/pg_dump"; chmod +x "$SHIM/pg_dump"
touch "$FAKE/running"
OUT="$(env PATH="$SHIM:$FAKE/bin:$PATH" FAKE_DIR="$FAKE" FAKE_TOOL_SCRIPT="$TOOL" bash "$DBCTL" -f "$CF" backup --name broken --quiesce 2>&1)"; RC=$?
eq "a failing quiesced backup exits non-zero" "$([[ $RC -ne 0 ]] && echo 1 || echo 0)" 1
eq "the backend is started again even though the backup failed" "$(running)" yes
eq "no half backup is visible" "$(ls "$BK"/broken.* 2>/dev/null | wc -l | tr -d ' ')" 0

echo "== restore: success"
sql "$DB" "INSERT INTO uptime_monitor.entity(name) VALUES ('extra')" >/dev/null
touch "$FAKE/running"
dbctl restore "$BK/quiet.dump" --force -y
eq "restore exits 0" "$RC" 0
eq "data is back to the backup" "$(entities)" 3
eq "backend runs after a good restore" "$(running)" yes
eq "the backend was stopped during the restore" "$(calls | grep -c ' stop app')" 1

echo "== restore: failure BEFORE the swap (exit 1 semantics)"
cp "$BK/quiet.dump" "$BK/corrupt.dump"; cp "$BK/quiet.dump.manifest" "$BK/corrupt.dump.manifest"
printf 'x' >>"$BK/corrupt.dump"
sql "$DB" "INSERT INTO uptime_monitor.entity(name) VALUES ('keepme')" >/dev/null
touch "$FAKE/running"
dbctl restore "$BK/corrupt.dump" --force -y
eq "checksum failure exits 1" "$RC" 1
has "message says the database is unchanged" "$OUT" "target database is unchanged"
eq "backend was restarted" "$(running)" yes
eq "data untouched" "$(entities)" 4

touch "$FAKE/running"
dbctl restore "$BK/quiet.dump" -y
eq "existing schema without --force is refused" "$RC" 1
eq "backend was restarted after the refusal" "$(running)" yes

echo "== restore: failure AFTER the swap (exit 3 semantics)"
cp "$BK/quiet.dump" "$BK/tamper.dump"
sed -e 's/^table.entity=3/table.entity=77/' "$BK/quiet.dump.manifest" >"$BK/tamper.dump.manifest"
touch "$FAKE/running"
dbctl restore "$BK/tamper.dump" --force -y
eq "post-swap failure exits 3" "$RC" 3
has "message says the backend was left stopped" "$OUT" "left STOPPED"
has "message points at the protective copy" "$OUT" "target-before-replace"
eq "the backend is NOT started automatically" "$(running)" no
eq "no 'up' call was made for the backend" "$(calls | grep -c ' up ')" 0

echo "== restore: concurrency"
seed
dbctl backup --name base
touch "$FAKE/running"
mkdir -p "$BK/.dm/locks"
exec 8>"$BK/.dm/locks/db.lock"
flock -x 8
dbctl restore "$BK/base.dump" --force -y
exec 8>&-
eq "restore is refused while another operation holds the lock" "$RC" 1
has "message explains" "$OUT" "in progress"
eq "the backend was never stopped" "$(calls | grep -c ' stop app')" 0
eq "and is still running" "$(running)" yes

echo "== switching the database mode recreates the worker too"
touch "$FAKE/running"
dbctl use container -y
eq "mode switch exits 0" "$RC" 0
eq "the worker is recreated so it follows the new database" "$(calls | grep -c 'up -d --force-recreate dm-worker')" 1
eq "the backend is not started by the switch (init does that)" "$(calls | grep -c 'up -d app')" 0
sed -i 's/^DB_MODE=container/DB_MODE=external/' "$WORK/.env"

echo "== usage"
OUT="$(bash "$DBCTL" 2>&1)"
has "usage mentions --quiesce" "$OUT" "--quiesce"
has "usage mentions --note" "$OUT" "--note"

echo
printf 'passed: %d   failed: %d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]
