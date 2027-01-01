#!/usr/bin/env bash
# ============================================================================
# 00-container — Process Manager Native (Node.js + npm, tanpa Podman/image)
#
# Wrapper kompatibel untuk supervisor.sh, entrypoint.sh, dan CLI.
# Semua proyek dijalankan langsung sebagai proses native oleh manager.js
# tanpa Podman, tanpa Docker daemon, dan tanpa build/import container image.
#
# Perintah:
#   bash projects/00-container/run.sh [start|reload|restart [nama]|stop|status|logs [nama]]
#   atau via npm:
#     npm start | npm run reload | npm run restart [-- nama] | npm run status | npm run logs [-- nama] | npm stop
# ============================================================================
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${SYSTEM_REPO_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
STATE_DIR="${CONTAINER_STATE_DIR:-/data/container-runtime}"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/data/toolchains}"

export SYSTEM_REPO_DIR="$REPO_DIR"
export CONTAINER_STATE_DIR="$STATE_DIR"
export TOOLCHAIN_DIR="$TOOLCHAIN_DIR"

# Pastikan node/npm dari toolchain (jika ada) masuk PATH sebagai fallback.
if ! command -v node >/dev/null 2>&1; then
    for _nb in /usr/local/bin "$TOOLCHAIN_DIR"/node/*/bin; do
        if [ -x "$_nb/node" ]; then
            export PATH="$_nb:$PATH"
            break
        fi
    done
fi

if ! command -v node >/dev/null 2>&1; then
    printf '[00-container] ERROR: node tidak ditemukan di PATH\n' >&2
    exit 1
fi

cmd="${1:-start}"
if [ "$#" -gt 0 ]; then shift; fi

# Catat hash gabungan supervisor hanya saat menjalankan mode start,
# agar supervisor.sh mendeteksi perubahan run.sh / manager.js / package.json.
if [ "$cmd" = "start" ]; then
    mkdir -p "$STATE_DIR" 2>/dev/null || true
    {
        for _f in "$REPO_DIR/projects/00-container/run.sh" \
                  "$REPO_DIR/projects/00-container/manager.js" \
                  "$REPO_DIR/projects/00-container/package.json"; do
            if [ -f "$_f" ]; then sha256sum "$_f"; fi
        done
    } | sha256sum | awk '{print $1}' > "$STATE_DIR/run-supervisor.sha256" 2>/dev/null || true
fi

exec node "$SCRIPT_DIR/manager.js" "$cmd" "$@"
