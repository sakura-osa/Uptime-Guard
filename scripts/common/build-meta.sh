#!/usr/bin/env bash
# Shared build metadata for scripts/with-build-metadata.sh (compose builds) and
# scripts/release-images.sh (registry images). Source it, then call:
#
#   collect_build_metadata "$ROOT_DIR"
#
# Exports BUILD_TIME, BUILD_GIT_BRANCH, BUILD_GIT_COMMIT, BUILD_GIT_TAG, BUILD_GIT_DIRTY and
# BUILD_I18N_CHECK. A value that is already set in the environment wins, so CI (where the build
# context often has no .git directory) can inject its own.
#
# The values end up in the image as /app/build-info.json (backend) and /build-info.json (web) and
# are shown on the System Information page.

collect_build_metadata() {
  local root="$1"

  # UTC with a literal Z; local time here would be mislabelled as UTC.
  export BUILD_TIME="${BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

  if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    export BUILD_GIT_BRANCH="${BUILD_GIT_BRANCH:-$(git -C "$root" branch --show-current 2>/dev/null || true)}"
    export BUILD_GIT_COMMIT="${BUILD_GIT_COMMIT:-$(git -C "$root" rev-parse --short=12 HEAD 2>/dev/null || true)}"
    export BUILD_GIT_TAG="${BUILD_GIT_TAG:-$(git -C "$root" describe --tags --exact-match HEAD 2>/dev/null || true)}"
    if [[ -z "${BUILD_GIT_DIRTY:-}" ]]; then
      # tracked files only: generated, untracked files (.env, config.json) must not make every build "dirty"
      if [[ -n "$(git -C "$root" status --porcelain --untracked-files=no 2>/dev/null | head -n 1)" ]]; then
        BUILD_GIT_DIRTY="true"
      else
        BUILD_GIT_DIRTY="false"
      fi
    fi
  else
    echo "build metadata: Git repository not available; Git fields will be empty" >&2
  fi
  export BUILD_GIT_BRANCH="${BUILD_GIT_BRANCH:-}" BUILD_GIT_COMMIT="${BUILD_GIT_COMMIT:-}" \
    BUILD_GIT_TAG="${BUILD_GIT_TAG:-}" BUILD_GIT_DIRTY="${BUILD_GIT_DIRTY:-}"

  if [[ -z "${BUILD_I18N_CHECK:-}" ]]; then
    BUILD_I18N_CHECK="$(_i18n_check_status "$root")"
  fi
  export BUILD_I18N_CHECK
}

# passed | failed | not-run. "not-run" (not "failed") when node or web/node_modules is missing:
# the check needs the npm dev dependencies, and a fresh checkout without them is not a defect.
_i18n_check_status() {
  local web="$1/web"
  if ! command -v node >/dev/null 2>&1 || [[ ! -f "$web/scripts/check-i18n.mjs" ]] || [[ ! -d "$web/node_modules/acorn" ]]; then
    echo "not-run"
    return 0
  fi
  if (cd "$web" && node scripts/check-i18n.mjs --strict --scan-src >/dev/null 2>&1 \
      && { [[ ! -f scripts/lint-i18n.mjs ]] || node scripts/lint-i18n.mjs >/dev/null 2>&1; }); then
    echo "passed"
  else
    echo "failed"
  fi
}
