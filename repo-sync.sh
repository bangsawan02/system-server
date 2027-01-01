#!/usr/bin/env bash

SYSTEM_REPO_URL="${SYSTEM_REPO_URL:-https://github.com/bangsawan02/system-server.git}"
SYSTEM_REPO_BRANCH="${SYSTEM_REPO_BRANCH:-main}"
SYSTEM_REPO_DIR="${SYSTEM_REPO_DIR:-/workspace/system-server-repo}"
REPO_SYNC_ERROR=""
REPO_SYNC_HEAD=""

repo_sync_git_safe() {
    # Repo sumber lokal (SYSTEM_REPO_URL=file:///...) dari bind mount dimiliki
    # uid host lain. git mengabaikan safe.directory yang datang dari -c/env,
    # jadi daftarkan sekali di config global container.
    if [ "${GIT_SAFE_DIR_DONE:-0}" != "1" ]; then
        git config --global --add safe.directory '*' >/dev/null 2>&1 || true
        GIT_SAFE_DIR_DONE=1
    fi
    git "$@"
}

repo_sync_git() {
    if [ -z "${GH_TOKEN:-}" ]; then
        GIT_TERMINAL_PROMPT=0 repo_sync_git_safe "$@"
        return $?
    fi

    local askpass result
    askpass="$(mktemp /tmp/system-server-git-askpass.XXXXXX)" || return 1
    cat > "$askpass" <<'EOF'
#!/bin/sh
case "$1" in
    *Username*) printf '%s\n' 'x-access-token' ;;
    *Password*) printf '%s\n' "$GH_TOKEN" ;;
    *) exit 1 ;;
esac
EOF
    chmod 700 "$askpass"
    GH_TOKEN="$GH_TOKEN" GIT_ASKPASS="$askpass" GIT_TERMINAL_PROMPT=0 repo_sync_git_safe "$@"
    result=$?
    rm -f "$askpass"
    return "$result"
}

repo_sync_repository() {
    local branch="${1:-$SYSTEM_REPO_BRANCH}" force="${2:-0}"
    local log_file="" rc=0 lockdir="" lock_acquired=0 lock_wait=0
    local preserved="" extra="" now="" mtime="" repo_parent=""
    REPO_SYNC_ERROR=""
    REPO_SYNC_HEAD=""

    log_file="$(mktemp /tmp/repo-sync.XXXXXX.log 2>/dev/null)" || {
        REPO_SYNC_ERROR="gagal membuat log file"
        return 1
    }
    repo_parent="$(dirname "$SYSTEM_REPO_DIR")"
    mkdir -p "$repo_parent" || {
        REPO_SYNC_ERROR="gagal menyiapkan direktori repo"
        rm -f "$log_file"
        return 1
    }

    # Kunci antar-proses: dua /repo/sync konkuren tidak boleh balapan pada repo yang sama.
    lockdir="$repo_parent/.repo-sync.lock"
    while ! mkdir "$lockdir" 2>/dev/null; do
        now="$(date +%s)"; mtime="$(stat -c %Y "$lockdir" 2>/dev/null || echo 0)"
        if [ "$mtime" -gt 0 ] && [ $((now - mtime)) -gt 600 ]; then
            rm -rf "$lockdir" 2>/dev/null || true
            continue
        fi
        lock_wait=$((lock_wait + 1))
        if [ "$lock_wait" -ge 300 ]; then
            REPO_SYNC_ERROR="repo sync lain sedang berjalan (lock timeout)"
            rm -f "$log_file"
            return 1
        fi
        sleep 1
    done
    lock_acquired=1

    if [ ! -e "$SYSTEM_REPO_DIR/.git" ]; then
        if [ -e "$SYSTEM_REPO_DIR" ] && [ ! -d "$SYSTEM_REPO_DIR" ]; then
            REPO_SYNC_ERROR="SYSTEM_REPO_DIR bukan direktori: $SYSTEM_REPO_DIR"; rc=1
        else
            if [ -d "$SYSTEM_REPO_DIR" ] && [ -n "$(ls -A "$SYSTEM_REPO_DIR" 2>/dev/null)" ]; then
                extra="$(find "$SYSTEM_REPO_DIR" -mindepth 1 -maxdepth 1 ! -name .system-server -print -quit 2>/dev/null)"
                if [ -n "$extra" ]; then
                    REPO_SYNC_ERROR="direktori repo sudah ada tanpa .git dan berisi file lain; pindahkan manual: $SYSTEM_REPO_DIR"; rc=1
                elif [ -d "$SYSTEM_REPO_DIR/.system-server" ]; then
                    preserved="$(mktemp -d /tmp/repo-preserved.XXXXXX 2>/dev/null)" || preserved=""
                    if [ -n "$preserved" ]; then
                        mv "$SYSTEM_REPO_DIR/.system-server" "$preserved/" 2>/dev/null || preserved=""
                    fi
                fi
            fi
            if [ "$rc" = "0" ]; then
                if ! repo_sync_git clone --branch "$branch" --single-branch \
                    "$SYSTEM_REPO_URL" "$SYSTEM_REPO_DIR" >"$log_file" 2>&1; then
                    REPO_SYNC_ERROR="gagal clone: $(tail -5 "$log_file" | tr '\n' ' ')"; rc=1
                fi
                if [ -n "$preserved" ] && [ -d "$preserved/.system-server" ]; then
                    mkdir -p "$SYSTEM_REPO_DIR" 2>/dev/null || true
                    mv "$preserved/.system-server" "$SYSTEM_REPO_DIR/" 2>/dev/null || true
                    rmdir "$preserved" 2>/dev/null || rm -rf "$preserved"
                fi
            fi
        fi
    else
        if ! repo_sync_git -C "$SYSTEM_REPO_DIR" fetch origin "+refs/heads/$branch:refs/remotes/origin/$branch" >"$log_file" 2>&1; then
            REPO_SYNC_ERROR="gagal fetch branch $branch"; rc=1
        elif [ "$force" = "1" ]; then
            if ! repo_sync_git -C "$SYSTEM_REPO_DIR" checkout -f "$branch" >"$log_file" 2>&1; then
                REPO_SYNC_ERROR="gagal checkout branch $branch"; rc=1
            elif ! repo_sync_git -C "$SYSTEM_REPO_DIR" reset --hard "origin/$branch" >"$log_file" 2>&1; then
                REPO_SYNC_ERROR="gagal reset branch $branch"; rc=1
            elif ! repo_sync_git -C "$SYSTEM_REPO_DIR" clean -fd -e projects/00-container/gateway/opencode -e projects/00-container/xray/xray >"$log_file" 2>&1; then
                REPO_SYNC_ERROR="gagal membersihkan repo"; rc=1
            fi
        else
            if ! repo_sync_git -C "$SYSTEM_REPO_DIR" checkout "$branch" >"$log_file" 2>&1; then
                REPO_SYNC_ERROR="gagal checkout branch $branch"; rc=1
            elif ! repo_sync_git -C "$SYSTEM_REPO_DIR" pull --ff-only origin "$branch" >"$log_file" 2>&1; then
                REPO_SYNC_ERROR="gagal pull: $(tail -5 "$log_file" | tr '\n' ' ')"; rc=1
            fi
        fi
    fi

    if [ "$lock_acquired" = "1" ]; then rm -rf "$lockdir"; fi
    rm -f "$log_file"
    if [ "$rc" = "0" ]; then
        REPO_SYNC_HEAD="$(git -C "$SYSTEM_REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
    fi
    return "$rc"
}
