#!/usr/bin/env bash
# Push committed release changes if needed, build the bundle, and create the GitHub Release/tag.
# Uses gh release create rather than pushing a Git tag, avoiding the tag-push image workflow.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION_ARG=""
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: scripts/release-tag.sh [version] [--dry-run]

Creates GitHub Release v<VERSION> for the already-promoted VERSION.
The current main branch must be clean and fast-forwardable to origin/main.
The script pushes main if it has committed local changes not yet on origin,
then creates the release/tag and uploads uptime-guard-bundle.zip.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    -*)
      echo "release-tag: unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -z "$VERSION_ARG" ]]; then
        VERSION_ARG="${arg#v}"
        VERSION_ARG="${VERSION_ARG#V}"
      else
        echo "release-tag: unexpected argument: $arg" >&2
        usage >&2
        exit 2
      fi
      ;;
  esac
done

VERSION="$(tr -d '[:space:]' < VERSION)"
VERSION="${VERSION#v}"
VERSION="${VERSION#V}"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
  echo "release-tag: invalid VERSION file value: $VERSION" >&2
  exit 2
fi
if [[ -n "$VERSION_ARG" && "$VERSION_ARG" != "$VERSION" ]]; then
  echo "release-tag: requested version $VERSION_ARG does not match VERSION $VERSION" >&2
  exit 2
fi

for cmd in git make gh zip; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "release-tag: required command not found: $cmd" >&2
    exit 1
  }
done

BRANCH="$(git branch --show-current)"
if [[ "$BRANCH" != "main" ]]; then
  echo "release-tag: refusing release from branch '$BRANCH'; switch to main first." >&2
  exit 1
fi
if ! git diff --cached --quiet; then
  echo "release-tag: staged changes are present; commit them before creating the release." >&2
  git status --short
  exit 1
fi

BUNDLE_ENV_CHANGED=0
if [[ -n "$(git status --porcelain)" ]]; then
  CHANGED_FILES="$(git diff --name-only)"
  UNTRACKED_FILES="$(git ls-files --others --exclude-standard)"
  if [[ "$CHANGED_FILES" != "bundle/.env.example" || -n "$UNTRACKED_FILES" ]]; then
    echo "release-tag: only a generated bundle/.env.example change is allowed after image publishing." >&2
    git status --short
    exit 1
  fi
  "$ROOT_DIR/scripts/render-bundle-env.sh" --check
  BUNDLE_ENV_CHANGED=1
fi

"$ROOT_DIR/scripts/sync-version.sh" --check
git fetch origin main --tags
LOCAL_HEAD="$(git rev-parse HEAD)"
REMOTE_HEAD="$(git rev-parse origin/main)"
if ! git merge-base --is-ancestor "$REMOTE_HEAD" "$LOCAL_HEAD"; then
  echo "release-tag: local main is behind or diverged from origin/main." >&2
  echo "Run 'git pull --ff-only origin main' and retry." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "release-tag: GitHub CLI is not authenticated." >&2
  exit 1
fi

REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
TAG="v$VERSION"
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  echo "release-tag: GitHub Release $TAG already exists; refusing to overwrite it." >&2
  exit 1
fi
REMOTE_TAG="$(git ls-remote --refs origin "refs/tags/$TAG")" || {
  echo "release-tag: unable to check remote tag $TAG." >&2
  exit 1
}
if [[ -n "$REMOTE_TAG" ]]; then
  echo "release-tag: remote tag $TAG already exists; refusing to reuse it." >&2
  exit 1
fi
if git show-ref --verify --quiet "refs/tags/$TAG"; then
  echo "release-tag: local tag $TAG already exists; refusing to reuse it." >&2
  exit 1
fi

echo ">>> Release tag: $TAG (repository: $REPO)"
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Would create uptime-guard-bundle.zip from bundle/"
  if [[ -n "${BUNDLE_APP_IMAGE:-}" || -n "${BUNDLE_WEB_IMAGE:-}" ]]; then
    echo "[dry-run] Would render bundle image references from the published GHCR images"
  fi
  if [[ "$BUNDLE_ENV_CHANGED" -eq 1 ]]; then
    echo "[dry-run] Would commit the generated bundle/.env.example update"
  fi
  if [[ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]]; then
    echo "[dry-run] Would push committed main to origin"
  fi
  echo "[dry-run] Would create GitHub Release $TAG and its tag at origin/main"
  exit 0
fi

if [[ -n "${BUNDLE_APP_IMAGE:-}" || -n "${BUNDLE_WEB_IMAGE:-}" ]]; then
  echo ">>> Rendering bundle with the published image references ..."
  "$ROOT_DIR/scripts/render-bundle-env.sh"
  "$ROOT_DIR/scripts/render-bundle-env.sh" --check
  if ! git diff --quiet -- bundle/.env.example; then
    BUNDLE_ENV_CHANGED=1
  fi
fi

make check-config-sync
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/uptime-guard-release.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
BUNDLE="$TMP_DIR/uptime-guard-bundle.zip"
(cd "$ROOT_DIR/bundle" && zip -qr "$BUNDLE" . -x '.env.template' '.env' 'backups/*' 'data/*' 'logs/*' 'state/*')
[[ -s "$BUNDLE" ]] || { echo "release-tag: bundle was not created." >&2; exit 1; }

if [[ "$BUNDLE_ENV_CHANGED" -eq 1 ]]; then
  echo ">>> Committing generated bundle image references ..."
  git diff --check -- bundle/.env.example
  git add -- bundle/.env.example
  git commit -m "chore: update release bundle for $TAG" \
    -m "Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>"
fi

# Refresh immediately before pushing so a concurrent main update fails safely.
git fetch origin main --tags
LOCAL_HEAD="$(git rev-parse HEAD)"
REMOTE_HEAD="$(git rev-parse origin/main)"
if ! git merge-base --is-ancestor "$REMOTE_HEAD" "$LOCAL_HEAD"; then
  echo "release-tag: origin/main advanced or diverged during release preparation." >&2
  echo "Pull/review the new commits, then retry." >&2
  exit 1
fi
if [[ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]]; then
  echo ">>> Pushing committed main to origin ..."
  git push origin main
fi

# gh release create creates the remote tag through the Releases API; do not git-push a tag,
# which would trigger the tag-push workflow and duplicate the image publication.
echo ">>> Creating GitHub Release $TAG ..."
gh release create "$TAG" \
  --repo "$REPO" \
  --target main \
  --title "$TAG" \
  --generate-notes \
  "$BUNDLE#Uptime Guard deployment bundle"

echo ">>> Release tag completed: https://github.com/$REPO/releases/tag/$TAG"
