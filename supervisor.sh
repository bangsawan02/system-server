#!/usr/bin/env bash
# ============================================================================
# System Server — Shell-only HTTP server (satu request per pemakaian)
# Dipanggil oleh entrypoint lewat socat:
#   socat TCP-LISTEN:${PORT},fork EXEC:/app/supervisor.sh
# Mode lain: --auto-run-projects (entrypoint memanggilnya untuk menjalankan
# project hasil sync; pengelolaan pid/log project juga lewat handler HTTP di file ini).
# ============================================================================
set -uo pipefail

# --- Config -----------------------------------------------------------------
PORT="${PORT:-8000}"
HOST="${HOST:-0.0.0.0}"
WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"
TOKEN_FILE="${TOKEN_FILE:-/data/server-token}"
TOKEN="${SERVER_TOKEN:-}"
ALLOW_NO_AUTH="${ALLOW_NO_AUTH:-0}"
# Cakupan login gate: "dashboard" = hanya rute "/" yang butuh sesi/token
# (route API lain bebas), "all" = semua route butuh token seperti sebelumnya.
AUTH_SCOPE="${AUTH_SCOPE:-dashboard}"
case "$AUTH_SCOPE" in all|dashboard) ;; *) AUTH_SCOPE=dashboard;; esac
RUNTIME_AUTO_INSTALL="${RUNTIME_AUTO_INSTALL:-1}"
ALLOW_PACKAGE_INSTALL="${ALLOW_PACKAGE_INSTALL:-1}"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/data/toolchains}"
. /app/repo-sync.sh
MAX_BODY_MB="${MAX_BODY_MB:-64}"
MAX_OUTPUT_CHARS="${MAX_OUTPUT_CHARS:-200000}"
case "$PORT" in ''|*[!0-9]*) PORT=8000;; esac
case "$MAX_BODY_MB" in ''|*[!0-9]*) MAX_BODY_MB=64;; esac
case "$MAX_OUTPUT_CHARS" in ''|*[!0-9]*) MAX_OUTPUT_CHARS=200000;; esac

# Toolchain cache di /data/toolchains persisten lintas cold restart: taruh
# bin yang sudah terunduh di depan PATH agar node/go langsung ditemukan
# oleh /exec dan custom command tanpa unduhan ulang (image ramping tidak
# lagi membakar Node.js).
_nmaj="${NODE_VERSION:-22}"; _nmaj="${_nmaj%%.*}"
for _tc in "$TOOLCHAIN_DIR"/node/v"${_nmaj}".*/bin "$TOOLCHAIN_DIR"/node/*/bin; do
    if [ -x "$_tc/node" ]; then PATH="$_tc:$PATH"; break; fi
done
for _tc in "$TOOLCHAIN_DIR"/go/*/go/bin; do
    if [ -x "$_tc/go" ]; then PATH="$_tc:$PATH"; break; fi
done
export PATH

# --- Helpers ----------------------------------------------------------------
log() { printf '[system-server] %s\n' "$*" >&2; }
json_escape() { jq -Rsn -r '[inputs] | join("") | @json' | sed 's/^"//; s/"$//'; }
send_response() { local s="$1" ct="$2" b="$3"; local l; l="$(LC_ALL=C printf '%s' "$b" | wc -c | tr -d '[:space:]')"; printf 'HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %s\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Authorization, Content-Type, X-Access-Token\r\nAccess-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n\r\n%s' "$s" "$ct" "$l" "$b"; }
send_json() { send_response "$1" "application/json" "$2"; }
send_error() { local s="$1" m="$2" r; r="$(jq -cn --arg e "$m" '{error:$e}' 2>/dev/null)"; [ -n "$r" ] || r='{"error":"error"}'; send_json "$s" "$r"; }
send_redirect() { local loc="$1" sc="${2:-}" sc2="${3:-}" extra=""; [ -n "$sc" ] && extra="Set-Cookie: $sc\r\n"; [ -n "$sc2" ] && extra="${extra}Set-Cookie: $sc2\r\n"; printf 'HTTP/1.1 302 Found\r\nLocation: %s\r\n%bContent-Length: 0\r\n\r\n' "$loc" "$extra"; }
login_page() { # status pesan-error?
    local status="${1:-200}" msg="${2:-}" html
    html="$(cat <<'HTMLEOF'
<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>System Server — Login</title>
<style>
body{font-family:sans-serif;padding:2rem 1rem;max-width:420px;margin:0 auto}
input{padding:0.45rem;border:1px solid #ccc;border-radius:4px;width:100%;box-sizing:border-box;font-size:1rem}
button{padding:0.5rem 1.1rem;margin-top:0.7rem;font-size:1rem;cursor:pointer;background:#2563eb;color:#fff;border:none;border-radius:4px}
.err{color:#b91c1c}
</style>
</head>
<body>
<h1>System Server</h1>
LOGIN_ERROR_PLACEHOLDER
<form method="post" action="/login">
<label>Password / SERVER_TOKEN<br>
<input type="password" name="password" required autofocus>
</label><br>
<button type="submit">Masuk</button>
</form>
</body>
</html>
HTMLEOF
)"
    if [ -n "$msg" ]; then
        html="${html//LOGIN_ERROR_PLACEHOLDER/<p class=\"err\">$msg<\/p>}"
    else
        html="${html//LOGIN_ERROR_PLACEHOLDER/}"
    fi
    send_response "$status" "text/html" "$html"
}

percent_decode() {
    local s="${1:-}" out="" i c hex ch
    local LC_ALL=C
    for ((i = 0; i < ${#s}; i++)); do
        c="${s:i:1}"
        if [ "$c" = "%" ] && [ $((i + 2)) -lt ${#s} ]; then
            hex="${s:i+1:2}"
            case "$hex" in
                [0-9A-Fa-f][0-9A-Fa-f])
                    printf -v ch '%b' "\\x$hex"
                    out+="$ch"
                    i=$((i + 2))
                    continue
                    ;;
            esac
        fi
        out+="$c"
    done
    printf '%s' "$out"
}

json_get() {
    local key="${1//\"/}" default="${2:-}" out
    [ -n "$BODY" ] || { printf '%s' "$default"; return; }
    out="$(jq -r --arg k "$key" --arg d "$default" 'if .[$k] == null then $d else .[$k] | tostring end' 2>/dev/null <<<"$BODY")" || out="$default"
    printf '%s' "$out"
}

# --- Token ------------------------------------------------------------------
ct_equal() {
    local a="$1" b="$2" i diff=0 max=0 ca cb
    local al=${#a} bl=${#b}
    max=$al; [ "$bl" -gt "$max" ] && max=$bl
    for ((i = 0; i < max; i++)); do
        ca=0; cb=0
        [ "$i" -lt "$al" ] && printf -v ca '%d' "'${a:i:1}"
        [ "$i" -lt "$bl" ] && printf -v cb '%d' "'${b:i:1}"
        diff=$((diff | (ca ^ cb)))
    done
    [ "$diff" -eq 0 ]
}
strip_bearer() {
    local v="$1"
    if [[ "$v" =~ ^[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+ ]]; then
        v="${v#"${BASH_REMATCH[0]}"}"
    fi
    printf '%s' "$v"
}
load_token() {
    [ -n "$TOKEN" ] && return 0
    [ "$ALLOW_NO_AUTH" = "1" ] && return 0
    if [ -f "$TOKEN_FILE" ]; then
        TOKEN="$(cat "$TOKEN_FILE" 2>/dev/null | tr -d '[:space:]')"
        [ -n "$TOKEN" ] && { export SERVER_TOKEN="$TOKEN"; return 0; }
    fi
    TOKEN="$(head -c 32 /dev/urandom 2>/dev/null | base64 | tr -d '\n=+/ ' | cut -c1-32)"
    [ -n "$TOKEN" ] || return 1
    echo "$TOKEN" > "$TOKEN_FILE" 2>/dev/null || true
    export SERVER_TOKEN="$TOKEN"
    log "SERVER_TOKEN dibuat otomatis (tersimpan di $TOKEN_FILE)"
}
session_token() {
    # Nilai cookie sesi login dashboard: sha256("system-server-session:v1:"+TOKEN).
    # Bukan token itu sendiri, dan ikut berganti bila TOKEN berganti.
    printf 'system-server-session:v1:%s' "$TOKEN" | sha256sum | awk '{print $1}'
}
check_auth() {
    [ "$ALLOW_NO_AUTH" = "1" ] && return 0
    [ -n "$TOKEN" ] || return 1
    local a; a="$(strip_bearer "$1")"
    [ -n "$a" ] || return 1
    ct_equal "$a" "$TOKEN" && return 0
    ct_equal "$a" "$(session_token)"
}

# --- Runtime auto-install ---------------------------------------------------
runtime_installed() {
    case "$1" in python|python3) command -v python3 >/dev/null;; pip) command -v pip3 >/dev/null || command -v pip >/dev/null;; node) command -v node >/dev/null;; go) command -v go >/dev/null;; *) command -v "$1" >/dev/null;; esac
}
python_venv_ok() {
    # Image ramping hanya membawa python3 dasar; venv+ensurepip (paket
    # python3-venv) dipasang on-demand oleh ensure_runtime bila kurang.
    python3 -c 'import venv, ensurepip' >/dev/null 2>&1
}
ensure_runtime() {
    local m a vs d cur w gv tmpf
    case "$1" in
        python|python3)
            # $2 = "venv" hanya bila pemanggil benar-benar membuat .venv
            # (resolve project Python); /run & custom command cukup interpreter.
            if [ "${2:-}" = "venv" ]; then
                runtime_installed python && python_venv_ok && return 0
            else
                runtime_installed python && return 0
            fi
            [ "$RUNTIME_AUTO_INSTALL" = "1" ] || return 1
            [ "$ALLOW_PACKAGE_INSTALL" = "1" ] || return 1
            log "Install Python + venv/pip (on-demand)..."; apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq python3 python3-pip python3-venv >/dev/null 2>&1 && runtime_installed python && { [ "${2:-}" != "venv" ] || python_venv_ok; };;
        pip)
            runtime_installed pip && return 0
            [ "$RUNTIME_AUTO_INSTALL" = "1" ] || return 1
            [ "$ALLOW_PACKAGE_INSTALL" = "1" ] || return 1
            log "Install pip..."
            apt-get update -qq >/dev/null 2>&1
            apt-get install -y -qq python3-pip >/dev/null 2>&1 || python3 -m ensurepip --upgrade >/dev/null 2>&1
            runtime_installed pip;;
        node)
            m="${NODE_VERSION:-22}"; m="${m%%.*}"
            case "$m" in ''|*[!0-9]*) m=22;; esac
            if command -v node >/dev/null 2>&1; then
                cur="$(node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
                [ "$cur" = "$m" ] && return 0
            fi
            [ "$RUNTIME_AUTO_INSTALL" = "1" ] || return 1
            case "$(uname -m)" in x86_64) a="x64";; aarch64|arm64) a="arm64";; *) log "Node: arsitektur tidak didukung: $(uname -m)"; return 1;; esac
            # Resolusi versi terbaru major ini dari index.json resmi (alias
            # latest-vXX/SHASUMS256.txt tidak selalu tersedia); fallback ke
            # cara lama bila index gagal dimuat.
            vs="$(curl -fsSL --retry 3 "https://nodejs.org/dist/index.json" 2>/dev/null | jq -r --arg p "v${m}." '[.[] | select(.version | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$")) | select(.version | startswith($p))] | .[0].version // empty' 2>/dev/null)"
            if [ -z "$vs" ] || [ "$vs" = "null" ]; then
                vs="$(curl -fsSL --retry 3 "https://nodejs.org/dist/latest-v${m}/SHASUMS256.txt" 2>/dev/null | grep "linux-${a}.tar.xz" | head -1 | sed -E 's/.*node-(v[0-9]+\.[0-9]+\.[0-9]+)-linux.*/\1/')"
            fi
            [ -n "$vs" ] && [ "$vs" != "null" ] || { log "gagal menentukan versi Node v$m dari nodejs.org"; return 1; }
            d="$TOOLCHAIN_DIR/node/$vs"; mkdir -p "$d"
            if [ -x "$d/bin/node" ]; then export PATH="$d/bin:$PATH"; return 0; fi
            tmpf="$TOOLCHAIN_DIR/node-${vs}.tar.xz.$$"
            log "Download Node $vs..."
            if curl -fsSL --retry 3 "https://nodejs.org/dist/${vs}/node-${vs}-linux-${a}.tar.xz" -o "$tmpf" && tar -xJf "$tmpf" -C "$d" --strip-components=1 2>/dev/null; then
                rm -f "$tmpf"; export PATH="$d/bin:$PATH"; runtime_installed node
            else
                rm -f "$tmpf"; return 1
            fi;;
        go)
            w="${GO_VERSION:-1.23}"; gv=""
            case "$w" in
                *.*.*) gv="go$w";;
                *.*) gv="go${w}.0";;
            esac
            if [ -z "$gv" ]; then
                [ "$RUNTIME_AUTO_INSTALL" = "1" ] || return 1
                gv="$(curl -fsSL --retry 3 "https://go.dev/VERSION?m=text" 2>/dev/null | head -1)"
                [ -n "$gv" ] || { log "gagal menentukan versi Go terbaru"; return 1; }
            fi
            if command -v go >/dev/null 2>&1; then
                cur="$(go version 2>/dev/null | awk '{print $3}')"
                [ "$cur" = "$gv" ] && return 0
            fi
            [ "$RUNTIME_AUTO_INSTALL" = "1" ] || return 1
            case "$(uname -m)" in x86_64) a="amd64";; aarch64|arm64) a="arm64";; *) log "Go: arsitektur tidak didukung: $(uname -m)"; return 1;; esac
            d="$TOOLCHAIN_DIR/go/$gv"; mkdir -p "$d"
            if [ -x "$d/go/bin/go" ]; then export PATH="$d/go/bin:$PATH"; return 0; fi
            tmpf="$TOOLCHAIN_DIR/${gv}.tar.gz.$$"
            log "Download Go $gv..."
            if curl -fsSL --retry 3 "https://go.dev/dl/${gv}.linux-${a}.tar.gz" -o "$tmpf" && tar -xzf "$tmpf" -C "$d" 2>/dev/null; then
                rm -f "$tmpf"; export PATH="$d/go/bin:$PATH"; runtime_installed go
            else
                rm -f "$tmpf"; return 1
            fi;;
        *)
            runtime_installed "$1";;
    esac
}

# --- Read HTTP request ------------------------------------------------------
METHOD=""; REQ_PATH=""; QUERY=""; HEADERS=""; BODY=""; UPLOAD_CONTENT_LENGTH=0
read_request() {
    local h="" line start=$SECONDS ok=1
    while IFS= read -r -t 15 line; do
        line="${line%$'\r'}"
        [ $((SECONDS - start)) -gt 30 ] && { send_error 408 "header timeout"; exit 0; }
        [ -z "$line" ] && break
        h+="$line"$'\n'
        [ ${#h} -gt 65536 ] && { send_error 431 "header terlalu besar"; exit 0; }
    done || ok=0
    [ "$ok" = "1" ] || [ -n "$h" ] || exit 0
    HEADERS="$h"
    local fl; fl="$(printf '%s' "$h" | head -1)"
    METHOD="$(printf '%s' "$fl" | awk '{print $1}')"
    REQ_PATH="$(printf '%s' "$fl" | awk '{print $2}')"
    case "$REQ_PATH" in *\?*) QUERY="${REQ_PATH#*\?}"; REQ_PATH="${REQ_PATH%\?*}";; *) QUERY="";; esac
    REQ_PATH="$(percent_decode "$REQ_PATH")"
    while [ "${#REQ_PATH}" -gt 1 ] && [ "${REQ_PATH}" != "${REQ_PATH%/}" ]; do REQ_PATH="${REQ_PATH%/}"; done
    if printf '%s' "$h" | grep -qi '^Transfer-Encoding:.*chunked'; then
        send_error 400 "Transfer-Encoding chunked tidak didukung; gunakan Content-Length"
        exit 0
    fi
    local cl; cl="$(printf '%s' "$h" | grep -i '^Content-Length:' | head -1 | sed 's/^[^:]*://' | tr -d ' \t\r')"
    case "$cl" in
        '') cl=0;;
        *[!0-9]*) send_error 400 "Content-Length tidak valid"; exit 0;;
    esac
    UPLOAD_CONTENT_LENGTH="$cl"
    if [ "$cl" -gt 0 ]; then
        local max=$((MAX_BODY_MB * 1024 * 1024))
        [ "$cl" -gt "$max" ] && { send_error 413 "body melebihi batas ${MAX_BODY_MB} MB"; exit 0; }
        case "$METHOD:$REQ_PATH" in
            POST:/files/upload)
                : # body dibaca handler upload; jangan dikonsumsi di sini
                ;;
            *)
                local tmp got
                tmp="$(mktemp /tmp/req_body.XXXXXX)"
                timeout -k 5 120 head -c "$cl" > "$tmp" 2>/dev/null
                got="$(wc -c < "$tmp" | tr -d ' ')"
                if [ "$got" != "$cl" ]; then rm -f "$tmp"; send_error 408 "body tidak lengkap"; exit 0; fi
                BODY="$(cat "$tmp")"; rm -f "$tmp"
                ;;
        esac
    fi
}
get_query_val() {
    local v
    v="$(printf '%s' "$QUERY" | sed 's/&/\n/g' | grep "^$1=" | head -1 | sed "s/^$1=//")"
    percent_decode "$v"
}
get_header_val() { printf '%s' "$HEADERS" | grep -i "^$1:" | head -1 | sed 's/^[^:]*: *//; s/[[:space:]]*$//' | tr -d '\r'; }
get_auth_token() {
    # Urutan kredensial: Authorization Bearer, X-Access-Token, lalu cookie
    # sesi login (ss_session). Token via query (?token=) sengaja TIDAK didukung:
    # browser memakai login gate /login, klien API memakai header.
    local a xat cookie part rest
    a="$(get_header_val 'Authorization')"
    if [[ "$a" =~ ^[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+ ]]; then printf '%s' "$(strip_bearer "$a")"; return; fi
    [ -n "$a" ] && { printf '%s' "$a"; return; }
    xat="$(get_header_val 'X-Access-Token')"; [ -n "$xat" ] && { printf '%s' "$xat"; return; }
    cookie="$(get_header_val 'Cookie')"
    rest="$cookie"
    while [ -n "$rest" ]; do
        case "$rest" in
            *';'*) part="${rest%%;*}"; rest="${rest#*;}" ;;
            *) part="$rest"; rest="" ;;
        esac
        part="$(printf '%s' "$part" | sed 's/^[[:space:]]*//')"
        case "$part" in
            ss_session=*) printf '%s' "${part#ss_session=}"; return ;;
        esac
    done
}

# --- Run command ------------------------------------------------------------
run_cmd() {
    local cmd="$1" cwd="${2:-$WORKSPACE_DIR}" timeout="${3:-120}"
    case "$timeout" in ''|*[!0-9]*) timeout=120;; esac
    [ "$timeout" -gt 3600 ] && timeout=3600; [ "$timeout" -lt 1 ] && timeout=1
    local out="" code=0 trunc=false r="" out_file tmp_pid wt limit timed_out grace clean
    if [ ! -d "$cwd" ]; then
        r="$(jq -cn --arg command "$cmd" --arg cwd "$cwd" --argjson timeout_sec "$timeout" '{command:$command,cwd:$cwd,exit_code:1,timeout_sec:$timeout_sec,stdout:"",truncated:false,error:"cwd tidak ditemukan"}' 2>/dev/null)"
        printf '%s' "$r"; return 0
    fi
    out_file="$(mktemp /tmp/run_out.XXXXXX)"
    if command -v setsid >/dev/null 2>&1; then
        (cd "$cwd" && exec setsid bash -c "$cmd") >"$out_file" 2>&1 &
        tmp_pid=$!; wt=0; limit=$((timeout * 10)); timed_out=0; grace=0
        while pid_is_alive "$tmp_pid"; do
            if [ "$wt" -ge "$limit" ]; then
                timed_out=1
                kill -TERM -- "-$tmp_pid" 2>/dev/null || kill -TERM "$tmp_pid" 2>/dev/null
                break
            fi
            sleep 0.2; wt=$((wt + 2))
        done
        if [ "$timed_out" = "1" ]; then
            while [ "$grace" -lt 10 ]; do
                pid_is_alive "$tmp_pid" || group_is_alive "$tmp_pid" || break
                sleep 0.2; grace=$((grace + 1))
            done
            if pid_is_alive "$tmp_pid" || group_is_alive "$tmp_pid"; then
                kill -KILL -- "-$tmp_pid" 2>/dev/null || kill -KILL "$tmp_pid" 2>/dev/null
            fi
            wait "$tmp_pid" 2>/dev/null; code=124
        else
            wait "$tmp_pid" 2>/dev/null; code=$?
        fi
    else
        (cd "$cwd" && timeout --signal=TERM --kill-after=5 "$timeout" bash -c "$cmd") >"$out_file" 2>&1
        code=$?
    fi
    out="$(cat "$out_file"; printf x)"; out="${out%x}"; rm -f "$out_file"
    if [ "${#out}" -gt "$MAX_OUTPUT_CHARS" ]; then out="${out:0:$MAX_OUTPUT_CHARS}"; trunc=true; fi
    r="$(jq -cn --arg command "$cmd" --arg cwd "$cwd" --arg stdout "$out" --argjson exit_code "$code" --argjson timeout_sec "$timeout" --argjson truncated "$trunc" '{command:$command,cwd:$cwd,exit_code:$exit_code,timeout_sec:$timeout_sec,stdout:$stdout,truncated:$truncated}' 2>/dev/null)"
    if [ -z "$r" ]; then
        clean="$(printf '%s' "$out" | iconv -f UTF-8 -t UTF-8 -c 2>/dev/null; printf x)"; clean="${clean%x}"
        r="$(jq -cn --arg command "$cmd" --arg cwd "$cwd" --arg stdout "$clean" --argjson exit_code "$code" --argjson timeout_sec "$timeout" --argjson truncated "$trunc" '{command:$command,cwd:$cwd,exit_code:$exit_code,timeout_sec:$timeout_sec,stdout:$stdout,truncated:$truncated}' 2>/dev/null)"
    fi
    printf '%s' "$r"
}

# --- File helpers -----------------------------------------------------------
resolve_path() { local r="$1"; [ -z "$r" ] && r="$WORKSPACE_DIR"; case "$r" in /*) ;; *) r="$WORKSPACE_DIR/$r";; esac; printf '%s' "$r"; }
canonical_path() {
    local p="$1" suffix="" parent canon combined comp
    while [ ! -e "$p" ]; do
        suffix="/$(basename "$p")$suffix"
        parent="$(dirname "$p")"
        [ "$parent" = "$p" ] && break
        p="$parent"
    done
    canon="$(readlink -f "$p" 2>/dev/null || printf '%s' "$p")"
    combined="$canon$suffix"
    local -a parts=() comps=()
    IFS='/' read -r -a comps <<<"$combined"
    for comp in "${comps[@]}"; do
        case "$comp" in
            ''|.) ;;
            ..) [ "${#parts[@]}" -gt 0 ] && parts=("${parts[@]:0:${#parts[@]}-1}") ;;
            *) parts+=("$comp") ;;
        esac
    done
    if [ "${#parts[@]}" -eq 0 ]; then
        case "$combined" in /*) printf '/';; *) printf '.';; esac
    elif [ "${combined:0:1}" = "/" ]; then
        (IFS='/'; printf '/%s' "${parts[*]}")
    else
        (IFS='/'; printf '%s' "${parts[*]}")
    fi
}
is_allowed_root() {
    local p; p="$(canonical_path "$1")"
    [ -z "${ALLOWED_ROOTS:-}" ] && return 0
    local r
    local -a roots=()
    IFS=',' read -r -a roots <<<"$ALLOWED_ROOTS"
    for r in "${roots[@]}"; do
        [ -n "$r" ] || continue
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
has_glob() { compgen -G "$1" >/dev/null 2>&1; }
is_python_project() { local d="$1"; [ -f "$d/requirements.txt" ] || [ -f "$d/pyproject.toml" ] || has_glob "$d/*.py"; }
is_docker_project() { local d="$1"; has_glob "$d/docker-compose*.yml" || has_glob "$d/docker-compose*.yaml"; }
detect_project() {
    local d="$1" t=""
    [ -f "$d/package.json" ] && t="node"
    if is_python_project "$d"; then t="${t:+$t,}python"; fi
    [ -f "$d/go.mod" ] && t="${t:+$t,}go"
    if is_docker_project "$d"; then t="${t:+$t,}docker"; fi
    if has_glob "$d/*.sh"; then t="${t:+$t,}shell"; fi
    [ -n "$t" ] || return 1
    printf '%s' "$t"
}
find_entry() { local d="$1" l="$2"; case "$l" in python) for f in main.py app.py server.py run.py gateway.py bot.py; do [ -f "$d/$f" ] && { printf '%s' "$f"; return 0; } done; for f in "$d"/*.py; do [ -f "$f" ] && { printf '%s' "$(basename "$f")"; return 0; }; done;; node) for f in server.js index.js app.js main.js; do [ -f "$d/$f" ] && { printf '%s' "$f"; return 0; }; done;; esac; return 1; }

resolve_project_command() {
    local d="$1" entry script known
    PROJECT_RUN_COMMAND=""
    if [ -f "$d/package.json" ]; then
        ensure_runtime node || return 1
        if jq -e '.scripts.start' "$d/package.json" >/dev/null 2>&1; then
            PROJECT_RUN_COMMAND="npm install --no-audit --no-fund && npm start"
        else
            entry="$(find_entry "$d" node)" || { log "package.json tanpa script start dan tanpa entry JS di $d"; return 1; }
            printf -v entry '%q' "$entry"
            PROJECT_RUN_COMMAND="npm install --no-audit --no-fund && node $entry"
        fi
    elif is_python_project "$d"; then
        ensure_runtime python venv || return 1
        entry="$(find_entry "$d" python)" || entry=""
        [ -n "$entry" ] || { log "entry Python tidak ditemukan di $d"; return 1; }
        printf -v entry '%q' "$entry"
        if [ -f "$d/requirements.txt" ]; then
            PROJECT_RUN_COMMAND="python3 -m venv .venv && .venv/bin/python -m pip install --disable-pip-version-check -r requirements.txt && .venv/bin/python $entry"
        elif [ -f "$d/pyproject.toml" ]; then
            PROJECT_RUN_COMMAND="python3 -m venv .venv && { .venv/bin/python -m pip install --disable-pip-version-check . || true; } && .venv/bin/python $entry"
        else
            PROJECT_RUN_COMMAND="python3 $entry"
        fi
    elif [ -f "$d/go.mod" ]; then
        ensure_runtime go || return 1
        PROJECT_RUN_COMMAND="go run ."
    elif is_docker_project "$d"; then
        command -v docker >/dev/null 2>&1 || { log "docker CLI tidak tersedia untuk project $d"; return 1; }
        PROJECT_RUN_COMMAND="docker compose up -d"
    else
        script=""
        for known in run.sh start.sh main.sh app.sh server.sh; do
            if [ -f "$d/$known" ]; then script="$known"; break; fi
        done
        if [ -z "$script" ]; then
            local -a scripts=()
            mapfile -t scripts < <(find "$d" -maxdepth 1 -type f -name '*.sh' -print | sort)
            if [ "${#scripts[@]}" -eq 1 ]; then
                script="$(basename "${scripts[0]}")"
            elif [ "${#scripts[@]}" -gt 1 ]; then
                log "banyak script .sh tanpa entry dikenal di $d; tentukan command sendiri"
                return 1
            else
                return 1
            fi
        fi
        printf -v script '%q' "$script"
        PROJECT_RUN_COMMAND="bash $script"
    fi
}
normalize_project() {
    local p="$1"
    while [ "${#p}" -gt 1 ] && [ "${p}" != "${p%/}" ]; do p="${p%/}"; done
    while [ "${p#./}" != "$p" ]; do p="${p#./}"; done
    printf '%s' "$p"
}
project_key() {
    printf '%s' "$1" | sed 's/%/%25/g; s/-/%2D/g; s/\//-/g'
}
legacy_project_key() { printf '%s' "$1" | tr '/' '-'; }
pid_is_alive() {
    local pid="$1" s state
    case "$pid" in ''|*[!0-9]*) return 1;; esac
    if [ -r "/proc/$pid/stat" ]; then
        s="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
        [ -n "$s" ] || return 1
        s="${s##*) }"
        state="${s%% *}"
        [ "$state" = "Z" ] && return 1
        return 0
    fi
    kill -0 "$pid" 2>/dev/null
}
group_is_alive() {
    local target="$1" f s rest state pgrp found=0
    for f in /proc/[0-9]*/stat; do
        [ -e "$f" ] || continue
        found=1
        s="$(cat "$f" 2>/dev/null)" || continue
        rest="${s##*) }"
        state="${rest%% *}"
        rest="${rest#* }"; rest="${rest#* }"
        pgrp="${rest%% *}"
        if [ "$pgrp" = "$target" ] && [ "$state" != "Z" ]; then return 0; fi
    done
    [ "$found" = "1" ] && return 1
    kill -0 -- "-$target" 2>/dev/null
}
read_pidfile() {
    # arg: pidfile path. Cetak "pid starttime" bila pid hidup (bukan zombie) & cocok, gagal selain itu.
    local f="$1" pid="" st="" cur=""
    [ -f "$f" ] || return 1
    read -r pid st < "$f" || return 1
    case "$pid" in ''|*[!0-9]*) return 1;; esac
    pid_is_alive "$pid" || return 1
    if [ -n "$st" ] && [ -r "/proc/$pid/stat" ]; then
        cur="$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null)"
        [ "$cur" = "$st" ] || return 1
    fi
    printf '%s %s' "$pid" "${st:--}"
}
find_project_pid() {
    # arg: project ternormalisasi. Cetak "pid starttime pidfile" bila berjalan, gagal selain itu.
    local p="$1" pf out
    for pf in "$SYSTEM_REPO_DIR/.system-server/pids/$(project_key "$p").pid" "$SYSTEM_REPO_DIR/.system-server/pids/$(legacy_project_key "$p").pid"; do
        out="$(read_pidfile "$pf")" && { printf '%s %s' "$out" "$pf"; return 0; }
    done
    return 1
}
kill_project_pid() {
    # arg: pid. Bunuh process group (leader setsid) bila ada, TERM lalu KILL setelah grace.
    # Zombie dianggap mati (leader bisa jadi yatim yang belum di-reap init).
    local pid="$1" i=0 alive=0
    if group_is_alive "$pid"; then kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
    else kill -TERM "$pid" 2>/dev/null; fi
    for i in $(seq 1 15); do
        alive=0
        pid_is_alive "$pid" && alive=1
        group_is_alive "$pid" && alive=1
        [ "$alive" = "0" ] && return 0
        sleep 0.2
    done
    if group_is_alive "$pid"; then kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
    else kill -KILL "$pid" 2>/dev/null; fi
    for i in $(seq 1 10); do
        alive=0
        pid_is_alive "$pid" && alive=1
        group_is_alive "$pid" && alive=1
        [ "$alive" = "0" ] && return 0
        sleep 0.2
    done
    return 1
}

start_project_background() {
    local project dir key existing st=""
    project="$(normalize_project "$1")"; dir="$2"
    key="$(project_key "$project")"
    PROJECT_LOG="$SYSTEM_REPO_DIR/.system-server/logs/$key.log"
    mkdir -p "$SYSTEM_REPO_DIR/.system-server/logs" "$SYSTEM_REPO_DIR/.system-server/pids" || return 1
    if existing="$(find_project_pid "$project")"; then
        PROJECT_PID="${existing%% *}"
        log "project sudah berjalan: $project (pid $PROJECT_PID)"
        return 2
    fi
    rm -f "$SYSTEM_REPO_DIR/.system-server/pids/$key.pid" "$SYSTEM_REPO_DIR/.system-server/pids/$(legacy_project_key "$project").pid"
    if command -v setsid >/dev/null 2>&1; then
        nohup setsid bash -c 'cd "$1" && exec bash -c "$2"' _ "$dir" "$PROJECT_RUN_COMMAND" \
            > "$PROJECT_LOG" 2>&1 </dev/null &
    else
        nohup bash -c 'cd "$1" && exec bash -c "$2"' _ "$dir" "$PROJECT_RUN_COMMAND" \
            > "$PROJECT_LOG" 2>&1 </dev/null &
    fi
    PROJECT_PID=$!
    [ -r "/proc/$PROJECT_PID/stat" ] && st="$(awk '{print $22}' "/proc/$PROJECT_PID/stat" 2>/dev/null)"
    printf '%s %s\n' "$PROJECT_PID" "$st" > "$SYSTEM_REPO_DIR/.system-server/pids/$key.pid" || return 1
}

restart_container_supervisor_if_changed() {
    # Process manager node-project (run.sh + manager.js + package.json) tidak
    # membaca ulang kodenya sendiri dari disk. Bila hash gabungan berubah,
    # restart prosesnya agar kode manager terbaru langsung aktif.
    local base="$SYSTEM_REPO_DIR/projects/node-project"
    local statedir="${CONTAINER_STATE_DIR:-/data/container-runtime}"
    local hashfile="$statedir/run-supervisor.sha256"
    local cur stored found pid _f
    [ -f "$base/run.sh" ] || return 0
    cur="$({
        for _f in "$base/run.sh" "$base/manager.js" "$base/package.json"; do
            if [ -f "$_f" ]; then sha256sum "$_f"; fi
        done
    } | sha256sum | awk '{print $1}')"
    [ -n "$cur" ] || return 0
    found="$(find_project_pid "projects/node-project")" || return 0
    stored="$(cat "$hashfile" 2>/dev/null || true)"
    [ "$stored" = "$cur" ] && return 0
    pid="${found%% *}"
    log "manager node-project berubah — restart supervisor pid $pid"
    kill_project_pid "$pid" || true
    rm -f "$SYSTEM_REPO_DIR/.system-server/pids/$(project_key "projects/node-project").pid" \
          "$SYSTEM_REPO_DIR/.system-server/pids/$(legacy_project_key "projects/node-project").pid"
}

auto_run_projects() {
    local d project types rc fail=0
    [ -d "$SYSTEM_REPO_DIR" ] || { log "repo belum tersedia; project tidak dijalankan"; return 0; }
    restart_container_supervisor_if_changed
    # Mode utama: system-server hanya menyalakan supervisor node-project;
    # project lain (gateway, xray) berjalan sebagai container di dalamnya
    # (OpenCode server tetap native oleh entrypoint). AUTO_RUN_ALL_PROJECTS=1
    # untuk perilaku lama (semua project folder dijalankan native).
    local -a dirs=()
    if [ "${AUTO_RUN_ALL_PROJECTS:-0}" != "1" ] && [ -d "$SYSTEM_REPO_DIR/projects/node-project" ]; then
        dirs=("$SYSTEM_REPO_DIR/projects/node-project/")
    else
        dirs=("$SYSTEM_REPO_DIR"/*/ "$SYSTEM_REPO_DIR"/*/*/)
    fi
    for d in "${dirs[@]}"; do
        [ -d "$d" ] || continue
        types="$(detect_project "$d")" || continue
        project="${d#"$SYSTEM_REPO_DIR"/}"; project="${project%/}"
        if ! resolve_project_command "$d"; then
            log "project dilewati (tidak dapat dijalankan): $project"
            fail=1
            continue
        fi
        start_project_background "$project" "$d"; rc=$?
        if [ "$rc" = "0" ]; then
            log "project berjalan: $project (pid $PROJECT_PID)"
        elif [ "$rc" = "2" ]; then
            log "project sudah berjalan: $project (pid $PROJECT_PID)"
            if [ "$project" = "projects/node-project" ] && [ -f "$d/manager.js" ] && command -v node >/dev/null 2>&1; then
                node "$d/manager.js" reload >/dev/null 2>&1 || true
            fi
        else
            log "gagal menjalankan project: $project" >&2
            fail=1
        fi
    done
    return "$fail"
}

# --- Main handler -----------------------------------------------------------
handle() {
    load_token
    if [ "$METHOD" = "OPTIONS" ]; then send_response 204 "text/plain" ""; exit 0; fi
    local at _gate=0; at="$(get_auth_token)"
    case "$REQ_PATH" in
        /healthz|/health|/login|/logout) _gate=0;;
        /) _gate=1;;
        *) [ "$AUTH_SCOPE" = "all" ] && _gate=1;;
    esac
    if [ "$_gate" = "1" ]; then
        if ! check_auth "$at"; then
            # Browser yang membuka dashboard tanpa sesi diarahkan ke halaman
            # login, bukan diberi JSON 401; klien API tetap menerima 401.
            if [ "$METHOD" = "GET" ] && [ "$REQ_PATH" = "/" ]; then send_redirect "/login"; fi
            send_error 401 "token tidak valid / tidak diberikan"; exit 0
        fi
    fi
    if [ "$METHOD" = "POST" ] && [ "$REQ_PATH" != "/files/upload" ] && [ "$REQ_PATH" != "/login" ] && [ -n "$BODY" ]; then
        printf '%s' "$BODY" | jq -e 'type == "object"' >/dev/null 2>&1 || { send_error 400 "body harus JSON object yang valid"; exit 0; }
    fi

    case "$METHOD" in
        OPTIONS) send_response 204 "text/plain" "";;
        GET)
            case "$REQ_PATH" in
                /healthz|/health) send_json 200 '{"status":"ok","name":"system-server","version":"shell-1.0.0"}';;
                /login) login_page 200 ;;
                /logout) send_error 405 "logout harus POST" ;;
                /)
                    local html hn upst upfmt loadavg meminfo diskws routes_rows
                    hn="$(hostname 2>/dev/null || echo '-')"
                    upst="$(awk '{printf "%d", $1}' /proc/uptime 2>/dev/null || echo 0)"
                    upfmt="$((upst / 86400)) hari $(((upst % 86400) / 3600)) jam $(((upst % 3600) / 60)) menit"
                    loadavg="$(awk '{print $1" "$2" "$3}' /proc/loadavg 2>/dev/null || echo '-')"
                    meminfo="$(awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{printf "%.0f MB bebas / %.0f MB total", a/1024, t/1024}' /proc/meminfo 2>/dev/null)"
                    [ -n "$meminfo" ] || meminfo='-'
                    diskws="$(df -h "$WORKSPACE_DIR" 2>/dev/null | awk 'NR==2{print $4" bebas dari "$2}')"
                    [ -n "$diskws" ] || diskws='-'
                    routes_rows=""
                    if [ -f "${CONTAINER_STATE_DIR:-/data/container-runtime}/routes/routes.json" ]; then
                        routes_rows="$(jq -r 'to_entries[] | "<tr><td><a href=\"\(.key|@html)/\">\(.key|@html)/</a></td><td>Proyek aktif (127.0.0.1:\(.value))</td></tr>"' "${CONTAINER_STATE_DIR:-/data/container-runtime}/routes/routes.json" 2>/dev/null)"
                    fi
                    html="$(cat <<'HTMLEOF'
<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>System Server Status</title>
<style>
*{box-sizing:border-box}
body{font-family:sans-serif;padding:1rem;max-width:720px;margin:0 auto}
h1{font-size:1.25rem;margin-bottom:0.5rem}
h2{font-size:1.05rem;margin:1.2rem 0 0.4rem}
table{border-collapse:collapse;width:100%;margin-bottom:1rem}
td,th{border:1px solid #ccc;padding:0.4rem;text-align:left;overflow-wrap:anywhere}
th{background:#f4f4f4;width:40%}
button{padding:0.6rem 1.2rem;font-size:1rem;cursor:pointer;background:#2563eb;color:#fff;border:none;border-radius:4px}
button:hover{background:#1d4ed8}
button:disabled{opacity:0.6;cursor:not-allowed}
#result{margin-top:1rem;padding:0.8rem;background:#f0f0f0;border-radius:4px;white-space:pre-wrap;font-family:monospace;font-size:0.9rem;display:none}
.auth-note{font-size:0.85rem;color:#666;margin-bottom:1rem}
.run-row{margin-top:1rem;display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center}
#projectInput{padding:0.45rem;border:1px solid #ccc;border-radius:4px;min-width:260px;font-size:1rem}
.hint{font-size:0.85rem;color:#666}
.table-wrap{overflow-x:auto}
@media (max-width:640px){
body{padding:0.6rem}
h1{font-size:1.1rem}
button{width:100%}
.run-row{flex-direction:column;align-items:stretch}
#projectInput{min-width:0;width:100%}
td,th{padding:0.35rem;font-size:0.85rem}
}
</style>
</head>
<body>
<h1>System Server</h1>
<p class="auth-note">Kredensial sesi/token: <code>TOKEN_PLACEHOLDER</code> · <form method="post" action="/logout" style="display:inline"><button type="submit" style="padding:2px 10px;font-size:13px">Logout</button></form></p>
<div class="table-wrap"><table>
<tr><th>Nama</th><td>system-server</td></tr>
<tr><th>Versi</th><td>shell-1.0.0</td></tr>
<tr><th>Hostname</th><td>HOSTNAME_PLACEHOLDER</td></tr>
<tr><th>Port</th><td>PORT_PLACEHOLDER</td></tr>
<tr><th>Workspace</th><td>WORKSPACE_PLACEHOLDER</td></tr>
<tr><th>Toolchain</th><td>TOOLCHAIN_PLACEHOLDER</td></tr>
<tr><th>Uptime host</th><td>UPTIME_PLACEHOLDER</td></tr>
<tr><th>Load average</th><td>LOAD_PLACEHOLDER</td></tr>
<tr><th>Memori</th><td>MEMORY_PLACEHOLDER</td></tr>
<tr><th>Disk workspace</th><td>DISK_PLACEHOLDER</td></tr>
<tr><th>Repo</th><td id="repoInfo">memuat…</td></tr>
</table></div>
<h2>Rute tersedia</h2>
<div class="table-wrap"><table>
<tr><th>Path</th><th>Keterangan</th></tr>
<tr><td><code>/</code></td><td>Dashboard ini (login)</td></tr>
<tr><td><code>/login</code> · <code>POST /logout</code></td><td>Login gate &amp; keluar sesi</td></tr>
<tr><td><code>/healthz</code></td><td>Health check (tanpa auth)</td></tr>
<tr><td><a href="/oc/">/oc/</a></td><td>OpenCode UI via gateway (port publish/front-proxy)</td></tr>
<tr><td><a href="/xray">/xray</a></td><td>Info cara pakai Xray (statis dari front-proxy)</td></tr>
ROUTES_PLACEHOLDER
</table></div>
<p class="hint">Baris project berasal dari <code>routes.json</code> yang ditulis process manager npm/Node.js (<code>projects/node-project</code>). API system-server (Bearer/cookie sesi): <code>GET /info</code>, <code>GET /tools</code>, <code>POST /exec</code>, <code>POST /run</code>, <code>/files/…</code>, <code>/repo/…</code>.</p>
<button id="syncBtn">Sinkronkan Repo Sekarang</button>
<div class="run-row">
<input id="projectInput" type="text" value="projects/node-project" aria-label="Path project di repo hasil sync">
<button id="runBtn">Sync + Jalankan</button>
</div>
<p class="hint">Path project relatif terhadap repo hasil sync. Untuk <code>projects/node-project</code>, tombol ini sync + restart proyek npm tanpa build image; <b>OpenCode tetap hidup</b>.</p>
<div id="result"></div>
<script>
const token = "TOKEN_PLACEHOLDER";
document.getElementById("syncBtn").onclick = async () => {
  const btn = document.getElementById("syncBtn");
  const res = document.getElementById("result");
  btn.disabled = true;
  res.style.display = "block";
  res.textContent = "Mengirim sinkronisasi...";
  try {
    const r = await fetch("/repo/sync", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({})
    });
    res.textContent = "HTTP " + r.status + "\n" + await r.text();
  } catch (e) {
    res.textContent = "Gagal: " + e.message;
  }
  btn.disabled = false;
};
fetch("/repo/status", {headers: {"Authorization": "Bearer " + token}}).then(r => r.json()).then(j => {
  const el = document.getElementById("repoInfo");
  if (!el) return;
  el.textContent = j.exists ? ("head " + (j.head || "-") + " · branch " + (j.branch || "-") + " · " + (j.dirty ? "dirty" : "bersih")) : "belum ter-sync";
}).catch(() => { const el = document.getElementById("repoInfo"); if (el) el.textContent = "-"; });
async function postJson(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
    body: JSON.stringify(body || {})
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return {status: r.status, ok: r.ok, text: text, json: json};
}
document.getElementById("runBtn").onclick = async () => {
  const btn = document.getElementById("runBtn");
  const syncBtn = document.getElementById("syncBtn");
  const res = document.getElementById("result");
  const project = (document.getElementById("projectInput").value || "").trim() || "projects/node-project";
  const isContainer = project === "projects/node-project";
  if (isContainer && !confirm("Sinkronkan repo lalu restart proyek npm di node-project? OpenCode tetap hidup dan tidak ikut mati.")) return;
  btn.disabled = true; syncBtn.disabled = true;
  res.style.display = "block";
  const lines = ["1. Sinkronisasi repo..."];
  const show = () => { res.textContent = lines.join(String.fromCharCode(10)); };
  show();
  try {
    const s = await postJson("/repo/sync", {});
    if (!s.ok || !s.json || s.json.success !== true) {
      lines.push("Sinkron GAGAL (HTTP " + s.status + ")", s.text, "", "Project tidak dijalankan.");
      show();
      return;
    }
    lines.push("Sinkron OK (head " + (s.json.head || "-") + ")");
    if (isContainer) {
      lines.push("2. Restart supervisor (/repo/stop)...");
      show();
      const stop = await postJson("/repo/stop", {project: project});
      lines.push("Stop supervisor: HTTP " + stop.status + " " + stop.text);
      if (stop.status !== 200 && stop.status !== 404) {
        lines.push("", "Restart dibatalkan: stop gagal.");
        show();
        return;
      }
      lines.push("3. Menjalankan supervisor (/repo/run)...");
    } else {
      lines.push("2. Menjalankan project (/repo/run)...");
    }
    show();
    const r = await postJson("/repo/run", {project: project});
    lines.push("", "Run " + project + ": HTTP " + r.status, r.text);
    if (r.status === 409) lines.push("", "Catatan: project sudah berjalan. Untuk node-project, pakai tombol ini dengan project projects/node-project agar supervisor ikut direstart.");
    show();
  } catch (e) {
    lines.push("Gagal: " + e.message);
    show();
  } finally {
    btn.disabled = false; syncBtn.disabled = false;
  }
};
</script>
</body>
</html>
HTMLEOF
                    )"
                    html="${html//TOKEN_PLACEHOLDER/$at}"
                    html="${html//PORT_PLACEHOLDER/$PORT}"
                    html="${html//WORKSPACE_PLACEHOLDER/$WORKSPACE_DIR}"
                    html="${html//TOOLCHAIN_PLACEHOLDER/$TOOLCHAIN_DIR}"
                    html="${html//HOSTNAME_PLACEHOLDER/$hn}"
                    html="${html//UPTIME_PLACEHOLDER/$upfmt}"
                    html="${html//LOAD_PLACEHOLDER/$loadavg}"
                    html="${html//MEMORY_PLACEHOLDER/$meminfo}"
                    html="${html//DISK_PLACEHOLDER/$diskws}"
                    html="${html//ROUTES_PLACEHOLDER/$routes_rows}"
                    send_response 200 "text/html" "$html";;
                /info)
                    local rt="{"; local first=1 n
                    for n in python node go pip; do runtime_installed "$n" && { [ $first -eq 1 ] && first=0 || rt="${rt},"; rt="${rt}\"$n\":true"; }; done
                    rt="${rt}}"; send_json 200 "{\"name\":\"system-server\",\"version\":\"shell-1.0.0\",\"port\":$PORT,\"workspace_dir\":\"$(printf '%s' "$WORKSPACE_DIR" | json_escape)\",\"toolchain_dir\":\"$(printf '%s' "$TOOLCHAIN_DIR" | json_escape)\",\"runtimes\":$rt}";;
                /tools)
                    local tl="{"; local first=1 n
                    for n in python3 node npm go gcc make curl wget git ssh docker docker-compose; do command -v "$n" >/dev/null 2>&1 && { [ $first -eq 1 ] && first=0 || tl="${tl},"; tl="${tl}\"$n\":true"; }; done
                    tl="${tl}}"; send_json 200 "{\"tools\":$tl}";;
                /files/list)
                    local t; t="$(resolve_path "$(get_query_val 'path')")"
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ ! -e "$t" ] && { send_error 404 "path tidak ditemukan"; exit 0; }
                    [ -f "$t" ] && { send_json 200 "$(stat_info "$t")"; exit 0; }
                    local entries="[]" nfull n f s
                    while IFS= read -r -d '' nfull; do
                        n="${nfull#"${t%/}/"}"
                        [ -n "$n" ] || continue
                        f="$t/$n"
                        if [ -L "$f" ]; then s="symlink"; elif [ -d "$f" ]; then s="directory"; else s="file"; fi
                        entries="$(jq -cn --argjson arr "$entries" --arg name "$n" --arg type "$s" '$arr + [{name:$name,type:$type}]')"
                    done < <(find "$t" -mindepth 1 -maxdepth 1 -print0 2>/dev/null | LC_ALL=C sort -z)
                    local r; r="$(jq -cn --arg path "$t" --argjson entries "$entries" '{path:$path,entries:$entries}')"
                    send_json 200 "$r";;
                /files/read)
                    local t e; t="$(resolve_path "$(get_query_val 'path')")"; e="$(get_query_val 'encoding')"; [ -z "$e" ] && e="text"
                    case "$e" in text|base64) ;; *) send_error 400 "encoding harus text atau base64"; exit 0;; esac
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ -f "$t" ] || { send_error 400 "bukan file"; exit 0; }
                    if [ "$e" = "base64" ]; then
                        local c r; c="$(base64 -w0 "$t")"
                        r="$(jq -cn --arg path "$t" --arg content "$c" '{path:$path,encoding:"base64",content:$content}')"
                        send_json 200 "$r"
                    else
                        local c trunc=false r; c="$(cat "$t"; printf x)"; c="${c%x}"
                        if [ "${#c}" -gt "$MAX_OUTPUT_CHARS" ]; then c="${c:0:$MAX_OUTPUT_CHARS}"; trunc=true; fi
                        r="$(jq -cn --arg path "$t" --arg content "$c" --argjson truncated "$trunc" '{path:$path,encoding:"text",content:$content,truncated:$truncated}' 2>/dev/null)"
                        if [ -z "$r" ]; then
                            local clean; clean="$(printf '%s' "$c" | iconv -f UTF-8 -t UTF-8 -c 2>/dev/null)"
                            r="$(jq -cn --arg path "$t" --arg content "$clean" --argjson truncated "$trunc" '{path:$path,encoding:"text",content:$content,truncated:$truncated}')"
                        fi
                        send_json 200 "$r"
                    fi;;
                /repo/status)
                    if [ -d "$SYSTEM_REPO_DIR/.git" ]; then
                        local h r d br; h="$(git -C "$SYSTEM_REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"; r="$SYSTEM_REPO_URL"; d="false"
                        if git -C "$SYSTEM_REPO_DIR" status --porcelain 2>/dev/null | grep -q .; then d="true"; fi
                        br="$(git -C "$SYSTEM_REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"; [ "$br" = "HEAD" ] && br="detached@$h"
                        send_json 200 "{\"exists\":true,\"is_git\":true,\"repo_dir\":\"$(printf '%s' "$SYSTEM_REPO_DIR" | json_escape)\",\"branch\":\"$(printf '%s' "$br" | json_escape)\",\"head\":\"$h\",\"remote_url\":\"$(printf '%s' "$r" | json_escape)\",\"dirty\":$d}"
                    else send_json 200 "{\"exists\":false,\"is_git\":false,\"repo_dir\":\"$(printf '%s' "$SYSTEM_REPO_DIR" | json_escape)\"}"; fi;;
                /repo/projects)
                    if [ ! -d "$SYSTEM_REPO_DIR" ]; then send_json 200 '{"repo_dir":"","count":0,"projects":[]}'; exit 0; fi
                    local projects="[]" d e t r
                    for d in "$SYSTEM_REPO_DIR"/*/ "$SYSTEM_REPO_DIR"/*/*/; do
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
                    local pr li lp c; pr="$(normalize_project "$(get_query_val 'project')")"; li="$(get_query_val 'lines')"; [ -z "$li" ] && li=200
                    case "$li" in ''|*[!0-9]*) li=200;; esac
                    [ "$li" -gt 10000 ] && li=10000
                    case "$pr" in ""|/*|..|../*|*/../*|*/..|.) send_error 400 "project tidak valid"; exit 0;; esac
                    lp="$SYSTEM_REPO_DIR/.system-server/logs/$(project_key "$pr").log"
                    [ -f "$lp" ] || lp="$SYSTEM_REPO_DIR/.system-server/logs/$(legacy_project_key "$pr").log"
                    [ -f "$lp" ] || { send_error 404 "log tidak ditemukan"; exit 0; }
                    c="$(tail -n "$li" "$lp"; printf x)"; c="${c%x}"
                    local r; r="$(jq -cn --arg project "$pr" --arg content "$c" '{project:$project,content:$content}')"
                    send_json 200 "$r";;
                *) send_error 404 "route tidak ditemukan: $METHOD $REQ_PATH";;
            esac;;
        POST)
            case "$REQ_PATH" in
                /logout)
                    send_redirect "/login" "ss_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0";;
                /login)
                    local pw_raw pw _now _cnt=0 _first=0 _attfile _sec=""
                    pw_raw="$(printf '%s' "$BODY" | tr '&' '\n' | sed -n 's/^password=//p' | head -1)"
                    pw="$(percent_decode "${pw_raw//+/ }")"
                    _attfile="$(dirname "$TOKEN_FILE")/.ss-login-attempts"
                    _now="$(date +%s)"
                    if [ -f "$_attfile" ]; then
                        read _cnt _first < "$_attfile" || true
                        case "${_cnt:-}" in ''|*[!0-9]*) _cnt=0;; esac
                        case "${_first:-}" in ''|*[!0-9]*) _first=0;; esac
                    fi
                    if [ "$_cnt" -ge 5 ] && [ $((_now - _first)) -lt 60 ]; then
                        login_page 429 "Terlalu banyak percobaan login. Coba lagi nanti."
                    elif [ "$ALLOW_NO_AUTH" = "1" ] || { [ -n "$TOKEN" ] && ct_equal "$pw" "$TOKEN"; }; then
                        rm -f "$_attfile"
                        [ "$(get_header_val 'X-Forwarded-Proto')" = "https" ] && _sec="; Secure"
                        send_redirect "/" "ss_session=$(session_token); HttpOnly; Path=/; SameSite=Lax; Max-Age=604800$_sec" "oc=; Path=/; Max-Age=0"
                    else
                        if [ $((_now - _first)) -ge 60 ]; then _cnt=1; _first="$_now"; else _cnt=$((_cnt + 1)); fi
                        printf '%s %s\n' "$_cnt" "$_first" > "$_attfile" 2>/dev/null || true
                        login_page 401 "Password salah."
                    fi;;
                /exec)
                    local c w ti
                    c="$(json_get '"command"' "")"; [ -n "$c" ] || c="$(json_get '"cmd"' "")"
                    [ -n "$c" ] || { send_error 400 "field 'command' wajib diisi"; exit 0; }
                    w="$(json_get '"cwd"' "$WORKSPACE_DIR")"; w="$(resolve_path "$w")"
                    [ -d "$w" ] || { send_error 400 "cwd tidak ditemukan: $w"; exit 0; }
                    ti="$(json_get '"timeout"' "120")"
                    case "$ti" in ''|*[!0-9]*) send_error 400 "timeout harus berupa angka"; exit 0;; esac
                    local r; r="$(run_cmd "$c" "$w" "$ti")"; [ -n "$r" ] || { send_error 500 "gagal menjalankan perintah"; exit 0; }; send_json 200 "$r";;
                /run)
                    local l c w ti ext tf r
                    l="$(json_get '"language"' "python")"
                    case "$l" in python|python3) ext="py";; node) ext="js";; bash|sh|shell) ext="sh";; *) send_error 400 "language tidak didukung: $l"; exit 0;; esac
                    printf '%s' "$BODY" | jq -e 'has("code") and (.code | type == "string")' >/dev/null 2>&1 || { send_error 400 "field 'code' wajib berupa string"; exit 0; }
                    c="$(jq -r '.code' <<<"$BODY" 2>/dev/null; printf x)"; c="${c%x}"; c="${c%$'\n'}"
                    w="$(json_get '"cwd"' "$WORKSPACE_DIR")"; w="$(resolve_path "$w")"
                    [ -d "$w" ] || { send_error 400 "cwd tidak ditemukan: $w"; exit 0; }
                    ti="$(json_get '"timeout"' "120")"
                    case "$ti" in ''|*[!0-9]*) send_error 400 "timeout harus berupa angka"; exit 0;; esac
                    ensure_runtime "$l" || { send_error 502 "runtime $l tidak tersedia"; exit 0; }
                    tf="$(mktemp "/tmp/run_XXXXXXXX.${ext}")"; printf '%s' "$c" > "$tf"
                    case "$l" in python|python3) r="$(run_cmd "python3 $tf" "$w" "$ti")";; node) r="$(run_cmd "node $tf" "$w" "$ti")";; *) r="$(run_cmd "bash $tf" "$w" "$ti")";; esac
                    rm -f "$tf"; [ -n "$r" ] || { send_error 500 "gagal menjalankan kode"; exit 0; }; send_json 200 "$r";;
                /files/write)
                    local t_raw c e a t tmpw
                    t_raw="$(json_get '"path"' "")"; [ -n "$t_raw" ] || { send_error 400 "field 'path' wajib diisi"; exit 0; }
                    printf '%s' "$BODY" | jq -e 'has("content") and (.content | type == "string")' >/dev/null 2>&1 || { send_error 400 "field 'content' wajib berupa string"; exit 0; }
                    c="$(jq -r '.content' <<<"$BODY" 2>/dev/null; printf x)"; c="${c%x}"; c="${c%$'\n'}"
                    e="$(json_get '"encoding"' "text")"; case "$e" in text|base64) ;; *) send_error 400 "encoding harus text atau base64"; exit 0;; esac
                    a="$(json_get '"append"' "false")"; t="$(resolve_path "$t_raw")"
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ ! -d "$t" ] || { send_error 400 "path adalah direktori"; exit 0; }
                    mkdir -p "$(dirname "$t")" 2>/dev/null || { send_error 500 "gagal membuat direktori tujuan"; exit 0; }
                    if [ "$e" = "base64" ]; then
                        tmpw="$(mktemp /tmp/write_XXXXXX)"
                        if ! printf '%s' "$c" | base64 -d > "$tmpw" 2>/dev/null; then rm -f "$tmpw"; send_error 400 "base64 invalid"; exit 0; fi
                        if [ "$a" = "true" ]; then cat "$tmpw" >> "$t" 2>/dev/null || { rm -f "$tmpw"; send_error 500 "gagal menulis file"; exit 0; }
                        else cat "$tmpw" > "$t" 2>/dev/null || { rm -f "$tmpw"; send_error 500 "gagal menulis file"; exit 0; }; fi
                        rm -f "$tmpw"
                    else
                        if [ "$a" = "true" ]; then printf '%s' "$c" >> "$t" 2>/dev/null || { send_error 500 "gagal menulis file"; exit 0; }
                        else printf '%s' "$c" > "$t" 2>/dev/null || { send_error 500 "gagal menulis file"; exit 0; }; fi
                    fi
                    local s; s="$(stat -c %s "$t" 2>/dev/null || echo 0)"; send_json 200 "{\"written\":\"$(printf '%s' "$t" | json_escape)\",\"size\":$s}";;
                /files/upload)
                    local p_raw t s
                    p_raw="$(get_query_val 'path')"; [ -n "$p_raw" ] || p_raw="$(get_query_val 'dest')"
                    [ -n "$p_raw" ] || { send_error 400 "query path wajib diisi"; exit 0; }
                    t="$(resolve_path "$p_raw")"
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    [ ! -d "$t" ] || { send_error 400 "path adalah direktori"; exit 0; }
                    [ "$UPLOAD_CONTENT_LENGTH" -gt 0 ] || { send_error 400 "upload wajib Content-Length"; exit 0; }
                    mkdir -p "$(dirname "$t")" 2>/dev/null || { send_error 500 "gagal membuat direktori tujuan"; exit 0; }
                    if ! timeout -k 5 300 head -c "$UPLOAD_CONTENT_LENGTH" > "$t" 2>/dev/null; then rm -f "$t"; send_error 408 "upload tidak lengkap"; exit 0; fi
                    s="$(stat -c %s "$t" 2>/dev/null || echo -1)"
                    [ "$s" = "$UPLOAD_CONTENT_LENGTH" ] || { rm -f "$t"; send_error 408 "upload tidak lengkap"; exit 0; }
                    send_json 200 "{\"written\":\"$(printf '%s' "$t" | json_escape)\",\"size\":$s}";;
                /files/mkdir)
                    local p_raw t; p_raw="$(json_get '"path"' "")"; [ -n "$p_raw" ] || { send_error 400 "field 'path' wajib diisi"; exit 0; }
                    t="$(resolve_path "$p_raw")"; is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    mkdir -p "$t" 2>/dev/null || { send_error 500 "gagal membuat direktori"; exit 0; }
                    send_json 200 "$(stat_info "$t")";;
                /files/delete)
                    local p_raw t r canon
                    p_raw="$(json_get '"path"' "")"; [ -n "$p_raw" ] || { send_error 400 "field 'path' wajib diisi"; exit 0; }
                    r="$(json_get '"recursive"' "false")"; [ -z "$r" ] && r="false"
                    t="$(resolve_path "$p_raw")"
                    while [ "${#t}" -gt 1 ] && [ "${t}" != "${t%/}" ]; do t="${t%/}"; done
                    is_allowed_root "$t" || { send_error 403 "path di luar ALLOWED_ROOTS"; exit 0; }
                    canon="$(canonical_path "$t")"
                    case "$canon" in /|"$(canonical_path "$WORKSPACE_DIR")"|"$(canonical_path "$SYSTEM_REPO_DIR")") send_error 400 "path tidak boleh dihapus"; exit 0;; esac
                    { [ -e "$t" ] || [ -L "$t" ]; } || { send_error 404 "path tidak ditemukan"; exit 0; }
                    if [ -d "$t" ] && [ ! -L "$t" ] && [ "$r" != "true" ]; then send_error 400 "direktori, gunakan recursive:true"; exit 0; fi
                    rm -rf "$t" 2>/dev/null || { send_error 500 "gagal menghapus path"; exit 0; }
                    send_json 200 "{\"deleted\":\"$(printf '%s' "$t" | json_escape)\"}";;
                /repo/sync)
                    local b f; b="$(json_get '"branch"' "$SYSTEM_REPO_BRANCH")"; f="$(json_get '"force"' "false")"; [ "$f" = "true" ] && f="1" || f="0"; repo_sync "$b" "$f";;
                /repo/run)
                    local p c m ti rc repo_canon
                    p="$(json_get '"project"' "")"; [ -n "$p" ] || { send_error 400 "field 'project' wajib diisi"; exit 0; }
                    p="$(normalize_project "$p")"
                    c="$(json_get '"command"' "")"
                    m="$(json_get '"mode"' "auto")"
                    case "$m" in auto|background|foreground) ;; *) send_error 400 "mode harus auto, background, atau foreground"; exit 0;; esac
                    ti="$(json_get '"timeout"' "120")"
                    case "$ti" in ''|*[!0-9]*) send_error 400 "timeout harus berupa angka"; exit 0;; esac
                    case "$p" in ""|/*|..|../*|*/../*|*/..|.) send_error 400 "project tidak valid"; exit 0;; esac
                    local pd; pd="$(canonical_path "$SYSTEM_REPO_DIR/$p")"
                    repo_canon="$(canonical_path "$SYSTEM_REPO_DIR")"
                    [ "$pd" != "$repo_canon" ] || { send_error 400 "root repo bukan project yang bisa dijalankan"; exit 0; }
                    case "$pd" in "$repo_canon"/*) ;; *) send_error 400 "project di luar repo"; exit 0;; esac
                    [ -d "$pd" ] || { send_error 404 "project tidak ditemukan: $p"; exit 0; }
                    if [ -n "$c" ]; then
                        # Custom command tetap di-ensure runtime-nya (image ramping
                        # tidak membakar node/go): deteksi kata pertama perintah.
                        local _cmd0 _cmd0base
                        _cmd0="$(printf '%s' "$c" | sed 's/^[[:space:]]*//' | awk '{print $1}')"
                        _cmd0base="$(basename "$_cmd0" 2>/dev/null)"
                        case "$_cmd0base" in
                            node|nodejs) ensure_runtime node || { send_error 502 "runtime node tidak tersedia"; exit 0; };;
                            python|python3) ensure_runtime python || { send_error 502 "runtime python tidak tersedia"; exit 0; };;
                            go) ensure_runtime go || { send_error 502 "runtime go tidak tersedia"; exit 0; };;
                        esac
                        PROJECT_RUN_COMMAND="$c"
                        if [ "$m" = "background" ]; then
                            start_project_background "$p" "$pd"; rc=$?
                            if [ "$rc" = "2" ]; then send_json 409 "$(jq -cn --arg project "$p" --argjson pid "$PROJECT_PID" '{error:"project sudah berjalan",project:$project,pid:$pid}')"; exit 0; fi
                            [ "$rc" = "0" ] || { send_error 500 "gagal menjalankan project"; exit 0; }
                            local r; r="$(jq -cn --arg project "$p" --arg pid "$PROJECT_PID" --arg log_path "$PROJECT_LOG" --arg command "$PROJECT_RUN_COMMAND" \
                                '{mode:"background",project:$project,pid:($pid|tonumber),log_path:$log_path,command:$command}')"
                            send_json 200 "$r"; exit 0
                        fi
                        local r; r="$(run_cmd "$c" "$pd" "$ti")"
                        r="$(jq -cn --argjson r "$r" --arg mode foreground --arg project "$p" '$r + {mode:$mode,project:$project}')"
                        send_json 200 "$r"; exit 0
                    fi
                    resolve_project_command "$pd" || { send_error 400 "tidak ada perintah jalan untuk project ini"; exit 0; }
                    if [ "$m" = "foreground" ]; then
                        local r; r="$(run_cmd "$PROJECT_RUN_COMMAND" "$pd" "$ti")"
                        r="$(jq -cn --argjson r "$r" --arg mode foreground --arg project "$p" '$r + {mode:$mode,project:$project}')"
                        send_json 200 "$r"
                    else
                        start_project_background "$p" "$pd"; rc=$?
                        if [ "$rc" = "2" ]; then send_json 409 "$(jq -cn --arg project "$p" --argjson pid "$PROJECT_PID" '{error:"project sudah berjalan",project:$project,pid:$pid}')"; exit 0; fi
                        [ "$rc" = "0" ] || { send_error 500 "gagal menjalankan project"; exit 0; }
                        local r; r="$(jq -cn --arg project "$p" --arg pid "$PROJECT_PID" --arg log_path "$PROJECT_LOG" --arg command "$PROJECT_RUN_COMMAND" \
                            '{mode:"background",project:$project,pid:($pid|tonumber),log_path:$log_path,command:$command}')"
                        send_json 200 "$r"
                    fi;;
                /repo/stop)
                    local pid project found fpid rest fpath pf out
                    pid="$(json_get '"pid"' "")"
                    project="$(normalize_project "$(json_get '"project"' "")")"
                    if [ -n "$project" ]; then
                        case "$project" in /*|..|../*|*/../*|*/..|.) send_error 400 "project tidak valid"; exit 0;; esac
                        if ! found="$(find_project_pid "$project")"; then
                            rm -f "$SYSTEM_REPO_DIR/.system-server/pids/$(project_key "$project").pid" "$SYSTEM_REPO_DIR/.system-server/pids/$(legacy_project_key "$project").pid"
                            send_error 404 "project tidak sedang berjalan"; exit 0
                        fi
                        fpid="${found%% *}"; rest="${found#* }"; fpath="${rest#* }"
                        if [ -n "$pid" ] && [ "$pid" != "$fpid" ]; then send_error 404 "pid tidak cocok dengan project"; exit 0; fi
                    else
                        case "$pid" in ''|*[!0-9]*) send_error 400 "field 'pid' atau 'project' wajib diisi"; exit 0;; esac
                        found=""
                        for pf in "$SYSTEM_REPO_DIR"/.system-server/pids/*.pid; do
                            [ -f "$pf" ] || continue
                            out="$(read_pidfile "$pf")" || continue
                            if [ "${out%% *}" = "$pid" ]; then found="$out $pf"; break; fi
                        done
                        [ -n "$found" ] || { send_error 404 "pid tidak dikenal"; exit 0; }
                        fpid="${found%% *}"; rest="${found#* }"; fpath="${rest#* }"
                    fi
                    if kill_project_pid "$fpid"; then
                        rm -f "$fpath"
                        send_json 200 "{\"stopped\":true,\"pid\":$fpid}"
                    else
                        send_error 500 "proses tidak berhenti"
                    fi;;
                *) send_error 404 "route tidak ditemukan: $METHOD $REQ_PATH";;
            esac;;
        *) send_error 405 "metode tidak didukung: $METHOD";;
    esac
    exit 0
}

if [ "${1:-}" = "--auto-run-projects" ]; then
    # Kunci file: watchdog entrypoint & loop auto-sync bisa memanggil
    # auto-run hampir bersamaan — yang kedua dilewati, bukan spawn dobel
    # yang menimpa pidfile project.
    if [ -n "${SYSTEM_REPO_DIR:-}" ]; then
        mkdir -p "$SYSTEM_REPO_DIR/.system-server" 2>/dev/null || true
        exec 9>"$SYSTEM_REPO_DIR/.system-server/auto-run.lock"
        if ! flock -n 9; then log "auto-run lain sedang berjalan, dilewati"; exit 0; fi
    fi
    auto_run_projects; exit $?
else
    read_request
    handle
fi
