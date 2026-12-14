#!/usr/bin/env bash

# set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"

export ROOT_DIR
export DEPLOY_DIR

MODE="${1:-dev}"
TARGET="${2:-all}"
SOURCE_MODE="${RELEASE_SOURCE:-}"
SOURCE_MODE="${SOURCE_MODE:-${3:-remote}}"

if [[ "$TARGET" == "local" || "$TARGET" == "remote" ]]; then
    SOURCE_MODE="$TARGET"
    TARGET="all"
fi

case "$MODE" in
dev)
    export BUILD_MODE=dev
    export BUILD_TARGET="$TARGET"
    export RELEASE_SOURCE="$SOURCE_MODE"
    source "$DEPLOY_DIR/build_dev.sh"
    ;;

release)
    if [[ "$TARGET" != "all" ]]; then
        echo "Release build does not support partial builds."
        exit 1
    fi

    export BUILD_MODE=release
    source "$DEPLOY_DIR/build_release.sh"
    ;;

*)
    echo "Usage:"
    echo ""
    echo "Development build:"
    echo "  $0"
    echo "      Build dev (all), pull latest git source"
    echo ""
    echo "  $0 dev"
    echo "      Build dev (all), pull latest git source"
    echo ""
    echo "  $0 dev local"
    echo "      Build dev (all), use current local working tree"
    echo ""
    echo "  $0 dev remote"
    echo "      Build dev (all), pull latest git source"
    echo ""
    echo "  $0 dev [all|backend|be|frontend|fe|web]"
    echo "      Build selected target, pull latest git source"
    echo ""
    echo "  $0 dev [all|backend|be|frontend|fe|web] local"
    echo "      Build selected target, use current local working tree"
    echo ""
    echo "  $0 dev [all|backend|be|frontend|fe|web] remote"
    echo "      Build selected target, pull latest git source"
    echo ""
    echo "Environment variable:"
    echo "  RELEASE_SOURCE=local $0 dev"
    echo "      Build dev (all), use current local working tree"
    echo ""
    echo "  RELEASE_SOURCE=local $0 dev frontend"
    echo "      Build frontend, use current local working tree"
    echo ""
    echo "  RELEASE_SOURCE=remote $0 dev backend"
    echo "      Build backend, pull latest git source"
    echo ""
    echo "Release build (clean first, then build):"
    echo "  $0 release"
    echo "      Release build (all targets only)"
    echo ""
    echo "Examples:"
    echo "  # Normal development"
    echo "  $0 dev"
    echo ""
    echo "  # Test current uncommitted changes"
    echo "  RELEASE_SOURCE=local $0 dev"
    echo ""
    echo "  # Test only frontend changes"
    echo "  RELEASE_SOURCE=local $0 dev frontend"
    echo ""
    echo "  # Test backend changes"
    echo "  $0 dev backend local"
    exit 1
    ;;
esac
