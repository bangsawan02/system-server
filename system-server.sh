#!/usr/bin/env bash
# ============================================================================
# System Server — Shell-only HTTP server (satu request per pemakaian)
# Dipanggil oleh entrypoint lewat socat:
#   socat TCP-LISTEN:${PORT},fork EXEC:/app/system-server.sh
# ============================================================================
set -uo pipefail

# --- Config -----------------------------------------------------------------
PORT="${PORT:-8000}"
HOST="${HOST:-0.0.0.0}"
WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"
TOKEN_FILE="${TOKEN_FILE:-/data/server-token}"
TOKEN="${SERVER_TOKEN:-}"
ALLOW_NO_AUTH="${ALLOW_NO_AUTH:-0}"
RUNTIME_AUTO_INSTALL="${RUNTIME_AUTO_INSTALL:-1}"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/data/toolchains}"
. /app/repo-sync.sh
MAX_BODY_MB="${MAX_BODY_MB:-64}"
MAX_OUTPUT_CHARS="${MAX_OUTPUT_CHARS:-200000}"

# --- Helpers ----------------------------------------------------------------
log() { printf '[system-server] %s\n' "$*" >&2; }
json_escape() { sed 's/\\/\\\\/g; s/"/\\"/g'; }
send_response() { local s="$1" ct="$2" b="$3"; local l; l="$(LC_ALL=C printf '%s' "$b" | wc -c | tr -d '[:space:]')"; printf 'HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %s\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Authorization, Content-Type, X-Access-Token\r\nAccess-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n\r\n%s' "$s" "$ct" "$l" "$b"; }
send_json() { send_response "$1" "application/json" "$2"; }
send_error() { local s="$1" m="$2"; m="${m//\\/\\\\}"; m="${m//\"/\\\"}"; send_json "$s" "{\"error\":\"$m\"}"; }

json_get() {
    local key="$1" default="${2:-}"
    [ -n "$BODY" ] || { printf '%s' "$default"; return; }
    jq -r "if .[$key] == null then \"${default//\"/\\\"}\" else .[$key] | tostring end" 2>/dev/null <<<"$BODY" | head -1
}

# --- Token ------------------------------------------------------------------
load_token() {
    [ -n "$TOKEN" ] && return 0
    [ "$ALLOW_NO_AUTH" = "1" ] && return 0
    if [ -f "$TOKEN_FILE" ]; then TOKEN="$(cat "$TOKEN_FILE")"; export SERVER_TOKEN="$TOKEN"; return 0; fi
    TOKEN="$(head -c 32 /dev/urandom 2>/dev/null | base64 | tr -d '\n=+/ ' | cut -c1-32)"
    [ -z "$TOKEN" ] && TOKEN="dev-token-$(date +%s)"
    echo "$TOKEN" > "$TOKEN_FILE" 2>/dev/null || true
    export SERVER_TOKEN="$TOKEN"
    log "SERVER_TOKEN dibuat: $TOKEN (simpan di $TOKEN_FILE)"
}
check_auth() { [ "$ALLOW_NO_AUTH" = "1" ] && return 0; local a="$1"; printf '%s' "$a" | grep -qi '^Bearer ' && a="$(printf '%s' "$a" | sed 's/^[Bb]earer //')"; [ "$a" = "$TOKEN" ]; }

# --- Runtime auto-install ---------------------------------------------------
runtime_installed() {
    case "$1" in python|python3) command -v python3 >/dev/null;; pip) command -v pip3 >/dev/null || command -v pip >/dev/null;; node) command -v node >/dev/null;; go) command -v go >/dev/null;; rust|cargo) command -v cargo >/dev/null;; *) command -v "$1" >/dev/null;; esac
}
ensure_runtime() {
    [ "$RUNTIME_AUTO_INSTALL" = "1" ] || return 1
    runtime_installed "$1" && return 0
    case "$1" in
        python|python3) log "Install Python..."; apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq python3 python3-pip >/dev/null 2>&1 && runtime_installed python;;
        pip) log "Install pip..."; apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq python3-pip >/dev/null 2>&1 || python3 -m ensurepip --upgrade >/dev/null 2>&1 && runtime_installed pip;;
        node) local m="${NODE_VERSION:-22}"; m="${m%%.*}"; local a; a="$(uname -m)"; [ "$a" = "x86_64" ] && a="x64" || a="arm64"
            local vs; vs="$(curl -fsSL --retry 3 "https://nodejs.org/dist/latest-v${m}/SHASUMS256.txt" 2>/dev/null | grep "linux-${a}.tar.xz" | head -1 | sed -E 's/.*node-(v[0-9]+\.[0-9]+\.[0-9]+)-linux.*/\1/')"
            [ -z "$vs" ] && { log "gagal menentukan versi Node latest-v$m"; return 1; }
            local d="$TOOLCHAIN_DIR/node/$vs"; mkdir -p "$d"; [ -f "$d/bin/node" ] && { export PATH="$d/bin:$PATH"; return 0; }
            log "Download Node $vs..."; curl -fsSL --retry 3 "https://nodejs.org/dist/${vs}/node-${vs}-linux-${a}.tar.xz" -o "$TOOLCHAIN_DIR/node.tar.xz" && tar -xJf "$TOOLCHAIN_DIR/node.tar.xz" -C "$d" --strip-components=1 2>/dev/null && rm -f "$TOOLCHAIN_DIR/node.tar.xz" && export PATH="$d/bin:$PATH" && runtime_installed node;;
        go) local a; a="$(uname -m)"; [ "$a" = "x86_64" ] && a="amd64" || a="arm64"
            local w="${GO_VERSION:-1.23}" gv
            case "$w" in *.*.*) gv="go$w";; *) gv="$(curl -fsSL --retry 3 "https://go.dev/VERSION?m=text" 2>/dev/null | head -1)"; [ -z "$gv" ] && gv="go$w";; esac
            local d="$TOOLCHAIN_DIR/go/$gv"; mkdir -p "$d"; [ -f "$d/go/bin/go" ] && { export PATH="$d/go/bin:$PATH"; return 0; }
            log "Download Go $gv..."; curl -fsSL --retry 3 "https://go.dev/dl/${gv}.linux-${a}.tar.gz" -o "$TOOLCHAIN_DIR/go.tar.gz" && tar -xzf "$TOOLCHAIN_DIR/go.tar.gz" -C "$d" 2>/dev/null && rm -f "$TOOLCHAIN_DIR/go.tar.gz" && export PATH="$d/go/bin:$PATH" && runtime_installed go;;
        rust|cargo) local d="$TOOLCHAIN_DIR/rust"; mkdir -p "$d"; [ -f "$d/bin/cargo" ] && { export PATH="$d/bin:$PATH"; return 0; }; log "Download Rust..."; curl -fsSL --retry 3 https://sh.rustup.rs -o "$TOOLCHAIN_DIR/rustup-init" && chmod +x "$TOOLCHAIN_DIR/rustup-init" && CARGO_HOME="$d/cargo" RUSTUP_HOME="$d/rustup" PATH="$d/bin:$PATH" "$TOOLCHAIN_DIR/rustup-init" -y --default-toolchain stable --profile minimal >/dev/null 2>&1 && rm -f "$TOOLCHAIN_DIR/rustup-init" && export PATH="$d/bin:$PATH" && runtime_installed cargo;;
    esac
}

# --- Read HTTP request ------------------------------------------------------
METHOD=""; REQ_PATH=""; QUERY=""; HEADERS=""; BODY=""
read_request() {
    local h="" line
    while IFS= read -r line; do line="${line%$'\r'}"; [ -z "$line" ] && break; h+="$line"$'\n'; done
    local cl; cl="$(printf '%s' "$h" | grep -i '^Content-Length:' | head -1 | sed 's/^[^0-9]*//' | tr -d ' ')"
    case "$cl" in ''|*[!0-9]*) cl=0;; esac
    if [ -n "$cl" ] && [ "$cl" -gt 0 ]; then
        local max=$((MAX_BODY_MB * 1024 * 1024))
        [ "$cl" -gt "$max" ] && { send_error 413 "body melebihi batas ${MAX_BODY_MB} MB"; exit 0; }
        head -c "$cl" > "/tmp/req_body_$$"; BODY="$(cat "/tmp/req_body_$$")"; rm -f "/tmp/req_body_$$"
    fi
    local fl; fl="$(printf '%s' "$h" | head -1)"
    METHOD="$(printf '%s' "$fl" | awk '{print $1}')"
    REQ_PATH="$(printf '%s' "$fl" | awk '{print $2}')"
    HEADERS="$h"
    case "$REQ_PATH" in *\?*) QUERY="${REQ_PATH#*\?}"; REQ_PATH="${REQ_PATH%\?*}";; *) QUERY="";; esac
    [ "${#REQ_PATH}" -gt 1 ] && REQ_PATH="${REQ_PATH%/}"
}
get_query_val() { printf '%s' "$QUERY" | sed 's/&/\n/g' | grep "^$1=" | head -1 | sed "s/^$1=//" | sed 's/%20/ /g; s/%2F/\//g'; }
get_header_val() { printf '%s' "$HEADERS" | grep -i "^$1:" | head -1 | sed 's/^[^:]*: *//' | tr -d '\r'; }
get_auth_token() {
    local a xat qt
    a="$(get_header_val 'Authorization')"
    printf '%s' "$a" | grep -qi '^Bearer ' && { printf '%s' "$a" | sed 's/^[Bb]earer //'; return; }
    xat="$(get_header_val 'X-Access-Token')"; [ -n "$xat" ] && { printf '%s' "$xat"; return; }
    qt="$(get_query_val 'access_token')"; [ -n "$qt" ] && { printf '%s' "$qt"; return; }
    qt="$(get_query_val 'token')"; [ -n "$qt" ] && printf '%s' "$qt"
}

# --- Run command ------------------------------------------------------------
run_cmd() {
    local cmd="$1" cwd="${2:-$WORKSPACE_DIR}" timeout="${3:-120}"
    case "$timeout" in ''|*[!0-9]*) timeout=120;; esac
    [ "$timeout" -gt 3600 ] && timeout=3600; [ "$timeout" -lt 1 ] && timeout=1
    local out code=0 out_file="/tmp/run_out_$$"
    if [ -d "$cwd" ]; then
        (cd "$cwd" 2>/dev/null && timeout "$timeout" bash -c "$cmd") >"$out_file" 2>&1
        code=$?
    else
        timeout "$timeout" bash -c "$cmd" >"$out_file" 2>&1
        code=$?
    fi
    out="$(cat "$out_file")"; rm -f "$out_file"
    out="${out//\\/\\\\}"; out="${out//\"/\\\"}"; out="${out//$'\n'/\\n}"
    printf '{"command":"%s","cwd":"%s","exit_code":%d,"timeout_sec":%d,"stdout":"%s"}' "$(printf '%s' "$cmd" | json_escape)" "$(printf '%s' "$cwd" | json_escape)" "$code" "$timeout" "$(printf '%s' "$out" | json_escape)"
}

# --- File helpers -----------------------------------------------------------
resolve_path() { local r="$1"; [ -z "$r" ] && r="$WORKSPACE_DIR"; case "$r" in /*) ;; *) r="$WORKSPACE_DIR/$r";; esac; printf '%s' "$r"; }
canonical_path() {
    local p="$1" d
    if [ -e "$p" ]; then readlink -f "$p" 2>/dev/null || printf '%s' "$p"
    else d="$(readlink -f "$(dirname "$p")" 2>/dev/null || printf '%s' "$(dirname "$p")")"; printf '%s/%s' "$d" "$(basename "$p")"; fi
}
is_allowed_root() {
    local p; p="$(canonical_path "$1")"
    [ -z "${ALLOWED_ROOTS:-}" ] && return 0
    local r
    for r in $(printf '%s' "$ALLOWED_ROOTS" | sed 's/,/ /g'); do
        r="$(canonical_path "$r")"
        case "$p" in "$r"|"$r"/*) return 0;; esac
    done
    return 1
}
stat_info() { local p="$1" t="other" s m mod n; [ -d "$p" ] && t="directory"; [ -f "$p" ] && t="file"; [ -L "$p" ] && t="symlink"; s="$(stat -c %s "$p" 2>/dev/null || echo 0)"; m="$(stat -c %a "$p" 2>/dev/null || echo 0)"; mod="$(stat -c %Y "$p" 2>/dev/null || echo 0)"; n="$(basename "$p")"; printf '{"path":"%s","name":"%s","type":"%s","size":%s,"mode":"%s","modified":%s}' "$(printf '%s' "$p" | json_escape)" "$(printf '%s' "$n" | json_escape)" "$t" "$s" "$m" "$mod"; }

# --- Repo sync --------------------------------------------------------------
repo_sync() {
    local b="${1:-$SYSTEM_REPO_BRANCH}" f="${2:-0}" r
    git check-ref-format --branch "$b" >/dev/null 2>&1 || { send_error 400 "branch tidak valid"; exit 0; }
    repo_sync_repository "$b" "$f" || { send_error 502 "$REPO_SYNC_ERROR"; exit 0; }
    r="$(jq -cn --arg repo_dir "$SYSTEM_REPO_DIR" --arg branch "$b" --arg head "$REPO_SYNC_HEAD" --arg remote_url "$SYSTEM_REPO_URL" \
        '{success:true,mode:"sync",repo_dir:$repo_dir,branch:$branch,head:$head,remote_url:$remote_url}')"
    send_json 200 "$r"
}

# --- Detect project ---------------------------------------------------------
detect_project() {
    local d="$1" t=""
    [ -f "$d/package.json" ] && t="node"
    [ -f "$d/requirements.txt" ] || [ -f "$d/pyproject.toml" ] || ls "$d"/*.py >/dev/null 2>&1 && { [ -n "$t" ] && t="${t},python" || t="python"; }
    [ -f "$d/go.mod" ] && { [ -n "$t" ] && t="${t},go" || t="go"; }
    [ -f "$d/Cargo.toml" ] && { [ -n "$t" ] && t="${t},rust" || t="rust"; }
    [ -f "$d/Dockerfile" ] && { [ -n "$t" ] && t="${t},docker" || t="docker"; }
    ls "$d"/docker-compose*.yml >/dev/null 2>&1 && { [ -n "$t" ] && t="${t},docker" || t="docker"; }
    ls "$d"/*.sh >/dev/null 2>&1 && { [ -n "$t" ] && t="${t},shell" || t="shell"; }
    [ -z "$t" ] && return 1; printf '%s' "$t"
}
find_entry() { local d="$1" l="$2"; case "$l" in python) for f in main.py app.py server.py run.py gateway.py bot.py; do [ -f "$d/$f" ] && { printf '%s' "$f"; return 0; } done; for f in "$d"/*.py; do [ -f "$f" ] && { printf '%s' "$(basename "$f")"; return 0; }; done;; node) for f in server.js index.js app.js main.js; do [ -f "$d/$f" ] && { printf '%s' "$f"; return 0; }; done;; esac; return 1; }

resolve_project_command() {
    local d="$1" entry script
    PROJECT_RUN_COMMAND=""
    if [ -f "$d/package.json" ]; then
        ensure_runtime node || return 1
        PROJECT_RUN_COMMAND="npm install --no-audit --no-fund && npm start"
    elif [ -f "$d/requirements.txt" ] || [ -f "$d/pyproject.toml" ] || ls "$d"/*.py >/dev/null 2>&1; then
        ensure_runtime python || return 1
        entry="$(find_entry "$d" python)" || entry=""
        [ -n "$entry" ] || { log "entry Python tidak ditemukan di $d"; return 1; }
        printf -v entry '%q' "$entry"
        if [ -f "$d/requirements.txt" ]; then
            PROJECT_RUN_COMMAND="python3 -m venv .venv && .venv/bin/python -m pip install --disable-pip-version-check -r requirements.txt && .venv/bin/python $entry"
        else
            PROJECT_RUN_COMMAND="python3 $entry"
        fi
    elif [ -f "$d/go.mod" ]; then
        ensure_runtime go || return 1
        PROJECT_RUN_COMMAND="go run ."
    elif [ -f "$d/Cargo.toml" ]; then
        ensure_runtime rust || return 1
        PROJECT_RUN_COMMAND="cargo run"
    else
        script="$(find "$d" -maxdepth 1 -type f -name '*.sh' -print | sort | head -1)"
        [ -n "$script" ] || return 1
        printf -v script '%q' "$(basename "$script")"
        PROJECT_RUN_COMMAND="bash $script"
    fi
}

start_project_background() {
    local project="$1" dir="$2"
    local key; key="$(printf '%s' "$project" | tr '/' '-')"
    PROJECT_LOG="$SYSTEM_REPO_DIR/.system-server/logs/$key.log"
    mkdir -p "$SYSTEM_REPO_DIR/.system-server/logs" "$SYSTEM_REPO_DIR/.system-server/pids" || return 1
    nohup bash -c 'cd "$1" && exec bash -c "$2"' _ "$dir" "$PROJECT_RUN_COMMAND" \
        > "$PROJECT_LOG" 2>&1 </dev/null &
    PROJECT_PID=$!
    printf '%s\n' "$PROJECT_PID" > "$SYSTEM_REPO_DIR/.system-server/pids/$key.pid"
}

auto_run_projects() {
    local d project types
    [ -d "$SYSTEM_REPO_DIR" ] || { log "repo belum tersedia; project tidak dijalankan"; return 0; }
    for d in "$SYSTEM_REPO_DIR"/*/ "$SYSTEM_REPO_DIR"/*/*/; do
        [ -d "$d" ] || continue
        types="$(detect_project "$d")" || continue
        project="${d#"$SYSTEM_REPO_DIR"/}"; project="${project%/}"
        if ! resolve_project_command "$d"; then
            log "project dilewati (tidak dapat dijalankan): $project"
            continue
        fi
        if start_project_background "$project" "$d"; then
            log "project berjalan: $project (pid $PROJECT_PID)"
        else
            log "gagal menjalankan project: $project" >&2
        fi
    done
}

# --- Main handler -----------------------------------------------------------
handle() {
    load_token
    local at; at="$(get_auth_token)"
    if [ "$REQ_PATH" != "/healthz" ] && [ "$REQ_PATH" != "/health" ]; then
        check_auth "$at" || { send_error 401 "token tidak valid / tidak diberikan"; exit 0; }
    fi

    case "$METHOD" in
        OPTIONS) send_response 204 "text/plain" "";;
        GET)
            case "$REQ_PATH" in
                /healthz|/health) send_json 200 '{"status":"ok","name":"system-server","version":"shell-1.0.0"}';;
                /) send_json 200 '{"name":"system-server","version":"shell-1.0.0","auth_required":true,"endpoints":["GET /healthz","POST /exec","POST /run","GET /files/list","GET /files/read","POST /files/write","GET /repo/status","POST /repo/sync","GET /repo/projects","POST /repo/run"]}';;
                /info)
                    local rt="{"; local first=1 n
                    for n in python node go rust pip; do runtime_installed "$n" && { [ $first -eq 1 ] && first=0 || rt="${rt},"; rt="${rt}\"$n\":true"; }; done
                    rt="${rt}}"; send_json 200 "{\"name\":\"system-server\",\"version\":\"shell-1.0.0\",\"port\":$PORT,\"workspace_dir\":\"$(printf '%s' "$WORKSPACE_DIR" | json_escape)\",\"toolchain_dir\":\"$(printf '%s' "$TOOLCHAIN_DIR" | json_escape)\",\"runtimes\":$rt}";;
                /tools)
                    local tl="{"; local first=1 n
                    for n in python3 node go cargo gcc make curl wget git ssh docker docker-compose; do command -v "$n" >/dev/null 2>&1 && { [ $first -eq 1 ] && first=0 || tl="${tl},"; tl="${tl}\"$n\":true"; }; done
                    tl="${tl}}"; send_json 200 "{\"tools\":$tl}";;
                /files/list)
                    local t; t="$(resolve_path "$(get_query_val 'path')")"
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ ! -e "$t" ] && { send_error 404 "path tidak ditemukan"; exit 0; }
                    [ -f "$t" ] && { send_json 200 "$(stat_info "$t")"; exit 0; }
                    local entries="[]" n f s
                    while IFS= read -r n; do
                        [ -n "$n" ] || continue
                        f="$t/$n"; [ -d "$f" ] && s="directory" || s="file"
                        entries="$(jq -cn --argjson arr "$entries" --arg name "$n" --arg type "$s" '$arr + [{name:$name,type:$type}]')"
                    done < <(ls -1A "$t" 2>/dev/null | sort)
                    local r; r="$(jq -cn --arg path "$t" --argjson entries "$entries" '{path:$path,entries:$entries}')"
                    send_json 200 "$r";;
                /files/read)
                    local t e; t="$(resolve_path "$(get_query_val 'path')")"; e="$(get_query_val 'encoding')"; [ -z "$e" ] && e="text"
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ -f "$t" ] || { send_error 400 "bukan file"; exit 0; }
                    if [ "$e" = "base64" ]; then local c; c="$(base64 -w0 "$t")"; send_json 200 "{\"path\":\"$(printf '%s' "$t" | json_escape)\",\"encoding\":\"base64\",\"content\":\"$c\"}"; else local c; c="$(cat "$t")"; c="${c//\\/\\\\}"; c="${c//\"/\\\"}"; c="${c//$'\n'/\\n}"; send_json 200 "{\"path\":\"$(printf '%s' "$t" | json_escape)\",\"encoding\":\"text\",\"content\":\"$c\"}"; fi;;
                /repo/status)
                    if [ -d "$SYSTEM_REPO_DIR/.git" ]; then
                        local h r d; h="$(git -C "$SYSTEM_REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"; r="$SYSTEM_REPO_URL"; d="false"; git -C "$SYSTEM_REPO_DIR" status --porcelain 2>/dev/null | grep -q . && d="true"
                        send_json 200 "{\"exists\":true,\"is_git\":true,\"repo_dir\":\"$(printf '%s' "$SYSTEM_REPO_DIR" | json_escape)\",\"branch\":\"$(printf '%s' "$SYSTEM_REPO_BRANCH" | json_escape)\",\"head\":\"$h\",\"remote_url\":\"$(printf '%s' "$r" | json_escape)\",\"dirty\":$d}"
                    else send_json 200 "{\"exists\":false,\"is_git\":false,\"repo_dir\":\"$(printf '%s' "$SYSTEM_REPO_DIR" | json_escape)\"}"; fi;;
                /repo/projects)
                    if [ ! -d "$SYSTEM_REPO_DIR" ]; then send_json 200 '{"repo_dir":"","count":0,"projects":[]}'; exit 0; fi
                    local projects="[]" d e t r
                    for d in "$SYSTEM_REPO_DIR" "$SYSTEM_REPO_DIR"/*/ "$SYSTEM_REPO_DIR"/*/*/; do
                        [ -d "$d" ] || continue
                        e="$(basename "$d")"; [ "$e" = ".git" ] && continue
                        t="$(detect_project "$d")" || continue
                        r="$(printf '%s' "$d" | sed "s|^$SYSTEM_REPO_DIR/||")"; [ "$r" = "$d" ] && r="."
                        [ "$r" != "." ] && r="${r%/}"
                        projects="$(jq -cn --argjson arr "$projects" --arg name "$e" --arg relative_path "$r" --arg types "$t" '$arr + [{name:$name,relative_path:$relative_path,types:$types}]')"
                    done
                    local count r; count="$(jq -r 'length' <<<"$projects")"
                    r="$(jq -cn --arg repo_dir "$SYSTEM_REPO_DIR" --argjson count "$count" --argjson projects "$projects" '{repo_dir:$repo_dir,count:$count,projects:$projects}')"
                    send_json 200 "$r";;
                /repo/logs)
                    local pr li lp c; pr="$(get_query_val 'project')"; li="$(get_query_val 'lines')"; [ -z "$li" ] && li=200; lp="$SYSTEM_REPO_DIR/.system-server/logs/$(printf '%s' "$pr" | tr '/' '-').log"
                    case "$li" in ''|*[!0-9]*) li=200;; esac
                    case "$pr" in ""|/*|..|../*|*/../*|*/..) send_error 400 "project tidak valid"; exit 0;; esac
                    [ -f "$lp" ] || { send_error 404 "log tidak ditemukan"; exit 0; }
                    c="$(tail -n "$li" "$lp")"
                    local r; r="$(jq -cn --arg project "$pr" --arg content "$c" '{project:$project,content:$content}')"
                    send_json 200 "$r";;
                *) send_error 404 "route tidak ditemukan: $METHOD $REQ_PATH";;
            esac;;
        POST)
            case "$REQ_PATH" in
                /exec)
                    local c w ti
                    c="$(json_get '"command"' "")"; [ -z "$c" ] && c="$(json_get '"cmd"' "")"
                    w="$(json_get '"cwd"' "$WORKSPACE_DIR")"; [ -z "$w" ] && w="$WORKSPACE_DIR"
                    ti="$(json_get '"timeout"' "120")"
                    case "$ti" in ''|*[!0-9]*) send_error 400 "timeout harus berupa angka"; exit 0;; esac
                    local r; r="$(run_cmd "$c" "$w" "$ti")"; send_json 200 "$r";;
                /run)
                    local l c w ti
                    l="$(json_get '"language"' "python")"
                    c="$(jq -r '.code // ""' <<<"$BODY" 2>/dev/null)"
                    w="$(json_get '"cwd"' "$WORKSPACE_DIR")"; [ -z "$w" ] && w="$WORKSPACE_DIR"
                    ti="$(json_get '"timeout"' "120")"
                    case "$ti" in ''|*[!0-9]*) send_error 400 "timeout harus berupa angka"; exit 0;; esac
                    ensure_runtime "$l"
                    local tf="/tmp/run_$$.${l}"; printf '%s' "$c" > "$tf"
                    local r
                    case "$l" in python|python3) r="$(run_cmd "python3 $tf" "$w" "$ti")";; node) ensure_runtime node; r="$(run_cmd "node $tf" "$w" "$ti")";; bash|sh|shell) r="$(run_cmd "bash $tf" "$w" "$ti")";; *) send_error 400 "language tidak didukung: $l"; rm -f "$tf"; exit 0;; esac
                    rm -f "$tf"; send_json 200 "$r";;
                /files/write)
                    local t c e a
                    t="$(json_get '"path"' "")"; c="$(jq -r '.content // ""' <<<"$BODY" 2>/dev/null)"
                    e="$(json_get '"encoding"' "text")"; [ -z "$e" ] && e="text"
                    a="$(json_get '"append"' "false")"; t="$(resolve_path "$t")"
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    mkdir -p "$(dirname "$t")"
                    if [ "$e" = "base64" ]; then printf '%s' "$c" | base64 -d > "$t" 2>/dev/null || { send_error 400 "base64 invalid"; exit 0; }; else [ "$a" = "true" ] && printf '%s' "$c" >> "$t" || printf '%s' "$c" > "$t"; fi
                    local s; s="$(stat -c %s "$t" 2>/dev/null || echo 0)"; send_json 200 "{\"written\":\"$(printf '%s' "$t" | json_escape)\",\"size\":$s}";;
                /files/upload)
                    local t; t="$(resolve_path "$(get_query_val 'path')")"; [ -z "$t" ] && t="$(resolve_path "$(get_query_val 'dest')")"; is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    mkdir -p "$(dirname "$t")"; cat > "$t"; local s; s="$(stat -c %s "$t" 2>/dev/null || echo 0)"; send_json 200 "{\"written\":\"$(printf '%s' "$t" | json_escape)\",\"size\":$s}";;
                /files/mkdir)
                    local t; t="$(resolve_path "$(json_get '"path"' "")")"; is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    mkdir -p "$t"; send_json 200 "$(stat_info "$t")";;
                /files/delete)
                    local t r; t="$(resolve_path "$(json_get '"path"' "")")"; r="$(json_get '"recursive"' "false")"; [ -z "$r" ] && r="false"; is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ -d "$t" ] && [ "$r" != "true" ] && { send_error 400 "direktori, gunakan recursive:true"; exit 0; }
                    rm -rf "$t"; send_json 200 "{\"deleted\":\"$(printf '%s' "$t" | json_escape)\"}";;
                /repo/sync)
                    local b f; b="$(json_get '"branch"' "$SYSTEM_REPO_BRANCH")"; f="$(json_get '"force"' "false")"; [ "$f" = "true" ] && f="1" || f="0"; repo_sync "$b" "$f";;
                /repo/run)
                    local p c m ti id
                    p="$(json_get '"project"' "")"; [ -z "$p" ] && { send_error 400 "field 'project' wajib diisi"; exit 0; }
                    c="$(json_get '"command"' "")"
                    m="$(json_get '"mode"' "auto")"
                    ti="$(json_get '"timeout"' "120")"
                    case "$ti" in ''|*[!0-9]*) send_error 400 "timeout harus berupa angka"; exit 0;; esac
                    case "$p" in ""|/*|..|../*|*/../*|*/..) send_error 400 "project tidak valid"; exit 0;; esac
                    local pd; pd="$(canonical_path "$SYSTEM_REPO_DIR/$p")"
                    case "$pd" in "$SYSTEM_REPO_DIR"|"$SYSTEM_REPO_DIR"/*) ;; *) send_error 400 "project di luar repo"; exit 0;; esac
                    [ -d "$pd" ] || { send_error 404 "project tidak ditemukan: $p"; exit 0; }
                    if [ -n "$c" ]; then
                        local r; r="$(run_cmd "$c" "$pd" "$ti")"
                        r="$(jq -cn --argjson r "$r" --arg mode foreground --arg project "$p" '$r + {mode:$mode,project:$project}')"
                        send_json 200 "$r"; exit 0
                    fi
                    resolve_project_command "$pd" || { send_error 400 "tidak ada perintah jalan untuk project ini"; exit 0; }
                    if [ "$m" = "background" ] || [ "$m" = "auto" ]; then
                        start_project_background "$p" "$pd" || { send_error 500 "gagal menjalankan project"; exit 0; }
                        local r; r="$(jq -cn --arg project "$p" --arg pid "$PROJECT_PID" --arg log_path "$PROJECT_LOG" --arg command "$PROJECT_RUN_COMMAND" \
                            '{mode:"background",project:$project,pid:($pid|tonumber),log_path:$log_path,command:$command}')"
                        send_json 200 "$r"
                    else
                        local r; r="$(run_cmd "$PROJECT_RUN_COMMAND" "$pd" "$ti")"
                        r="$(jq -cn --argjson r "$r" --arg mode foreground --arg project "$p" '$r + {mode:$mode,project:$project}')"
                        send_json 200 "$r"
                    fi;;
                /repo/stop)
                    local pid project pf
                    pid="$(json_get '"pid"' "")"
                    project="$(json_get '"project"' "")"
                    if [ -z "$pid" ] && [ -n "$project" ]; then
                        case "$project" in ""|/*|..|../*|*/../*|*/..) send_error 400 "project tidak valid"; exit 0;; esac
                        pf="$SYSTEM_REPO_DIR/.system-server/pids/$(printf '%s' "$project" | tr '/' '-').pid"
                        [ -f "$pf" ] && pid="$(cat "$pf")"
                    fi
                    case "$pid" in ''|*[!0-9]*) send_error 404 "PID/project tidak ditemukan"; exit 0;; esac
                    kill "$pid" 2>/dev/null || true
                    sleep 1
                    kill -9 "$pid" 2>/dev/null || true
                    [ -n "$project" ] && rm -f "$SYSTEM_REPO_DIR/.system-server/pids/$(printf '%s' "$project" | tr '/' '-').pid"
                    send_json 200 "{\"stopped\":true}";;
                *) send_error 404 "route tidak ditemukan: $METHOD $REQ_PATH";;
            esac;;
        *) send_error 405 "metode tidak didukung: $METHOD";;
    esac
    exit 0
}

if [ "${1:-}" = "--auto-run-projects" ]; then
    auto_run_projects
else
    read_request
    handle
fi
