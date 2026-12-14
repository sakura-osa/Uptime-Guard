#!/usr/bin/env bash
# Regression tests for backend/tools/db-migrate.sh against a REAL PostgreSQL.
#
#   scripts/tests/db/test_db_migrate.sh
#   make test-db-scripts
#
# Needs: psql, pg_dump, pg_restore, flock on PATH, and a PostgreSQL server whose user may CREATE DATABASE.
# Connection (defaults in brackets):
#   TEST_PG_HOST [127.0.0.1]  TEST_PG_PORT [5432]  TEST_PG_USER [postgres]  TEST_PG_PASS []
# The tests create (and always drop) their own databases; nothing else on the server is touched.
# The script under test is run with `sh` (dash on Debian), like inside the dbtool container.

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL="$HERE/../../../backend/tools/db-migrate.sh"
[[ -f "$TOOL" ]] || { echo "cannot find $TOOL" >&2; exit 2; }

PGH="${TEST_PG_HOST:-127.0.0.1}"
PGP="${TEST_PG_PORT:-5432}"
PGU="${TEST_PG_USER:-postgres}"
PGW="${TEST_PG_PASS:-}"
SRC_DB="dm_t_src_$$"
DST_DB="dm_t_dst_$$"
WORK="$(mktemp -d)"
REAL_PSQL="$(command -v psql)"
REAL_PG_DUMP="$(command -v pg_dump)"
PASS=0
FAIL=0

for t in psql pg_dump pg_restore flock sha256sum; do
    command -v "$t" >/dev/null || { echo "missing required tool: $t" >&2; exit 2; }
done

sql() { # db sql...
    local db="$1"
    shift
    PGPASSWORD="$PGW" "$REAL_PSQL" -X -q -At -h "$PGH" -p "$PGP" -U "$PGU" -d "$db" -v ON_ERROR_STOP=1 -c "$*"
}

cleanup() {
    [[ -n "${BG_PIDS:-}" ]] && kill $BG_PIDS 2>/dev/null
    wait 2>/dev/null
    sql postgres "DROP DATABASE IF EXISTS $SRC_DB WITH (FORCE)" >/dev/null 2>&1
    sql postgres "DROP DATABASE IF EXISTS $DST_DB WITH (FORCE)" >/dev/null 2>&1
    rm -rf "$WORK"
}
trap cleanup EXIT

# ---- helpers -------------------------------------------------------------------------------
new_dir() { mkdir -p "$WORK/$1" && echo "$WORK/$1"; }

# tool <cmd> [VAR=value ...]: run db-migrate.sh with sh; sets OUT (stdout+stderr) and RC
tool() {
    local cmd="$1"
    shift
    OUT="$(env \
        SRC_HOST="$PGH" SRC_PORT="$PGP" SRC_USER="$PGU" SRC_PASS="$PGW" SRC_DB="$SRC_DB" \
        DST_HOST="$PGH" DST_PORT="$PGP" DST_USER="$PGU" DST_PASS="$PGW" DST_DB="$DST_DB" \
        "$@" sh "$TOOL" "$cmd" 2>&1)"
    RC=$?
}

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; [[ -n "${2:-}" ]] && printf '       %s\n' "$2"; }
check() { # description condition-exit-code [detail]
    if [[ "$2" == 0 ]]; then ok "$1"; else bad "$1" "${3:-}"; fi
}
eq() { [[ "$2" == "$3" ]] && ok "$1" || bad "$1" "expected '$3', got '$2'"; }
has() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1" "output lacks '$3'"; }
count_glob() { local n=0 f; for f in "$@"; do [[ -e "$f" ]] && n=$((n + 1)); done; echo "$n"; }
mode_of() { stat -c %a "$1"; }
mkey() { grep -m1 "^$2=" "$1" | cut -d= -f2-; }

reset_db() { # name
    sql postgres "DROP DATABASE IF EXISTS $1 WITH (FORCE)" >/dev/null
    sql postgres "CREATE DATABASE $1" >/dev/null
}

seed_src() {
    reset_db "$SRC_DB"
    PGPASSWORD="$PGW" "$REAL_PSQL" -X -q -h "$PGH" -p "$PGP" -U "$PGU" -d "$SRC_DB" -v ON_ERROR_STOP=1 >/dev/null <<'EOF'
CREATE SCHEMA uptime_monitor;
CREATE TABLE uptime_monitor.alembic_version (version_num varchar(32) PRIMARY KEY);
INSERT INTO uptime_monitor.alembic_version VALUES ('d3f8a1c92e57');
CREATE TABLE uptime_monitor.entity (id serial PRIMARY KEY, name text NOT NULL, note text);
CREATE TABLE uptime_monitor.history (id bigserial PRIMARY KEY,
  entity_id int REFERENCES uptime_monitor.entity(id), status text, at timestamptz DEFAULT now());
INSERT INTO uptime_monitor.entity(name, note) VALUES ('web-1', '主站 ✓'), ('db-1', NULL), ('api-中文', 'unicode 测试');
INSERT INTO uptime_monitor.history(entity_id, status) SELECT (i % 3) + 1, 'UP' FROM generate_series(1, 500) i;
EOF
}

seed_dst_with_marker() {
    reset_db "$DST_DB"
    PGPASSWORD="$PGW" "$REAL_PSQL" -X -q -h "$PGH" -p "$PGP" -U "$PGU" -d "$DST_DB" -v ON_ERROR_STOP=1 >/dev/null <<'EOF'
CREATE SCHEMA uptime_monitor;
CREATE TABLE uptime_monitor.alembic_version (version_num varchar(32) PRIMARY KEY);
INSERT INTO uptime_monitor.alembic_version VALUES ('old');
CREATE TABLE uptime_monitor.marker (v text);
INSERT INTO uptime_monitor.marker VALUES ('target-before');
EOF
}
dst_has_marker() { [[ "$(sql "$DST_DB" "SELECT to_regclass('uptime_monitor.marker') IS NOT NULL")" == t ]]; }
dst_entities() { sql "$DST_DB" "SELECT count(*) FROM uptime_monitor.entity" 2>/dev/null; }

# a dump to restore from (one per test group)
make_backup() { # dir [VAR=value...] -> BK_STEM in $STEM
    local dir="$1"
    shift
    tool dump BACKUP_DIR="$dir" OUT_NAME=base "$@"
    STEM="$dir/base.dump"
}

# ===========================================================================================
echo "db-migrate.sh regression tests (server ${PGH}:${PGP}, sh=$(readlink -f "$(command -v sh)"))"
seed_src
reset_db "$DST_DB"

echo "== dump: atomic publish, permissions, manifest"
D="$(new_dir t_dump)"
tool dump BACKUP_DIR="$D" OUT_NAME=base
eq "dump exits 0" "$RC" 0
check "dump file published" "$([[ -s "$D/base.dump" ]] && echo 0 || echo 1)"
check "manifest published" "$([[ -s "$D/base.dump.manifest" ]] && echo 0 || echo 1)"
eq ".partial holds nothing after success" "$(count_glob "$D"/.partial/*)" 0
eq "dump file mode is owner-only by default" "$(mode_of "$D/base.dump")" 600
eq "manifest mode is owner-only by default" "$(mode_of "$D/base.dump.manifest")" 600
M="$D/base.dump.manifest"
eq "manifest keeps format=1" "$(mkey "$M" format)" 1
eq "manifest schema key" "$(mkey "$M" schema)" uptime_monitor
eq "manifest trigger defaults to cli" "$(mkey "$M" trigger)" cli
eq "manifest size_bytes equals the file size" "$(mkey "$M" size_bytes)" "$(wc -c <"$D/base.dump" | tr -d ' ')"
check "manifest has pg_dump_version" "$([[ -n "$(mkey "$M" pg_dump_version)" ]] && echo 0 || echo 1)"
eq "manifest sha256 matches the dump" "$(mkey "$M" sha256)" "$(sha256sum "$D/base.dump" | cut -d' ' -f1)"

D2="$(new_dir t_umask)"
tool dump BACKUP_DIR="$D2" OUT_NAME=base BACKUP_UMASK=022
eq "BACKUP_UMASK=022 restores the historical mode" "$(mode_of "$D2/base.dump")" 644
tool dump BACKUP_DIR="$D2" OUT_NAME=bad BACKUP_UMASK=9
eq "invalid BACKUP_UMASK is rejected" "$RC" 1

echo "== dump: trigger, note, app hints"
D="$(new_dir t_meta)"
tool dump BACKUP_DIR="$D" OUT_NAME=m BACKUP_TRIGGER=manual APP_VERSION_HINT=1.2.3 APP_COMMIT_HINT=abc1234 \
    BACKUP_NOTE=$'before upgrade\nkey=evil\r\x01end'
M="$D/m.dump.manifest"
eq "trigger is recorded" "$(mkey "$M" trigger)" manual
eq "app_version is recorded" "$(mkey "$M" app_version)" 1.2.3
eq "app_commit is recorded" "$(mkey "$M" app_commit)" abc1234
eq "note is a single sanitised line" "$(grep -c '^note=' "$M")" 1
eq "a newline in the note cannot inject a manifest key" "$(grep -c '^key=evil' "$M")" 0
has "note text survives (control characters removed)" "$(mkey "$M" note)" "before upgrade"
tool dump BACKUP_DIR="$D" OUT_NAME=x
eq "no hints -> no app_version line" "$(grep -c '^app_version=' "$D/x.dump.manifest")" 0

echo "== dump: never overwrite, validate the name"
D="$(new_dir t_name)"
tool dump BACKUP_DIR="$D" OUT_NAME=keep
H1="$(sha256sum "$D/keep.dump" | cut -d' ' -f1)"
sql "$SRC_DB" "INSERT INTO uptime_monitor.entity(name) VALUES ('changed')" >/dev/null
tool dump BACKUP_DIR="$D" OUT_NAME=keep
eq "second dump with the same name is refused" "$RC" 1
has "refusal says why" "$OUT" "refusing to overwrite"
eq "the existing backup is untouched" "$(sha256sum "$D/keep.dump" | cut -d' ' -f1)" "$H1"
sql "$SRC_DB" "DELETE FROM uptime_monitor.entity WHERE name='changed'" >/dev/null
for bad_name in '../evil' '.hidden' 'a b' 'x/y'; do
    tool dump BACKUP_DIR="$D" OUT_NAME="$bad_name"
    eq "OUT_NAME '$bad_name' is rejected" "$RC" 1
done
eq "no stray files from rejected names" "$(count_glob "$D"/*.dump)" 1

echo "== dump: a failing pg_dump leaves nothing that looks like a backup"
D="$(new_dir t_fail)"
SHIM="$(new_dir shim_dump)"
cat >"$SHIM/pg_dump" <<'EOF'
#!/bin/sh
# simulate a crash in the middle of writing the archive
out=""; prev=""
for a in "$@"; do [ "$prev" = "-f" ] && out="$a"; prev="$a"; done
printf 'PGDMP-partial' > "$out"
exit 1
EOF
chmod +x "$SHIM/pg_dump"
tool dump BACKUP_DIR="$D" OUT_NAME=crash PATH="$SHIM:$PATH"
check "failed dump exits non-zero" "$([[ $RC -ne 0 ]] && echo 0 || echo 1)"
eq "no .dump is visible" "$(count_glob "$D"/*.dump)" 0
eq "no .manifest is visible" "$(count_glob "$D"/*.manifest)" 0
eq ".partial is cleaned up" "$(count_glob "$D"/.partial/*)" 0

echo "== restore: happy path, legacy manifests, quiesced round trip"
B="$(new_dir t_bk)"
make_backup "$B"
reset_db "$DST_DB"
tool restore BACKUP_DIR="$B" RESTORE_FILE="$STEM"
eq "restore into an empty database exits 0" "$RC" 0
eq "restored data is complete" "$(dst_entities)" 3
eq "no restore script is left behind" "$(count_glob "$B"/.restore-*.sql)" 0

LEG="$(new_dir t_legacy)"
cp "$B/base.dump" "$LEG/old.dump"
grep -vE '^(schema|size_bytes|pg_dump_version|trigger|app_version|app_commit|note)=' "$B/base.dump.manifest" >"$LEG/old.dump.manifest"
reset_db "$DST_DB"
tool restore BACKUP_DIR="$LEG" RESTORE_FILE="$LEG/old.dump"
eq "a manifest without the new keys (pre-v1.2 backup) still restores" "$RC" 0

Q="$(new_dir t_quiesced)"
tool dump BACKUP_DIR="$Q" OUT_NAME=q QUIESCED=1
eq "quiesced manifest records row counts" "$(mkey "$Q/q.dump.manifest" table.entity)" 3
reset_db "$DST_DB"
tool restore BACKUP_DIR="$Q" RESTORE_FILE="$Q/q.dump"
eq "quiesced backup restores and verifies row counts" "$RC" 0
has "verification mentions row counts" "$OUT" "verified"

echo "== restore: a newer pg_restore client than the target server"
# Client 17+ renders `SET transaction_timeout`, which a server before 17 rejects. Simulate it with a wrapper that
# appends the line to the real pg_restore's script (only matters when the target server is older than 17).
NEWC="$WORK/newclient"; mkdir -p "$NEWC"
REAL_PGR="$(command -v pg_restore)"
printf '#!/bin/sh\n"%s" "$@" || exit $?\ncase " $* " in *" -f - "*) echo "SET transaction_timeout = 0;";; esac\n' "$REAL_PGR" >"$NEWC/pg_restore"
chmod +x "$NEWC/pg_restore"
reset_db "$DST_DB"
NC="$(new_dir newclient-backup)"
make_backup "$NC"
NCSTEM="$STEM"
tool restore BACKUP_DIR="$NC" RESTORE_FILE="$NCSTEM" PATH="$NEWC:$PATH"
eq "restore works when the client renders SET transaction_timeout and the server is older" "$RC" 0
eq "the data arrived" "$(dst_entities)" 3

echo "== restore: exit codes (1 = target untouched, 3 = target replaced)"
seed_dst_with_marker
tool restore BACKUP_DIR="$B" RESTORE_FILE="$STEM"
eq "existing schema without FORCE is refused with 1" "$RC" 1
check "refusal left the target alone" "$(dst_has_marker && echo 0 || echo 1)"

CORRUPT="$(new_dir t_corrupt)"
cp "$B/base.dump" "$CORRUPT/c.dump"; cp "$B/base.dump.manifest" "$CORRUPT/c.dump.manifest"
printf 'x' >>"$CORRUPT/c.dump"
tool restore BACKUP_DIR="$CORRUPT" RESTORE_FILE="$CORRUPT/c.dump" FORCE=1
eq "checksum mismatch exits 1" "$RC" 1
check "checksum failure left the target alone" "$(dst_has_marker && echo 0 || echo 1)"

TAMPER="$(new_dir t_tamper)"
cp "$B/base.dump" "$TAMPER/t.dump"
sed -e 's/^quiesced=0/quiesced=1/' -e 's/^table.entity=-/table.entity=99/' "$B/base.dump.manifest" >"$TAMPER/t.dump.manifest"
seed_dst_with_marker
tool restore BACKUP_DIR="$TAMPER" RESTORE_FILE="$TAMPER/t.dump" FORCE=1
eq "verification failure AFTER the swap exits 3" "$RC" 3
has "message says the target was replaced" "$OUT" "AFTER the target was replaced"
check "the target really was replaced" "$(dst_has_marker && echo 1 || echo 0)"
eq "a protective copy of the previous schema was written first" "$(count_glob "$TAMPER"/*-target-before-replace.dump)" 1
SAFE="$(ls "$TAMPER"/*-target-before-replace.dump)"
eq "protective copy is marked pre-restore" "$(mkey "$SAFE.manifest" trigger)" pre-restore
eq "protective copy is quiesced" "$(mkey "$SAFE.manifest" quiesced)" 1

echo "== restore: an archive from a newer pg_dump says so"
NEWER="$(new_dir t_newer)"
make_backup "$NEWER"
# bytes 6-8 of a custom-format archive are its format version (major, minor, revision): claim 1.99
python3 - "$NEWER/base.dump" <<'PYEOF'
import sys
p = sys.argv[1]
b = bytearray(open(p, "rb").read())
assert b[:5] == b"PGDMP"
b[5], b[6], b[7] = 1, 99, 0
open(p, "wb").write(bytes(b))
PYEOF
tool restore BACKUP_DIR="$NEWER" RESTORE_FILE="$NEWER/base.dump" FORCE=1
eq "an archive this pg_restore cannot read exits 1" "$RC" 1
has "the real pg_restore error is shown" "$OUT" "unsupported version"
has "the cause is explained" "$OUT" "written by pg_dump"

echo "== restore: unreadable archive is refused before anything happens"
JUNK="$(new_dir t_junk)"
printf 'not a dump' >"$JUNK/j.dump"
seed_dst_with_marker
tool restore BACKUP_DIR="$JUNK" RESTORE_FILE="$JUNK/j.dump" FORCE=1
eq "junk file exits 1" "$RC" 1
check "junk file left the target alone" "$(dst_has_marker && echo 0 || echo 1)"

echo "== restore: killed run leaves no plaintext SQL; stale files are swept"
K="$(new_dir t_kill)"
cp "$B/base.dump" "$K/k.dump"; cp "$B/base.dump.manifest" "$K/k.dump.manifest"
SHIM2="$(new_dir shim_psql)"
cat >"$SHIM2/psql" <<EOF
#!/bin/sh
# slow down only the restore step so the test can interrupt it
case "\$*" in *.restore-*) sleep 3 ;; esac
exec "$REAL_PSQL" "\$@"
EOF
chmod +x "$SHIM2/psql"
seed_dst_with_marker
(
    env SRC_HOST="$PGH" SRC_PORT="$PGP" SRC_USER="$PGU" SRC_PASS="$PGW" SRC_DB="$SRC_DB" \
        DST_HOST="$PGH" DST_PORT="$PGP" DST_USER="$PGU" DST_PASS="$PGW" DST_DB="$DST_DB" \
        BACKUP_DIR="$K" RESTORE_FILE="$K/k.dump" FORCE=1 PATH="$SHIM2:$PATH" sh "$TOOL" restore >/dev/null 2>&1
    echo $? >"$K/rc"
) &
RPID=$!
for _ in $(seq 1 50); do ls "$K"/.restore-*.sql >/dev/null 2>&1 && break; sleep 0.1; done
SEEN="$(count_glob "$K"/.restore-*.sql)"
eq "the rendered restore script exists while running" "$SEEN" 1
eq "the rendered restore script is owner-only" "$(mode_of "$(ls "$K"/.restore-*.sql)")" 600
pkill -TERM -f "db-migrate.sh restore" 2>/dev/null
wait "$RPID" 2>/dev/null
eq "TERM leaves no .restore-*.sql behind" "$(count_glob "$K"/.restore-*.sql)" 0

S="$(new_dir t_sweep)"
mkdir -p "$S/.partial"
printf 'stale' >"$S/.restore-99999.sql"
printf 'old' >"$S/.partial/old.dump"; touch -d '2 days ago' "$S/.partial/old.dump"
printf 'fresh' >"$S/.partial/fresh.dump"
reset_db "$DST_DB"
cp "$B/base.dump" "$S/s.dump"; cp "$B/base.dump.manifest" "$S/s.dump.manifest"
tool restore BACKUP_DIR="$S" RESTORE_FILE="$S/s.dump"
eq "restore sweeps a stale .restore-*.sql" "$(count_glob "$S"/.restore-99999.sql)" 0
eq "restore sweeps day-old .partial files" "$(count_glob "$S"/.partial/old.dump)" 0
eq "a recent .partial file (maybe a running dump) is kept" "$(count_glob "$S"/.partial/fresh.dump)" 1

echo "== locking: one destructive operation at a time"
L="$(new_dir t_lock)"
mkdir -p "$L/.dm/locks"
cp "$B/base.dump" "$L/l.dump"; cp "$B/base.dump.manifest" "$L/l.dump.manifest"
# The test shell itself holds the lock through fd 8 (a killed `flock ... sleep` would leave the sleeper holding it).
exec 8>"$L/.dm/locks/db.lock"
flock -x 8
seed_dst_with_marker
tool restore BACKUP_DIR="$L" RESTORE_FILE="$L/l.dump" FORCE=1
eq "restore while another operation runs is refused" "$RC" 1
has "refusal names the lock" "$OUT" "in progress"
check "refused restore left the target alone" "$(dst_has_marker && echo 0 || echo 1)"
tool dump BACKUP_DIR="$L" OUT_NAME=blocked
eq "dump is blocked while a destructive operation runs" "$RC" 1
tool lockcheck BACKUP_DIR="$L"
eq "lockcheck reports busy" "$RC" 1
exec 8>&-
tool lockcheck BACKUP_DIR="$L"
eq "lockcheck passes when free" "$RC" 0
exec 8>"$L/.dm/locks/db.lock"
flock -s 8
tool dump BACKUP_DIR="$L" OUT_NAME=parallel
eq "dumps may run side by side (shared lock)" "$RC" 0
tool restore BACKUP_DIR="$L" RESTORE_FILE="$L/l.dump" FORCE=1
eq "restore is refused while a dump holds the shared lock" "$RC" 1
exec 8>&-

echo "== restore: RESTORE_LOCK_TIMEOUT rolls back instead of queueing"
T="$(new_dir t_timeout)"
cp "$B/base.dump" "$T/o.dump"; cp "$B/base.dump.manifest" "$T/o.dump.manifest"
seed_dst_with_marker
PGPASSWORD="$PGW" "$REAL_PSQL" -X -q -h "$PGH" -p "$PGP" -U "$PGU" -d "$DST_DB" \
    -c "BEGIN; LOCK TABLE uptime_monitor.marker IN ACCESS SHARE MODE; SELECT pg_sleep(8);" >/dev/null 2>&1 &
BG_PIDS="$!"
sleep 1
START=$SECONDS
tool restore BACKUP_DIR="$T" RESTORE_FILE="$T/o.dump" FORCE=1 RESTORE_LOCK_TIMEOUT=1
ELAPSED=$((SECONDS - START))
eq "lock timeout fails with 1 (nothing was changed)" "$RC" 1
check "it gave up quickly instead of waiting for the blocker" "$([[ $ELAPSED -lt 6 ]] && echo 0 || echo 1)" "took ${ELAPSED}s"
check "target intact after the timeout" "$(dst_has_marker && echo 0 || echo 1)"
tool restore BACKUP_DIR="$T" RESTORE_FILE="$T/o.dump" FORCE=1 RESTORE_LOCK_TIMEOUT=abc
eq "non-numeric RESTORE_LOCK_TIMEOUT is rejected" "$RC" 1
kill $BG_PIDS 2>/dev/null; wait 2>/dev/null; BG_PIDS=""

echo "== copy: verification failure after the swap is also exit 3 territory"
C="$(new_dir t_copy)"
reset_db "$DST_DB"
tool copy BACKUP_DIR="$C"
eq "copy of a healthy source exits 0" "$RC" 0
eq "copy's migration dump is marked migrate" "$(mkey "$(ls "$C"/*-"$SRC_DB".dump.manifest)" trigger)" migrate

echo "== pg_cron jobs are re-created as the restoring role, never as the role that made the backup"
# The function is taken from the tool itself (a real pg_cron server is not available everywhere).
eval "$(sed -n '/^cron_sql_for_target()/,/^}/p' "$TOOL")"
CRON_OLD="$WORK/old.cron.sql"
CRON_NEW="$WORK/new.cron.sql"
cat >"$CRON_OLD" <<'EOF'
SELECT cron.schedule_in_database('nightly', '0 3 * * *', 'SELECT ''x'', 1', :'target_db', 'old_owner', 't');
SELECT cron.alter_job(cron.schedule('* * * * *', 'SELECT 2'), database => :'target_db', username => 'old_owner', active => 'f');
EOF
cat >"$CRON_NEW" <<'EOF'
SELECT cron.schedule_in_database('nightly', '0 3 * * *', 'SELECT ''x'', 1', :'target_db', :'target_user', 't');
SELECT cron.alter_job(cron.schedule('* * * * *', 'SELECT 2'), database => :'target_db', username => :'target_user', active => 'f');
EOF
CRON_OUT="$(cron_sql_for_target "$CRON_OLD")"
check "a sidecar from an older version loses the source role" "$([[ "$CRON_OUT" != *old_owner* ]] && echo 0 || echo 1)"
has "named job takes the restoring role" "$CRON_OUT" ":'target_db', :'target_user', 't');"
has "unnamed job takes the restoring role" "$CRON_OUT" "username => :'target_user', active => 'f');"
has "the job command is left alone" "$CRON_OUT" "'SELECT ''x'', 1'"
eq "a current sidecar passes through unchanged" "$(cron_sql_for_target "$CRON_NEW")" "$(cat "$CRON_NEW")"

echo
printf 'passed: %d   failed: %d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]
