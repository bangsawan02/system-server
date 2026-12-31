#!/usr/bin/env bash
# Buat repo demo lokal (upstream) untuk mengetes fitur repo-sync system server
# tanpa perlu internet/GitHub.
#
#   ./scripts/demo-upstream.sh [/path/upstream]
#
# Lalu jalankan server-nya dengan repo demo itu, misalnya:
#   SYSTEM_REPO_URL=file:///tmp/system-server-demo-upstream \
#   SYSTEM_REPO_DIR=/tmp/system-server-repo-clone \
#   SERVER_TOKEN=dev PORT=8000 HOST=127.0.0.1 WORKSPACE_DIR=/tmp \
#   python3 server/system_server.py
#
# Isi demo (semuanya runnable lewat POST /repo/run):
#   projects/gateway       python3 main.py        -> "gateway-ok"
#   projects/bot           python3 bot.py         -> "bot-ok"
#   projects/ssh           bash run.sh            -> "ssh-ok"
#   projects/node-gateway  npm start (node)       -> "node-gateway-ok"
#   projects/sleeper       python3 main.py        -> "sleeper-started" lalu tidur (untuk mode background)
set -euo pipefail

TARGET="${1:-/tmp/system-server-demo-upstream}"
if [ -e "$TARGET" ]; then
  echo "Target sudah ada: $TARGET (hapus dulu kalau mau dibuat ulang)" >&2
  exit 1
fi

mkdir -p "$TARGET/projects/gateway" "$TARGET/projects/bot" "$TARGET/projects/ssh" \
         "$TARGET/projects/node-gateway" "$TARGET/projects/sleeper"

cat > "$TARGET/projects/gateway/main.py" <<'PY'
print("gateway-ok")
PY

cat > "$TARGET/projects/bot/bot.py" <<'PY'
print("bot-ok")
PY

cat > "$TARGET/projects/ssh/run.sh" <<'SH'
#!/usr/bin/env bash
echo "ssh-ok"
SH
chmod +x "$TARGET/projects/ssh/run.sh"

cat > "$TARGET/projects/node-gateway/package.json" <<'JSON'
{
  "name": "node-gateway",
  "private": true,
  "version": "1.0.0",
  "scripts": { "start": "node server.js" }
}
JSON
cat > "$TARGET/projects/node-gateway/server.js" <<'JS'
console.log("node-gateway-ok");
JS

cat > "$TARGET/projects/sleeper/main.py" <<'PY'
import time
print("sleeper-started", flush=True)
time.sleep(120)
print("sleeper-done", flush=True)
PY

cd "$TARGET"
git init -q -b main
git config user.email "demo@system-server.local"
git config user.name "system-server demo"
git add -A
git commit -qm "demo upstream: gateway, bot, ssh, node-gateway, sleeper"

echo "Repo demo dibuat di: $TARGET"
echo "SYSTEM_REPO_URL=file://$TARGET"
