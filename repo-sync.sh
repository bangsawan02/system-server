#!/usr/bin/env bash

SYSTEM_REPO_URL="https://github.com/bangsawan02/system-server.git"
SYSTEM_REPO_BRANCH="main"
SYSTEM_REPO_DIR="/workspace/system-server-repo"
REPO_SYNC_ERROR=""
REPO_SYNC_HEAD=""

repo_sync_git() {
    if [ -z "${GH_TOKEN:-}" ]; then
        GIT_TERMINAL_PROMPT=0 git "$@"
        return $?
    fi

    local askpass="/tmp/system-server-git-askpass-$$"
    cat > "$askpass" <<'EOF'
#!/bin/sh
case "$1" in
    *Username*) printf '%s\n' 'x-access-token' ;;
    *Password*) printf '%s\n' "$GH_TOKEN" ;;
    *) exit 1 ;;
esac
EOF
    chmod 700 "$askpass"
    GH_TOKEN="$GH_TOKEN" GIT_ASKPASS="$askpass" GIT_TERMINAL_PROMPT=0 git "$@"
    local result=$?
    rm -f "$askpass"
    return "$result"
}

repo_sync_repository() {
    local branch="${1:-$SYSTEM_REPO_BRANCH}" force="${2:-0}"
    local log_file="/tmp/repo-sync-$$.log"
    REPO_SYNC_ERROR=""

    mkdir -p "$(dirname "$SYSTEM_REPO_DIR")" || {
        REPO_SYNC_ERROR="gagal menyiapkan direktori repo"
        return 1
    }

    if [ ! -d "$SYSTEM_REPO_DIR/.git" ]; then
        repo_sync_git clone --branch "$branch" --single-branch \
            "$SYSTEM_REPO_URL" "$SYSTEM_REPO_DIR" >"$log_file" 2>&1 || {
            REPO_SYNC_ERROR="gagal clone: $(tail -5 "$log_file" | tr '\n' ' ')"
            rm -f "$log_file"
            return 1
        }
    else
        repo_sync_git -C "$SYSTEM_REPO_DIR" checkout "$branch" >"$log_file" 2>&1 || {
            REPO_SYNC_ERROR="gagal checkout branch $branch"
            rm -f "$log_file"
            return 1
        }
        repo_sync_git -C "$SYSTEM_REPO_DIR" fetch origin "$branch" >"$log_file" 2>&1 || {
            REPO_SYNC_ERROR="gagal fetch branch $branch"
            rm -f "$log_file"
            return 1
        }
        if [ "$force" = "1" ]; then
            repo_sync_git -C "$SYSTEM_REPO_DIR" reset --hard "origin/$branch" >"$log_file" 2>&1 || {
                REPO_SYNC_ERROR="gagal reset branch $branch"
                rm -f "$log_file"
                return 1
            }
            # -e projects/gateway: project gateway eksternal + binary OpenCode
            # di dalamnya tidak ikut dihapus clean
            repo_sync_git -C "$SYSTEM_REPO_DIR" clean -fd -e projects/gateway >"$log_file" 2>&1 || {
                REPO_SYNC_ERROR="gagal membersihkan repo"
                rm -f "$log_file"
                return 1
            }
        else
            repo_sync_git -C "$SYSTEM_REPO_DIR" pull --ff-only origin "$branch" >"$log_file" 2>&1 || {
                REPO_SYNC_ERROR="gagal pull: $(tail -5 "$log_file" | tr '\n' ' ')"
                rm -f "$log_file"
                return 1
            }
        fi
    fi

    rm -f "$log_file"
    REPO_SYNC_HEAD="$(git -C "$SYSTEM_REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
}
