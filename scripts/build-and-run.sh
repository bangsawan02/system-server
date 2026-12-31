#!/usr/bin/env bash
# Build + jalankan system server dengan docker compose.
#   ./scripts/build-and-run.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  cp .env.example .env
  if command -v openssl >/dev/null 2>&1 && [ -z "${SERVER_TOKEN:-}" ]; then
    token="$(openssl rand -hex 32)"
    # tulis token ke .env (hati-hati: file ini berisi rahasia, jangan dishare)
    sed -i.bak "s/^SERVER_TOKEN=.*/SERVER_TOKEN=${token}/" .env && rm -f .env.bak
    echo "[build-and-run] .env dibuat dengan SERVER_TOKEN acak baru."
  fi
  echo "[build-and-run] .env dibuat dari .env.example — cek isinya sebelum production."
fi

mkdir -p workspace-data data
docker compose up -d --build
docker compose ps

echo
echo "System server seharusnya jalan di http://127.0.0.1:${HOST_PORT:-8000}/"
echo "Token: nilai SERVER_TOKEN di .env, atau:"
echo "  docker compose exec system-server cat /data/server-token"
echo "Logs: docker compose logs -f"
echo "Test: BASE_URL=http://127.0.0.1:${HOST_PORT:-8000} TOKEN=<token> python3 scripts/test_smoke.py"
