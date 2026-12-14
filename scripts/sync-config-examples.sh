#!/usr/bin/env bash
# Keep the developer and end-user configuration files in step with each other.
#
# Usage:
#   scripts/sync-config-examples.sh [--check]   # verify everything below; exit 1 and list every problem
#
# SKIP_CONFIG_CHECK=1 turns the check into a no-op (escape hatch for a build that must go ahead regardless).
#
# What is checked (no Docker needed; the compose parity needs PyYAML: skipped with a warning without it, an error
# when REQUIRE_PYYAML=1, which CI sets):
#   * compose.yml and bundle/compose.yml are the SAME file apart from the differences declared in
#     deploy/compose-sync.json: per service (environment, volumes, ports, depends_on, healthcheck, user, command, ...)
#     everything except build/image is compared, with the root paths mapped to the bundle paths;
#   * both compose files define the app and the dm-worker service the same way: worker entrypoint, read-write
#     /backups, db-migrate.sh from the image, healthcheck, and the app's read-only /backups plus the .dm sub-mount;
#   * every ${VAR} a compose file reads is documented in its env template (build-injected names excepted);
#   * .env.template and bundle/.env.template carry the same keys, except the keys declared as root-only
#     (developer/build) or bundle-only (image references); build-only keys never appear in the bundle;
#   * the bundle template renders nothing but the image references from build-vars (no dev/personal value can reach
#     end users); every {{placeholder}} of .env.template has a value in deploy/build-vars.json;
#   * every environment variable the backend reads for data management is documented in .env.template,
#     .env.example, bundle/.env.template and bundle/.env.example (active or commented);
#   * .env.template names are all present in .env.example; the bundle template and its rendered example carry the
#     same names (freshness of the rendered values: scripts/render-bundle-env.sh --check, run by build-release);
#   * the root example is named .env.example (a leftover env.example is reported), and no active NAME=value line
#     of the env templates/examples carries prose after the value (a lost `#` turns the whole sentence into
#     the value once the file is copied to .env).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="check"
for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    -h | --help | help)
      sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "sync-config-examples: unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

if [[ "$MODE" == "check" && "${SKIP_CONFIG_CHECK:-0}" == 1 ]]; then
  echo "sync-config-examples: SKIP_CONFIG_CHECK=1, configuration check skipped" >&2
  exit 0
fi

exec python3 - "$ROOT_DIR" "$MODE" <<'PY'
import glob
import json
import os
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
mode = sys.argv[2]
problems: list[str] = []

def read(rel: str) -> str:
    return (root / rel).read_text(encoding="utf-8")


def names(text: str) -> set[str]:
    """NAME of every `NAME=` line, active or commented out."""
    return {m.group(1) for m in re.finditer(r"^\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)=", text, re.M)}


# ---- compose files ------------------------------------------------------------------------------------
def service_block(text: str, name: str) -> str | None:
    m = re.search(rf"^  {re.escape(name)}:\n((?:    .*\n|\n)*)", text, re.M)
    return m.group(1) if m else None


COMPOSE = {
    "compose.yml": (".env.template", False),
    "bundle/compose.yml": ("bundle/.env.template", True),
}
BUILD_INJECTED = {
    "APP_VERSION", "BUILD_TIME", "BUILD_GIT_BRANCH", "BUILD_GIT_COMMIT", "BUILD_GIT_TAG",
    "BUILD_GIT_DIRTY", "BUILD_I18N_CHECK",  # exported by scripts/with-build-metadata.sh
    "COMPOSE_PROJECT_NAME",
    "bg_color",  # optional web-UI tweak with an empty default, read by the web service only
}
for rel, (template, is_bundle) in COMPOSE.items():
    text = read(rel)
    app, worker = service_block(text, "app"), service_block(text, "dm-worker")
    if app is None:
        problems.append(f"{rel}: no app service")
        continue
    if worker is None:
        problems.append(f"{rel}: no dm-worker service (the data-management worker would never be deployed)")
        continue
    if 'entrypoint: ["python", "-m", "app.data_mgmt.worker"]' not in worker:
        problems.append(f"{rel}: dm-worker entrypoint is not `python -m app.data_mgmt.worker`")
    if not re.search(r":/backups(\s|$)", worker) or ":/backups:ro" in worker:
        problems.append(f"{rel}: dm-worker must mount the backup directory read-write at /backups")
    # db-migrate.sh is baked into the application image (backend/Dockerfile), so a release needs no tools/ directory
    # next to compose.yml.
    if "db-migrate.sh" in worker:
        problems.append(f"{rel}: dm-worker must use the db-migrate.sh baked into the image, not a bind mount")
    dbtool = service_block(text, "dbtool") or ""
    if 'entrypoint: ["sh", "/opt/tools/db-migrate.sh"]' not in dbtool:
        problems.append(f"{rel}: dbtool entrypoint is not `sh /opt/tools/db-migrate.sh` (the script from the image)")
    if "db-migrate.sh:" in dbtool.replace("/opt/tools/db-migrate.sh\"]", ""):
        problems.append(f"{rel}: dbtool must not bind-mount db-migrate.sh")
    if "healthcheck:" not in worker:
        problems.append(f"{rel}: dm-worker has no healthcheck")
    if "- .env" not in worker:
        problems.append(f"{rel}: dm-worker does not read .env (it needs the same database settings as app)")
    if ":/backups:ro" not in app or "/.dm:/backups/.dm" not in app:
        problems.append(f"{rel}: app must mount /backups read-only plus the .dm sub-directory read-write")
    if is_bundle:
        img_app = re.search(r"^    image: (.+)$", app, re.M)
        img_worker = re.search(r"^    image: (.+)$", worker, re.M)
        if not img_app or not img_worker or img_app.group(1) != img_worker.group(1):
            problems.append(f"{rel}: app and dm-worker must run the same image")
    else:
        if "build: *app-build" not in app or "build: *app-build" not in worker:
            problems.append(f"{rel}: app and dm-worker must both use `build: *app-build`")
    # every ${VAR} must be documented in the matching env template
    documented = names(read(template))
    # `$${NAME}` is an escaped variable of a shell INSIDE the container, not a compose variable; comments
    # (which may quote `${KEY:-}` as an example) read nothing.
    code = "\n".join(re.sub(r"(^|\s)#.*$", "", line) for line in text.splitlines())
    for var in sorted(set(re.findall(r"(?<!\$)\$\{([A-Za-z_][A-Za-z0-9_]*)", code)) - BUILD_INJECTED):
        if var not in documented:
            problems.append(f"{rel}: reads ${{{var}}} but {template} does not mention {var}")

# ---- environment variables used by the code ---------------------------------------------------------
used: set[str] = set()
for path in glob.glob(str(root / "backend/app/**/*.py"), recursive=True):
    for m in re.finditer(r'(?:\benv|get_env_provider\(\))\.(?:get|get_bool|get_int|get_float|get_int_range|get_int_min)\(\s*"((?:DATA_MGMT_|DM_|SCHEDULE_CRON_|WATCHER_)[A-Z_]+|BACKUP_UMASK|API_REQUIRE_ADMIN_FOR_DESTRUCTIVE)"', Path(path).read_text(encoding="utf-8")):
        used.add(m.group(1))
DOCS = (".env.template", ".env.example", "bundle/.env.template", "bundle/.env.example")
for rel in DOCS:
    missing = sorted(used - names(read(rel)))
    if missing:
        problems.append(f"{rel}: undocumented data-management variable(s): {', '.join(missing)}")

# ---- the root example is .env.example -----------------------------------------------------------------
if (root / "env.example").exists():
    problems.append("env.example still exists: the root example is now named .env.example (remove the old file)")


# ---- no prose after an active value -------------------------------------------------------------------
def prose_lines(text: str) -> list[str]:
    out = []
    for line in text.splitlines():
        m = re.match(r"^[A-Za-z_][A-Za-z0-9_]*=(.*)$", line)
        if not m:
            continue
        value = m.group(1)
        if "\u2192" in value or re.search(r"\s{2,}[^#\s]", value):
            out.append(line.strip())
    return out


for rel in (".env.template", ".env.example", "bundle/.env.template", "bundle/.env.example"):
    for line in prose_lines(read(rel)):
        problems.append(f"{rel}: active line carries text after its value (missing '#'?): {line}")


# ---- templates vs examples ----------------------------------------------------------------------------
missing = sorted(names(read(".env.template")) - names(read(".env.example")))
if missing:
    problems.append(f".env.example is missing variable(s) of .env.template: {', '.join(missing)}")
for template, example in (("bundle/.env.template", "bundle/.env.example"),):
    t, e = names(read(template)), names(read(example))
    if t != e:
        problems.append(
            f"{example} does not match {template}: "
            f"only in template {sorted(t - e) or '-'}, only in example {sorted(e - t) or '-'}"
            + (" (run: make bundle-env)" if template.startswith("bundle") else "")
        )

# ---- build-vars cover every {{placeholder}} of .env.template ----------------------------------------
keys: set[str] = set()
for rel in ("deploy/build-vars.json",):
    p = root / rel
    if p.exists():
        keys |= set(json.loads(p.read_text(encoding="utf-8")))
for ph in sorted(set(re.findall(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}", read(".env.template")))):
    if ph not in keys:
        problems.append(f".env.template uses {{{{{ph}}}}} but deploy/build-vars.json does not define \"{ph}\"")

# ---- declared differences between the developer and the end-user files ------------------------------
sync_cfg = json.loads(read("deploy/compose-sync.json"))
ENV_CFG = sync_cfg["env"]


def code_only(text: str) -> str:
    return "\n".join(re.sub(r"(^|\s)#.*$", "", line) for line in text.splitlines())


# ---- compose parity: same file apart from the declared build/image/path differences -----------------
try:
    import yaml
except ImportError:  # keep a local build usable without PyYAML, but never silently; CI sets REQUIRE_PYYAML=1
    yaml = None
    if os.environ.get("REQUIRE_PYYAML") == "1":
        problems.append("PyYAML is required for the compose parity check (REQUIRE_PYYAML=1): pip install pyyaml")
    else:
        print("sync-config-examples: WARNING: PyYAML not installed, compose parity check skipped (pip install pyyaml)", file=sys.stderr)

if yaml is not None:
    ccfg = sync_cfg["compose"]
    ignore = set(ccfg["ignore_service_keys"])
    pairs = sorted(ccfg["path_normalize"].items(), key=lambda kv: -len(kv[0]))

    def norm(value):
        if isinstance(value, str):
            for src, dst in pairs:
                value = value.replace(src, dst)
            return value.strip()
        if isinstance(value, list):
            return [norm(v) for v in value]
        if isinstance(value, dict):
            return {k: norm(v) for k, v in value.items()}
        return value

    def as_env(value):
        if isinstance(value, list):
            return {str(v).split("=", 1)[0]: (str(v).split("=", 1)[1] if "=" in str(v) else None) for v in value}
        return value

    docs = {rel: yaml.safe_load(read(rel)) for rel in ("compose.yml", "bundle/compose.yml")}
    root_doc, bundle_doc = docs["compose.yml"], docs["bundle/compose.yml"]
    for key in sorted({k for d in docs.values() for k in d} - {"services"}):
        if key.startswith("x-"):
            continue  # YAML anchors (the root builds app/dm-worker from one)
        if norm(root_doc.get(key)) != norm(bundle_doc.get(key)):
            problems.append(f"compose parity: top-level `{key}` differs between compose.yml and bundle/compose.yml")
    rs, bs = root_doc.get("services", {}), bundle_doc.get("services", {})
    for name in sorted(set(rs) ^ set(bs)):
        where = "compose.yml" if name in rs else "bundle/compose.yml"
        problems.append(f"compose parity: service `{name}` exists only in {where}")
    for name in sorted(set(rs) & set(bs)):
        r, b = rs[name], bs[name]
        for key in sorted((set(r) | set(b)) - ignore):
            rv, bv = r.get(key), b.get(key)
            if key == "environment":
                rv, bv = as_env(rv) or {}, as_env(bv) or {}
                for k in sorted(set(rv) ^ set(bv)):
                    where = "compose.yml" if k in rv else "bundle/compose.yml"
                    problems.append(f"compose parity: {name}.environment.{k} exists only in {where}")
                for k in sorted(set(rv) & set(bv)):
                    if norm(rv[k]) != norm(bv[k]):
                        problems.append(f"compose parity: {name}.environment.{k} differs: {rv[k]!r} vs {bv[k]!r}")
                continue
            if key == "volumes":
                rv, bv = sorted(norm(rv or [])), sorted(norm(bv or []))
                for v in sorted(set(rv) ^ set(bv)):
                    where = "compose.yml" if v in rv else "bundle/compose.yml"
                    problems.append(f"compose parity: {name}.volumes `{v}` exists only in {where}")
                continue
            if norm(rv) != norm(bv):
                problems.append(f"compose parity: {name}.{key} differs: {rv!r} (compose.yml) vs {bv!r} (bundle/compose.yml)")

# ---- env templates: same keys, declared exceptions only ---------------------------------------------
root_keys, bundle_keys = names(read(".env.template")), names(read("bundle/.env.template"))
for k in sorted(root_keys - bundle_keys - set(ENV_CFG["root_only_keys"])):
    problems.append(f"bundle/.env.template is missing {k} (present in .env.template; declare it in deploy/compose-sync.json env.root_only_keys if it is developer/build only)")
for k in sorted(bundle_keys - root_keys - set(ENV_CFG["bundle_only_keys"])):
    problems.append(f".env.template is missing {k} (present in bundle/.env.template; declare it in deploy/compose-sync.json env.bundle_only_keys if it is for end users only)")
for k in ENV_CFG["never_in_bundle"]:
    for rel in ("bundle/.env.template", "bundle/.env.example"):
        if k in names(read(rel)):
            problems.append(f"{rel}: {k} is a developer/build-only key and must not be in the bundle")
    if re.search(rf"\b{k}\b", code_only(read("bundle/compose.yml"))):
        problems.append(f"bundle/compose.yml: {k} is a developer/build-only key and must not be used in the bundle")

# the bundle renders only the declared keys from build-vars: no dev/personal value can reach end users
bundle_placeholders = set(re.findall(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}", read("bundle/.env.template")))
for ph in sorted(bundle_placeholders - set(ENV_CFG["bundle_rendered_keys"])):
    problems.append(f"bundle/.env.template renders {{{{{ph}}}}} from build-vars: use a literal end-user default (only {', '.join(ENV_CFG['bundle_rendered_keys'])} may be rendered)")

if problems:
    print("sync-config-examples: configuration files are out of step:", file=sys.stderr)
    for p in problems:
        print(f"  - {p}", file=sys.stderr)
    print("Fix them (or set SKIP_CONFIG_CHECK=1 to build anyway).", file=sys.stderr)
    sys.exit(1)
print("sync-config-examples: OK (compose files, env templates and examples are consistent)")
PY
