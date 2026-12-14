#!/bin/bash


ensure_dev_branch() {
    local current_branch
    current_branch=$(git branch --show-current)

    # allow dev and dev-xxx branches
    if [[ "$current_branch" == "dev" || "$current_branch" == dev-* ]]; then
        echo ">>> Current dev branch: $current_branch"
        return 0
    fi

    echo
    echo "!!! Current branch '$current_branch' is not a dev branch."
    echo "Please switch to a dev branch before running this script."
    echo

    # collect dev branches
    mapfile -t dev_branches < <(
        {
            git branch --format='%(refname:short)'
            git branch -r --format='%(refname:short)' \
                | sed 's#^origin/##'
        } \
        | grep '^dev' \
        | sort -u
    )

    if (( ${#dev_branches[@]} == 0 )); then
        echo "No dev branch found."
        exit 1
    fi

    echo "Available dev branches:"
    echo

    local i=1
    for branch in "${dev_branches[@]}"; do
        echo "  [$i] $branch"
        ((i++))
    done

    echo
    read -rp "Select dev branch number: " choice

    if ! [[ "$choice" =~ ^[0-9]+$ ]] ||
       [ "$choice" -lt 1 ] ||
       [ "$choice" -gt "${#dev_branches[@]}" ]; then
        echo "Invalid selection."
        exit 1
    fi

    local selected_branch="${dev_branches[$((choice - 1))]}"

    echo
    echo "Selected branch:"
    echo "  $selected_branch"
    echo

    read -rp "Confirm checkout '$selected_branch'? (y/N): " confirm

    case "$confirm" in
        y|Y)
            ;;
        *)
            echo "Cancelled."
            exit 0
            ;;
    esac

    echo ">>> Switching to $selected_branch"

    git checkout "$selected_branch"

    echo ">>> Now on branch:"
    git branch --show-current
}



ensure_clean_worktree() {
    local prefix="${1:-[DEV]}"

    if ! git diff --quiet || ! git diff --cached --quiet || [ -n "$(git ls-files --others --exclude-standard)" ]; then
        echo ">>> ${prefix} Local changes detected:"
        git status --short
        echo
        echo "Choose action:"
        echo "  [D] discard tracked changes (default)"
        echo "  [S] stash tracked changes"
        echo "  [U] stash tracked + untracked"
        echo "  [A] abort"
        echo
        read -r choice
        choice=${choice:-D}

        case "$choice" in
            D|d|"")
                echo ">>> ${prefix} Discarding tracked local changes only"
                git restore --source=HEAD --staged --worktree -- .
                ;;
            S|s)
                echo ">>> ${prefix} Stashing tracked changes only"
                git stash push -m "pre-release"
                ;;
            U|u)
                echo ">>> ${prefix} Stashing tracked and untracked changes"
                git stash push -u -m "pre-release"
                ;;
            A|a)
                echo ">>> ${prefix} Aborted by user"
                exit 1
                ;;
            *)
                echo ">>> ${prefix} Invalid choice, aborting"
                exit 1
                ;;
        esac
    fi
}

check_release_branch() {
    local current_branch
    current_branch=$(git branch --show-current)

    echo ">>> [RELEASE] Current branch: ${current_branch}"

    if [[ "$current_branch" == "master" ||
          "$current_branch" == "main" ||
          "$current_branch" == release/* ]]; then
        echo ">>> [RELEASE] Release branch detected: ${current_branch}"
        return 0
    fi

    echo
    echo "WARNING: Current branch '${current_branch}' is not a release branch."
    echo

    while true; do
        echo "Please choose an action:"
        echo "1. Build current branch (${current_branch}) without git pull"
        echo "2. Switch to release branch"
        echo "3. Exit"
        echo

        read -rp "Enter your choice [1-3]: " choice

        case "$choice" in
            1)
                echo ">>> [RELEASE] Build current branch: ${current_branch}"
                export RELEASE_SKIP_GIT_PULL=true
                return 0
                ;;

            2)
                local default_release_branch
                default_release_branch=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)
                if [[ -n "$default_release_branch" ]]; then
                    default_release_branch=${default_release_branch#origin/}
                else
                    default_release_branch="master"
                fi

                read -rp "Enter branch name [${default_release_branch}]: " target_branch
                target_branch=${target_branch:-$default_release_branch}

                if git show-ref --verify --quiet "refs/heads/${target_branch}"; then
                    git checkout "$target_branch"
                    echo ">>> [RELEASE] Switched to ${target_branch}"
                    return 0
                fi

                if git show-ref --verify --quiet "refs/remotes/origin/${target_branch}"; then
                    git checkout -b "$target_branch" "origin/${target_branch}"
                    echo ">>> [RELEASE] Created local branch ${target_branch}"
                    return 0
                fi

                echo "❌ Branch '${target_branch}' not found."
                echo
                ;;

            3)
                echo ">>> [RELEASE] Abort."
                exit 1
                ;;

            *)
                echo "Invalid option: ${choice}"
                echo
                ;;
        esac
    done
}
