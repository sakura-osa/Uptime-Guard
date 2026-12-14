#!/usr/bin/env bash
# Git branch helper - safe release workflow
#
# Features:
#   - Show every git command with 💻⚡ prefix
#   - Safe branch creation
#   - Safe branch switching
#   - Finish workflow:
#       * merge branch
#       * create traceable release tag
#       * push branch and tag
#
# Usage:
#   git-dev-create [branch]
#   git-dev-test [branch]
#   git-dev-finish [tag] [branch]

set -o pipefail


# ============================================================
# Git wrapper
# ============================================================

git_exec() {
    echo ""
    echo "💻⚡ git $*"
    echo ""

    git "$@"
}


# ============================================================
# Basic helpers
# ============================================================

require_git_repo() {

    if ! git rev-parse --git-dir >/dev/null 2>&1; then
        echo "❌ Not inside a git repository"
        return 1
    fi
}


get_current_branch() {
    git rev-parse --abbrev-ref HEAD 2>/dev/null
}


get_default_branch() {
    if git show-ref --verify --quiet refs/remotes/origin/main; then
        echo "main"
    elif git show-ref --verify --quiet refs/remotes/origin/master; then
        echo "master"
    else
        echo "master"
    fi
}


branch_exists() {
    git show-ref --verify --quiet "refs/heads/$1"
}


validate_branch_name() {
    if ! git check-ref-format "refs/heads/$1" >/dev/null 2>&1; then
        echo "❌ Invalid branch name: $1"
        return 1
    fi
}


prompt_required() {
    local message="$1"
    local value


    while true; do
        read -r -p "$message" value
        if [ -n "$value" ]; then
            echo "$value"
            return 0
        fi
        echo "❌ Input cannot be empty"
    done
}


# ============================================================
# Branch display
# ============================================================
list_branches() {
    echo ""
    echo "Available branches:"
    echo ""

    # avoid git pager
    git --no-pager branch
    echo ""
}



# ============================================================
# Worktree checks
# ============================================================
check_clean_worktree() {
    if [ -n "$(git status --porcelain)" ]; then
        echo "❌ Working tree is not clean"
        echo ""
        git status --short
        echo ""
        echo "Please commit or stash your changes first."
        echo ""
        return 1
    fi
    return 0
}



check_not_detached_head() {
    local branch
    branch=$(get_current_branch)
    if [ "$branch" = "HEAD" ]; then
        echo "❌ Detached HEAD detected"
        return 1
    fi
}



# ============================================================
# Tag generator
# ============================================================
generate_release_tag() {
    local branch="$1"
    local safe_branch
    safe_branch=$(echo "$branch" \
        | sed 's#/#-#g' \
        | sed 's#[^a-zA-Z0-9._-]#-#g')
    echo "release-${safe_branch}-$(date +%Y%m%d)"
}
# ============================================================
# Help
# ============================================================

git-dev-help() {
cat <<EOF
========================================
Git branch helper
========================================
Commands:
git-dev-create [branch]
    Create new branch,
    switch to it,
    push and setup upstream.


Examples:

    git-dev-create dev-login

    git-dev-create feature/user-auth
----------------------------------------
git-dev-test [branch]
    Switch to existing branch.
Example:
    git-dev-test dev-login
----------------------------------------
git-dev-finish [tag] [branch]
    Merge development branch into default branch.
    Automatically creates traceable release tag:
        release-<branch>-YYYYMMDD
Examples:
    # finish current branch
    git-dev-finish
    # finish specified branch
    git-dev-finish dev-login
    # custom tag
    git-dev-finish v1.0.0 dev-login
Safety:
    - Every git command is displayed:
        💻⚡ git switch main
    - Dirty working tree stops execution.
    - Existing tags are protected.
    - Merge conflicts stop safely.
    - Branches are not deleted automatically.
========================================
EOF

}

# ============================================================
# Create branch
# ============================================================
git-dev-create() {
    local BRANCH_NAME=""
    require_git_repo || return 1
    echo "=== Create branch ==="
    list_branches
    if [ -n "$1" ]; then
        BRANCH_NAME="$1"
    else
        BRANCH_NAME=$(prompt_required "Enter branch name: ")
    fi
    validate_branch_name "$BRANCH_NAME" || return 1
    if branch_exists "$BRANCH_NAME"; then
        echo "❌ Branch already exists: $BRANCH_NAME"
        return 1
    fi
    git_exec switch -c "$BRANCH_NAME" || {
        echo "⚠️ switch failed, fallback checkout"
        git_exec checkout -b "$BRANCH_NAME" || return 1
    }
    echo "✅ Created branch: $BRANCH_NAME"
    git_exec push \
        --set-upstream \
        origin \
        "$BRANCH_NAME" || {
        echo "❌ Push failed"
        return 1
    }
    echo "✅ Branch pushed successfully"
}

# ============================================================
# Switch branch
# ============================================================
git-dev-test() {
    local BRANCH_NAME=""
    require_git_repo || return 1
    echo "=== Switch branch ==="
    list_branches
    if [ -n "$1" ]; then
        BRANCH_NAME="$1"
    else
        BRANCH_NAME=$(prompt_required "Enter branch name: ")
    fi
    if ! branch_exists "$BRANCH_NAME"; then
        echo "❌ Branch does not exist: $BRANCH_NAME"
        return 1
    fi
    git_exec switch "$BRANCH_NAME" || {
        git_exec checkout "$BRANCH_NAME" || return 1
    }
    echo "✅ Switched to: $BRANCH_NAME"
    git status -s
}

# ============================================================
# Select branch for finish
# ============================================================
select_finish_branch() {
    local current
    current=$(get_current_branch)
    echo ""
    list_branches
    read -r -p \
        "Use current branch '$current'? [Y/n]: " answer
    if [[ -z "$answer" || "$answer" =~ ^[Yy]$ ]]; then
        BRANCH_NAME="$current"
        return 0
    fi
    while true; do
        BRANCH_NAME=$(prompt_required \
            "Enter branch name to merge: ")
        if branch_exists "$BRANCH_NAME"; then
            break
        fi
        echo "❌ Branch does not exist: $BRANCH_NAME"
    done
}

# ============================================================
# Finish workflow
# ============================================================
git-dev-finish() {
    require_git_repo || return 1
    check_not_detached_head || return 1
    local tag=""
    local target_branch=""
    local BRANCH_NAME=""
    local default_branch
    #
    # Argument parsing
    #
    # Supported:
    #
    # git-dev-finish
    #
    # git-dev-finish branch-name
    #
    # git-dev-finish tag branch-name
    #
    if [ -n "$1" ]; then
        if [[ "$1" == v* ]]; then
            tag="$1"
            target_branch="$2"
        else
            target_branch="$1"
        fi
    fi
    if [ -n "$target_branch" ]; then
        BRANCH_NAME="$target_branch"
    fi
    if [ -z "$BRANCH_NAME" ]; then
        select_finish_branch
    fi
    if ! branch_exists "$BRANCH_NAME"; then
        echo "❌ Branch does not exist: $BRANCH_NAME"
        return 1
    fi
    #
    # Generate tag
    #
    if [ -z "$tag" ]; then
        tag=$(generate_release_tag "$BRANCH_NAME")
    fi

    echo ""
    echo "================================"
    echo "Finish information"
    echo "--------------------------------"
    echo "Branch : $BRANCH_NAME"
    echo "Target : $(get_default_branch)"
    echo "Tag    : $tag"
    echo "================================"
    echo ""
    read -r -p "Continue? [Y/n]: " confirm

    if [[ "$confirm" =~ ^[Nn]$ ]]; then
        echo "Cancelled"
        return 0
    fi
    check_clean_worktree || return 1
    default_branch=$(get_default_branch)
    #
    # Update feature branch
    #
    echo ""
    echo "→ Update feature branch"
    git_exec switch "$BRANCH_NAME" || return 1
    git_exec pull --rebase origin "$BRANCH_NAME" || {
        echo "❌ Failed updating branch"
        return 1
    }

    #
    # Update default branch
    #
    echo ""
    echo "→ Update $default_branch"

    git_exec switch "$default_branch" || return 1
    git_exec pull \
        --ff-only \
        origin \
        "$default_branch" || {


        echo "❌ Failed updating $default_branch"
        return 1
    }

    #
    # Pre-check merge
    #
    echo ""
    echo "→ Checking merge"
    if ! git_exec merge \
        --no-ff \
        --no-commit \
        "$BRANCH_NAME"; then
        echo "❌ Merge conflict detected"
        git_exec merge --abort || true
        return 1
    fi
    git_exec merge --abort || true

    #
    # Real merge
    #
    echo ""
    echo "→ Merge branch"
    git_exec merge \
        --no-ff \
        "$BRANCH_NAME" \
        -m "Merge branch '$BRANCH_NAME' into $default_branch" || {
        echo "❌ Merge failed"
        return 1
    }

    #
    # Create tag
    #
    echo ""
    echo "→ Create release tag"
    if git rev-parse \
        "refs/tags/$tag" >/dev/null 2>&1; then
        echo "❌ Tag already exists: $tag"
        return 1
    fi

    git_exec tag \
        -a "$tag" \
        -m "Release $tag" || return 1
    check_clean_worktree || return 1

    #
    # Push
    #
    echo ""
    echo "→ Push changes"
    git_exec push origin "$default_branch" || return 1
    git_exec push origin "$tag" || return 1
    echo ""
    echo "================================"
    echo "✅ Finish completed"
    echo ""
    echo "Branch : $BRANCH_NAME"
    echo "Merged : $BRANCH_NAME -> $default_branch"
    echo "Tag    : $tag"
    echo "================================"
}

# ============================================================
# Script entry
# ============================================================
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
    git-dev-help
fi