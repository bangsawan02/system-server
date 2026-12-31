#!/usr/bin/env bash
# Jalankan system server TANPA Docker (butuh python3 saja).
# Berguna untuk coba cepat / debug. Di luar container tidak ada isolasi
# sama sekali — server ini bisa menjalankan apa pun sebagai user yang
# menjalankan script ini.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p workspace-data data
export WORKSPACE_DIR="${WORKSPACE_DIR:-$PWD/workspace-data}"
export TOKEN_FILE="${TOKEN_FILE:-$PWD/data/server-token}"
export PORT="${PORT:-8000}"
export HOST="${HOST:-127.0.0.1}"

echo "Workspace : $WORKSPACE_DIR"
echo "Token file: $TOKEN_FILE (dibuat otomatis bila SERVER_TOKEN kosong)"
echo "Buka      : http://127.0.0.1:$PORT/  (form token ada di halaman itu)"
exec python3 -u server/system_server.py
