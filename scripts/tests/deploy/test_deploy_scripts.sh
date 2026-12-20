#!/usr/bin/env bash
# Tests for the build/release plumbing: deploy/compile_backend.sh, scripts/release-images.sh,
# scripts/render-bundle-env.sh and scripts/sync-config-examples.sh.
#
#   scripts/tests/deploy/test_deploy_scripts.sh      (or: make test-deploy-scripts)
#
# No Docker needed: a fake `docker` records its calls (and can be told to fail), and the scripts are exercised
# against the REAL compose files and templates of this repository (or throw-away copies of them).

set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAKE="$WORK/fake"
mkdir -p "$FAKE/bin"
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; [[ -n "${2:-}" ]] && printf '       %s\n' "$2"; }
eq() { [[ "$2" == "$3" ]] && ok "$1" || bad "$1" "expected '$3', got '$2'"; }
has() { [[ "$2" == *"$3"* ]] && ok "$1" || bad "$1" "lacks '$3'"; }
lacks() { [[ "$2" != *"$3"* ]] && ok "$1" || bad "$1" "unexpectedly contains '$3'"; }

# ---- fake docker -------------------------------------------------------------------------------------------
cat >"$FAKE/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
if [[ -n "${FAKE_FAIL_MATCH:-}" && "$*" == *"$FAKE_FAIL_MATCH"* ]]; then exit 1; fi
if [[ "${1:-}" == compose ]]; then
    file=""
    for ((i = 1; i <= $#; i++)); do [[ "${!i}" == -f ]] && { j=$((i + 1)); file="${!j}"; }; done
    if [[ "$*" == *"config --services"* ]]; then
        if [[ -n "${FAKE_SERVICES:-}" ]]; then printf '%s\n' $FAKE_SERVICES
        else awk '/^services:/ {s=1; next} s && /^  [A-Za-z0-9_-]+:/ {gsub(/[: ]/, ""); print; next} /^[a-z]/ && !/^services:/ {s=0}' "$file"; fi
    fi
fi
exit 0
DOCKER
chmod +x "$FAKE/bin/docker"
export FAKE_LOG="$FAKE/calls"
fake() { : >"$FAKE_LOG"; PATH="$FAKE/bin:$PATH" "$@"; }
calls() { cat "$FAKE_LOG"; }

# =============================================================================================================
echo "deploy scripts tests"

echo "== compile_backend.sh builds and starts the worker too"
for mode in dev release; do
    f=compose.yml
    OUT="$(ROOT_DIR="$ROOT" fake bash "$ROOT/deploy/compile_backend.sh" "$mode" 2>&1)"; RC=$?
    eq "$mode: exits 0" "$RC" 0
    has "$mode: builds app AND dm-worker (each has its own image tag)" "$(calls)" "-f $ROOT/$f build app dm-worker"
    has "$mode: starts app AND dm-worker" "$(calls)" "up -d --remove-orphans app dm-worker"
    has "$mode: stops both first" "$(calls)" "stop app dm-worker"
    has "$mode: removes both old containers" "$(calls)" "rm -f app dm-worker"
done
OUT="$(ROOT_DIR="$ROOT" FAKE_SERVICES="app web db" fake bash "$ROOT/deploy/compile_backend.sh" release 2>&1)"; RC=$?
eq "a compose file without a worker still works" "$RC" 0
has "  ... and builds only app" "$(calls)" " build app"
lacks "  ... without naming dm-worker" "$(calls)" "dm-worker"
ROOT_DIR="$ROOT" fake bash "$ROOT/deploy/compile_backend.sh" nonsense >/dev/null 2>&1
eq "an unknown mode is rejected" "$?" 1
ROOT_DIR="$ROOT" fake bash "$ROOT/deploy/compile_backend.sh" prod >/dev/null 2>&1
eq "the removed prod mode is rejected" "$?" 1

echo "== release-images.sh"
REL() { REGISTRY_NAMESPACE=acme IMAGE_TAG=1.2.3 APP_VERSION=1.2.3 bash "$ROOT/scripts/release-images.sh" "$@" 2>&1; }
OUT="$(REL --dry-run all)"
has "backend image is verified before it is pushed" "$OUT" "docker run --rm --entrypoint python ghcr.io/acme/uptime-guard-app:1.2.3 -c import"
has "the PostgreSQL tools are verified too" "$OUT" "pg_dump"
verify_line=$(grep -n "entrypoint python" <<<"$OUT" | head -1 | cut -d: -f1)
push_line=$(grep -n "docker push" <<<"$OUT" | head -1 | cut -d: -f1)
eq "verification comes before the first push" "$([[ $verify_line -lt $push_line ]] && echo yes || echo no)" yes
has "the bundle env is refreshed with the images built here" "$OUT" "BUNDLE_APP_IMAGE=ghcr.io/acme/uptime-guard-app:1.2.3 BUNDLE_WEB_IMAGE=ghcr.io/acme/uptime-guard-web:1.2.3"
has "the summary says the backend image also runs dm-worker" "$OUT" "also runs the dm-worker service"
lacks "no PG_CLIENT_MAJOR unless asked for (the Dockerfile default applies)" "$OUT" "PG_CLIENT_MAJOR"
OUT="$(PG_CLIENT_MAJOR=17 REL --dry-run all)"
eq "PG_CLIENT_MAJOR goes to the backend build only" "$(grep -c 'PG_CLIENT_MAJOR=17' <<<"$OUT")" 1
has "  (the backend one)" "$(grep 'PG_CLIENT_MAJOR=17' <<<"$OUT")" "uptime-guard-app:1.2.3"
OUT="$(REFRESH_BUNDLE_ENV=0 REL --dry-run all)"
lacks "REFRESH_BUNDLE_ENV=0 skips the refresh" "$OUT" "render-bundle-env"
OUT="$(REL --dry-run backend)"
lacks "a backend-only release does not touch the bundle env (it needs both images)" "$OUT" "render-bundle-env"
has "a backend-only release still verifies the image" "$OUT" "entrypoint python"
OUT="$(REL --dry-run web)"
lacks "a web-only release has no worker check" "$OUT" "entrypoint python"

echo "== release-images.sh really stops when the image cannot run the worker"
COPY="$WORK/repo"
mkdir -p "$COPY/backend" "$COPY/web" "$COPY/bundle"
cp -r "$ROOT/scripts" "$ROOT/deploy" "$COPY/"
cp "$ROOT/VERSION" "$COPY/"
cp "$ROOT/bundle/.env.template" "$COPY/bundle/"
echo "UPTIME_GUARD_IMAGE=stale" >"$COPY/bundle/.env.example"
FAKE_FAIL_MATCH="import app.data_mgmt.worker" REGISTRY_NAMESPACE=acme IMAGE_TAG=1.2.3 APP_VERSION=1.2.3 \
    fake bash "$COPY/scripts/release-images.sh" all >"$WORK/out" 2>&1
eq "an image without the worker module fails the release" "$?" 1
lacks "nothing was pushed" "$(calls)" "push"
eq "the bundle env was not touched" "$(cat "$COPY/bundle/.env.example")" "UPTIME_GUARD_IMAGE=stale"

echo "== a good release rewrites bundle/.env.example with the images it built"
REGISTRY_NAMESPACE=Acme IMAGE_TAG=1.2.3 APP_VERSION=1.2.3 \
    fake bash "$COPY/scripts/release-images.sh" --no-push all >"$WORK/out" 2>&1
eq "release exits 0" "$?" 0
EX="$(cat "$COPY/bundle/.env.example")"
has "app image reference is the one built (namespace lower-cased)" "$EX" "UPTIME_GUARD_IMAGE=ghcr.io/acme/uptime-guard-app:1.2.3"
has "web image reference is the one built" "$EX" "UPTIME_GUARD_WEB_IMAGE=ghcr.io/acme/uptime-guard-web:1.2.3"
has "the rest of the template is rendered too" "$EX" "DATA_MGMT_ADMIN_TOKEN"
lacks "no unresolved placeholder is left" "$EX" "{{"
EXPECTED_APP="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["UPTIME_GUARD_IMAGE"])' "$COPY/deploy/build-vars.json")"
BUNDLE_OUT="$(cd "$COPY" && bash scripts/render-bundle-env.sh 2>&1; grep '^UPTIME_GUARD_IMAGE=' bundle/.env.example)"
has "without overrides, build-vars decide (the normal 'make bundle-env')" "$BUNDLE_OUT" "UPTIME_GUARD_IMAGE=${EXPECTED_APP}"

echo "== bundle env: public inputs only, stale detection"
BR() { (cd "$COPY" && "$@"); }
cp -r "$ROOT/bundle" "$COPY/" 2>/dev/null; cp "$ROOT/.env.template" "$COPY/" 2>/dev/null
cat >"$COPY/deploy/build-vars.local.json" <<'JSON'
{"db_host": "192.168.79.17", "alert_state_dir": "/srv/dev/state", "no_proxy": "10.0.0.1", "UPTIME_GUARD_IMAGE": "ghcr.io/private/app:9"}
JSON
BR bash scripts/render-bundle-env.sh >/dev/null 2>&1; eq "bundle render succeeds" "$?" 0
EX="$(cat "$COPY/bundle/.env.example")"
lacks "local build-vars cannot reach the bundle (host)" "$EX" "192.168.79.17"
lacks "local build-vars cannot reach the bundle (state dir)" "$EX" "/srv/dev"
lacks "local build-vars cannot reach the bundle (image)" "$EX" "ghcr.io/private"
has "the bundle keeps its literal defaults" "$EX" "PG_HOST=localhost"
rm -f "$COPY/deploy/build-vars.local.json"
BR bash scripts/render-bundle-env.sh --check >/dev/null 2>&1; eq "a fresh bundle example passes --check" "$?" 0
sed -i 's/^DB_ENGINE_POOL_SIZE=15$/DB_ENGINE_POOL_SIZE=10/' "$COPY/bundle/.env.example"
OUT="$(BR bash scripts/render-bundle-env.sh --check 2>&1)"; RC=$?
eq "a stale bundle example fails --check" "$RC" 1; has "  says what to run" "$OUT" "make bundle-env"
BR bash scripts/render-bundle-env.sh >/dev/null 2>&1
sed -i 's#^UPTIME_GUARD_IMAGE=.*:#UPTIME_GUARD_IMAGE=ghcr.io/someone-else/uptime-guard-app:#' "$COPY/bundle/.env.example"
BR bash scripts/render-bundle-env.sh --check >/dev/null 2>&1; eq "another registry/namespace in the example is not stale" "$?" 0
# Tag must differ from the version in build-vars (VERSION is currently 0.0.1, so
# rewriting to :0.0.1 would not look stale under --check's tag-only comparison).
sed -i 's#^UPTIME_GUARD_IMAGE=\(.*\):.*#UPTIME_GUARD_IMAGE=\1:9.9.9-stale#' "$COPY/bundle/.env.example"
BR bash scripts/render-bundle-env.sh --check >/dev/null 2>&1; eq "an old image tag in the example is stale" "$?" 1
BR bash scripts/render-bundle-env.sh >/dev/null 2>&1
sed -i 's/^PG_HOST=localhost$/PG_HOST={{db_host}}/' "$COPY/bundle/.env.template"
OUT="$(BR bash scripts/render-bundle-env.sh 2>&1)"; RC=$?
eq "an unresolved placeholder fails the render" "$RC" 1; has "  names it" "$OUT" "{{db_host}}"
cp "$ROOT/bundle/.env.template" "$COPY/bundle/.env.template"

echo "== release-images.sh reads the registry settings from the build vars (no .release.env)"
cat >"$COPY/deploy/build-vars.local.json" <<'JSON'
{"REGISTRY_NAMESPACE": "FromVars", "REGISTRY_USERNAME": "robot", "REGISTRY_TOKEN": "tok"}
JSON
OUT="$(IMAGE_TAG=1.2.3 APP_VERSION=1.2.3 fake bash "$COPY/scripts/release-images.sh" --dry-run backend 2>&1)"
has "REGISTRY_NAMESPACE comes from deploy/build-vars.local.json (lower-cased)" "$OUT" "ghcr.io/fromvars/uptime-guard-app:1.2.3"
OUT="$(REGISTRY_NAMESPACE=envwins IMAGE_TAG=1.2.3 APP_VERSION=1.2.3 fake bash "$COPY/scripts/release-images.sh" --dry-run backend 2>&1)"
has "the environment wins over the build vars" "$OUT" "ghcr.io/envwins/uptime-guard-app:1.2.3"
OUT="$(REGISTRY_PROVIDER=dockerhub IMAGE_TAG=1.2.3 APP_VERSION=1.2.3 fake bash "$COPY/scripts/release-images.sh" --dry-run backend 2>&1)"
has "dockerhub in the environment does not inherit the ghcr.io host of the build vars" "$OUT" "docker.io/fromvars/uptime-guard-app:1.2.3"
OUT="$(APP_VERSION= fake bash "$COPY/scripts/release-images.sh" --dry-run backend 2>&1)"
has "IMAGE_TAG falls back to the build var version" "$OUT" "uptime-guard-app:$(jq -r .version "$COPY/deploy/build-vars.json")"
rm -f "$COPY/deploy/build-vars.local.json"

echo "== production_mode follows the build mode; START defaults"
cp "$ROOT/.env.template" "$COPY/"
RENDER() { (cd "$COPY" && ROOT_DIR="$COPY" DEPLOY_DIR="$COPY/deploy" BUILD_MODE="$1" bash -c 'source deploy/utils.sh; render_env_file' >/dev/null 2>&1; grep -E '^PRODUCTION_MODE=' "$COPY/.env"); }
eq "build-dev renders PRODUCTION_MODE=Development" "$(RENDER dev)" "PRODUCTION_MODE=Development"
eq "build-release renders PRODUCTION_MODE=Production" "$(RENDER release)" "PRODUCTION_MODE=Production"
eq "build-vars production_mode cannot override the build mode" "$(echo '{"production_mode":"Development"}' >"$COPY/deploy/build-vars.local.json"; RENDER release)" "PRODUCTION_MODE=Production"
rm -f "$COPY/deploy/build-vars.local.json"
eq "db_ctl style render (no build mode) keeps the .env value" "$(RENDER "")" "PRODUCTION_MODE=Production"

echo "== FRAME_ANCESTORS renders from local build-vars, including the empty default"
sed -i.bak -E 's/^FRAME_ANCESTORS=.*/FRAME_ANCESTORS={{frame_ancestors}}/' "$COPY/.env.template"
rm -f "$COPY/.env.template.bak"
FRAME_RENDER() { (cd "$COPY" && ROOT_DIR="$COPY" DEPLOY_DIR="$COPY/deploy" bash -c 'source deploy/utils.sh; render_env_file' >/dev/null 2>&1; grep -E '^FRAME_ANCESTORS=' "$COPY/.env"); }
echo '{"frame_ancestors": ""}' >"$COPY/deploy/build-vars.local.json"
eq "empty frame_ancestors renders as an empty setting" "$(FRAME_RENDER)" "FRAME_ANCESTORS="
echo '{"frame_ancestors": "http://192.168.79.10:3000"}' >"$COPY/deploy/build-vars.local.json"
eq "a local parent origin renders into FRAME_ANCESTORS" "$(FRAME_RENDER)" "FRAME_ANCESTORS=http://192.168.79.10:3000"
rm -f "$COPY/deploy/build-vars.local.json"

(cd "$COPY" && ROOT_DIR="$COPY" DEPLOY_DIR="$COPY/deploy" BUILD_MODE=nonsense bash -c 'source deploy/utils.sh; db_build_mode_layer' >/dev/null 2>&1)
eq "an unknown build mode is rejected" "$?" 1
has "make build-dev starts containers by default" "$(make -s -n -C "$ROOT" build-dev)" "START=1 UP=1"
has "make build-release does not start containers by default" "$(make -s -n -C "$ROOT" build-release)" "START=0 UP=0"
has "make build-release START=1 still starts" "$(make -s -n -C "$ROOT" build-release START=1)" "START=1 UP=1"

echo "== the deprecated prod / dev-compose pipeline is gone"
for f in compose.dev.yml backend/Dockerfile.dev web/Dockerfile.dev .release.env.template .release.env.example deploy/dev deploy/prod; do
    eq "$f is removed" "$([[ -e "$ROOT/$f" ]] && echo yes || echo no)" no
done
for t in build-prod release-local-prod; do
    lacks "make has no $t target" "$(make -s -n -C "$ROOT" "$t" 2>&1)" "release.sh"
done
for d in "$ROOT" "$ROOT/bundle"; do
    eq "$d: .env.example and .env.template exist" "$([[ -f "$d/.env.example" && -f "$d/.env.template" ]] && echo yes || echo no)" yes
done
eq "no .release.env* file is left" "$(cd "$ROOT" && ls -A | grep -c '^\.release\.env' || true)" 0

echo "== sync-config-examples.sh on the real repository"
OUT="$(bash "$ROOT/scripts/sync-config-examples.sh" --check 2>&1)"; RC=$?
eq "the repository is consistent" "$RC" 0
has "  and says so" "$OUT" "OK"

echo "== ... and it catches drift (on a throw-away copy)"
CHK="$WORK/chk"
fresh() {
    rm -rf "$CHK"; mkdir -p "$CHK/bundle" "$CHK/backend" "$CHK/deploy" "$CHK/scripts"
    cp "$ROOT"/compose.yml "$ROOT"/.env.template "$ROOT"/.env.example "$CHK/"
    cp "$ROOT"/bundle/compose.yml "$ROOT"/bundle/.env.template "$ROOT"/bundle/.env.example "$CHK/bundle/"
    cp "$ROOT"/deploy/build-vars.json "$ROOT"/deploy/compose-sync.json "$CHK/deploy/"
    cp -r "$ROOT/backend/app" "$CHK/backend/app"
    cp "$ROOT/scripts/sync-config-examples.sh" "$CHK/scripts/"
}
check() { OUT="$(bash "$CHK/scripts/sync-config-examples.sh" --check 2>&1)"; RC=$?; }
fresh; check; eq "a pristine copy passes" "$RC" 0

fresh; python3 - "$CHK/bundle/compose.yml" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
open(p, "w").write(re.sub(r"\n  # Data management worker.*?(?=\n  web:)", "", s, flags=re.S))
PY
check; eq "bundle compose without dm-worker fails" "$RC" 1; has "  naming the file and the service" "$OUT" "bundle/compose.yml: no dm-worker service"

fresh; sed -i 's#entrypoint: \["python", "-m", "app.data_mgmt.worker"\]#entrypoint: ["python", "-m", "app.main"]#' "$CHK/compose.yml"
check; eq "a wrong worker entrypoint fails" "$RC" 1; has "  says which" "$OUT" "compose.yml: dm-worker entrypoint"

fresh; sed -i 's#^      - \${DB_BACKUP_DIR:-./backups}:/backups\(.*\)$#&\n      - ./tools/db-migrate.sh:/opt/tools/db-migrate.sh:ro#' "$CHK/bundle/compose.yml"
check; eq "a release worker that bind-mounts db-migrate.sh fails" "$RC" 1; has "  says which" "$OUT" "bundle/compose.yml: dm-worker must use the db-migrate.sh baked into the image"

fresh; sed -i 's#entrypoint: \["sh", "/opt/tools/db-migrate.sh"\]#entrypoint: ["sh", "/dbtool/db-migrate.sh"]#' "$CHK/compose.yml"
check; eq "a dbtool that does not run the image's script fails" "$RC" 1; has "  says which" "$OUT" "compose.yml: dbtool entrypoint"

fresh; sed -i 's#/backups:ro#/backups#' "$CHK/bundle/compose.yml"
check; eq "an app that may write to /backups fails" "$RC" 1

fresh; sed -i '/^# DATA_MGMT_STALE_DAYS=/d' "$CHK/.env.example"
check; eq "an undocumented data-management variable fails" "$RC" 1; has "  names it" "$OUT" "DATA_MGMT_STALE_DAYS"

fresh; sed -i '/^# DM_TASK_RETENTION=/d' "$CHK/bundle/.env.template"
check; eq "bundle template and example drifting apart fails" "$RC" 1; has "  says what to run" "$OUT" "make bundle-env"

eq "compose.yml.example is gone" "$([[ -e "$ROOT/compose.yml.example" ]] && echo yes || echo no)" no

echo "== compose parity and env key rules"
HAVE_YAML=0; python3 -c "import yaml" >/dev/null 2>&1 && HAVE_YAML=1
if [[ "$HAVE_YAML" == 0 && "${REQUIRE_PYYAML:-0}" == 1 ]]; then
    eq "PyYAML is installed (REQUIRE_PYYAML=1)" "$HAVE_YAML" 1
fi
if [[ "$HAVE_YAML" == 0 ]]; then echo "  SKIP compose parity tests: PyYAML not installed (pip install pyyaml)"; fi
if [[ "$HAVE_YAML" == 1 ]]; then
fresh; sed -i '/ALERT_STATE_ROOT: /d' "$CHK/bundle/compose.yml"
check; eq "a service environment key missing in the bundle fails" "$RC" 1; has "  names service and key" "$OUT" "app.environment.ALERT_STATE_ROOT exists only in compose.yml"
fresh; sed -i '/ALERT_STATE_DIR:-/d' "$CHK/compose.yml"
check; eq "a volume only in the bundle fails" "$RC" 1; has "  names the volume" "$OUT" "app.volumes"
fresh; python3 - "$CHK/compose.yml" <<'PY'
import re, sys
p = sys.argv[1]; s = open(p).read()
open(p, "w").write(re.sub(r"  # Fix host-mounted DB dirs.*?(?=  # Bundled PostgreSQL)", "", s, flags=re.S).replace("    depends_on:\n      db-init:\n        condition: service_completed_successfully\n", ""))
PY
check; eq "a service only in the bundle (db-init) fails" "$RC" 1; has "  names the service" "$OUT" "service \`db-init\` exists only in bundle/compose.yml"
fresh; sed -i 's/^    stop_grace_period: 60s$/    stop_grace_period: 5s/' "$CHK/bundle/compose.yml"
check; eq "a changed service setting fails" "$RC" 1; has "  names it" "$OUT" "stop_grace_period differs"
fresh; sed -i 's#image: ${UPTIME_GUARD_WEB_IMAGE:?set UPTIME_GUARD_WEB_IMAGE in .env}#image: some/other:1#' "$CHK/bundle/compose.yml"
check; eq "build/image differences are allowed" "$RC" 0
fi
fresh; echo "MY_NEW_KEY=1" >>"$CHK/bundle/.env.template"; echo "MY_NEW_KEY=1" >>"$CHK/bundle/.env.example"
check; eq "an undeclared key only in the bundle template fails" "$RC" 1; has "  names it" "$OUT" "MY_NEW_KEY"
fresh; echo "PG_CLIENT_MAJOR=18" >>"$CHK/bundle/.env.template"; echo "PG_CLIENT_MAJOR=18" >>"$CHK/bundle/.env.example"
check; eq "a build-only key in the bundle fails" "$RC" 1; has "  says why" "$OUT" "developer/build-only key"
fresh; sed -i 's/^PG_HOST=localhost$/PG_HOST={{db_host}}/' "$CHK/bundle/.env.template"
check; eq "a build-vars placeholder in the bundle template fails" "$RC" 1; has "  names it" "$OUT" "renders {{db_host}} from build-vars"

fresh; sed -i 's#PG_CLIENT_MAJOR: ${PG_CLIENT_MAJOR:-18}#PG_CLIENT_MAJOR: ${PG_CLIENT_MAJOR:-18}\n    NEW_VAR: ${SOME_NEW_VAR:-x}#' "$CHK/compose.yml"
bash "$CHK/scripts/sync-config-examples.sh" >/dev/null 2>&1
check; eq "a compose variable missing from the env template fails" "$RC" 1; has "  names it" "$OUT" "SOME_NEW_VAR"

fresh; python3 - "$CHK/deploy/build-vars.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d.pop("data_mgmt_admin_token"); json.dump(d, open(p, "w"))
PY
check; eq "a template placeholder without a build var fails" "$RC" 1; has "  names it" "$OUT" "data_mgmt_admin_token"

fresh; sed -i '/^PG_CLIENT_MAJOR=/d' "$CHK/.env.example"
check; eq ".env.example missing a template variable fails" "$RC" 1

fresh; sed -i 's/^DB_MODE=external$/DB_MODE=external  → backend uses PG_HOST:PG_PORT/' "$CHK/.env.example"
check; eq "prose after an active value (a lost '#') fails" "$RC" 1; has "  names the file and the line" "$OUT" ".env.example: active line carries text after its value"
fresh; sed -i 's/^DB_MODE=container$/DB_MODE=container  (bundled db)/' "$CHK/bundle/.env.template"
check; eq "the same slip in the bundle template fails" "$RC" 1

fresh; cp "$CHK/.env.example" "$CHK/env.example"
check; eq "a leftover env.example (old name) fails" "$RC" 1; has "  says what to do" "$OUT" "now named .env.example"

fresh; sed -i '/^# DATA_MGMT_STALE_DAYS=/d' "$CHK/.env.example"
OUT="$(SKIP_CONFIG_CHECK=1 bash "$CHK/scripts/sync-config-examples.sh" --check 2>&1)"; RC=$?
eq "SKIP_CONFIG_CHECK=1 lets a build go ahead" "$RC" 0

echo "== the root example is .env.example everywhere"
eq "the file exists under its new name" "$([[ -f "$ROOT/.env.example" ]] && echo yes || echo no)" yes
eq "the old name is gone" "$([[ -e "$ROOT/env.example" ]] && echo yes || echo no)" no
STALE="$(grep -rnIE '(^|[^.A-Za-z0-9_-])env\.example' "$ROOT" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=__pycache__ --exclude=CHANGELOG.md --exclude-dir=.pytest_cache 2>/dev/null | grep -v -e 'test_deploy_scripts.sh' -e 'sync-config-examples.sh' | head -3)"
eq "no document, script or comment still names it env.example" "$STALE" ""
OUT="$(cd "$ROOT" && git check-ignore -v .env.example 2>&1 || true)"
lacks ".env.example is not git-ignored" "$OUT" ".gitignore"
VALUES="$(grep -E '^[A-Z_]+=' "$ROOT/.env.example" | grep -cE '→' || true)"
eq ".env.example has no arrow text in an active line" "$VALUES" 0

echo "== dbtool runs the application image's PostgreSQL client (a pg_restore cannot read a newer pg_dump's archive)"
for f in compose.yml bundle/compose.yml; do
    block="$(awk '/^  dbtool:/{p=1;next} p&&/^  [A-Za-z]/{exit} p' "$ROOT/$f")"
    lacks "$f: dbtool does not use DB_IMAGE" "$block" "DB_IMAGE"
    if [[ "$f" == bundle/compose.yml ]]; then
        has "$f: dbtool uses UPTIME_GUARD_IMAGE" "$block" "UPTIME_GUARD_IMAGE"
    else
        has "$f: dbtool is built like the app" "$block" "build: *app-build"
    fi
done

echo "== db-migrate.sh ships inside the application image (a release needs no tools/ directory)"
for df in backend/Dockerfile; do
    has "$df copies the script to /opt/tools" "$(cat "$ROOT/$df")" "COPY tools/db-migrate.sh /opt/tools/db-migrate.sh"
    has "$df fails the build without it" "$(cat "$ROOT/$df")" "test -s /opt/tools/db-migrate.sh && sh -n /opt/tools/db-migrate.sh"
done
eq "the one source of the script is backend/tools" "$([[ -s "$ROOT/backend/tools/db-migrate.sh" ]] && echo yes)" yes
eq "bundle/ has no tools directory" "$([[ -e "$ROOT/bundle/tools" ]] && echo yes || echo no)" no
lacks "dbctl.sh does not look for or mount the script" "$(cat "$ROOT/bundle/dbctl.sh")" "TOOL_SCRIPT"
lacks "backend/.dockerignore does not exclude it" "$(cat "$ROOT/backend/.dockerignore")" "tools"

echo "== Makefile and Dockerfiles"
for t in image-build release-ghcr release-dockerhub build-dev build-release bundle-zip; do
    has "make $t runs the configuration check first" "$(make -s -n -C "$ROOT" "$t" 2>/dev/null | head -2 | tr '\n' ' ')" "sync-config-examples.sh --check"
done
for d in Dockerfile; do
    txt="$(cat "$ROOT/backend/$d")"
    has "$d installs the PostgreSQL client from PGDG" "$txt" "apt.postgresql.org"
    has "$d fails the build if the worker or the tools are missing" "$txt" 'RUN python -c "import app.data_mgmt.worker"'
done
has "make restart restarts the worker with the backend" "$(make -s -n -C "$ROOT" restart)" "restart app dm-worker"

echo
printf 'passed: %d   failed: %d\n' "$PASS" "$FAIL"
[[ "$FAIL" == 0 ]]
