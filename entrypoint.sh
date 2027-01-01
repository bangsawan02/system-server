#!/usr/bin/env bash
# Entrypoint system-server (shell-only)
# 1. Siapkan token
# 2. Sync repo project dan auto-run project (opsional)
# 3. Nyalakan SSHD (opsional)
# 4. Nyalakan OpenCode (opsional, bila binary tersedia) dan awasi restart-nya
# 5. Jalankan supervisor.sh lewat socat dan awasi prosesnya
set -u

# Perintah custom (mis. `docker run <image> bash`) dijalankan apa adanya.
[ "$#" -gt 0 ] && exec "$@"

TOKEN_FILE="${TOKEN_FILE:-/data/server-token}"
. /app/repo-sync.sh

# --- 1) Token ---------------------------------------------------------------
if [ -z "${SERVER_TOKEN:-}" ]; then
  mkdir -p "$(dirname "$TOKEN_FILE")" 2>/dev/null || true
  if [ ! -s "$TOKEN_FILE" ]; then
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex 32 > "$TOKEN_FILE" || true
    else
      head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN_FILE" || true
    fi
    chmod 600 "$TOKEN_FILE" 2>/dev/null || true
    echo "[entrypoint] SERVER_TOKEN dibuat di $TOKEN_FILE"
    echo "[entrypoint] Ambil: docker compose exec system-server cat $TOKEN_FILE"
  fi
  if [ -s "$TOKEN_FILE" ]; then
    SERVER_TOKEN="$(cat "$TOKEN_FILE")"
    export SERVER_TOKEN
  fi
fi

# --- 2) Sync repo project saat startup --------------------------------------
echo "[entrypoint] Sync $SYSTEM_REPO_URL ($SYSTEM_REPO_BRANCH) ..."
if repo_sync_repository "$SYSTEM_REPO_BRANCH" 0; then
  echo "[entrypoint] Repo sync berhasil di $REPO_SYNC_HEAD"
  /app/supervisor.sh --auto-run-projects
else
  echo "[entrypoint] PERINGATAN: repo sync gagal: $REPO_SYNC_ERROR" >&2
fi

# --- 3) SSH -----------------------------------------------------------------
if [ "${START_SSHD:-1}" = "1" ]; then
  mkdir -p /run/sshd /data/ssh /root/.ssh
  chmod 700 /root/.ssh
  for type in ed25519 rsa ecdsa; do
    key="/data/ssh/ssh_host_${type}_key"
    if [ ! -f "$key" ]; then
      ssh-keygen -q -t "$type" -f "$key" -N '' || true
    fi
    if [ -f "$key" ]; then chmod 600 "$key"; fi
    cp -a "/data/ssh/ssh_host_${type}_key" "/data/ssh/ssh_host_${type}_key.pub" /etc/ssh/ 2>/dev/null || true
  done
  if [ -s /data/authorized_keys ]; then
    cp /data/authorized_keys /root/.ssh/authorized_keys
    chmod 600 /root/.ssh/authorized_keys
  fi
  mkdir -p /etc/ssh/sshd_config.d
  cat > /etc/ssh/sshd_config.d/99-system-server.conf <<'EOF'
PermitRootLogin yes
EOF
  if [ -n "${SERVER_TOKEN:-}" ]; then
    echo 'PasswordAuthentication yes' >> /etc/ssh/sshd_config.d/99-system-server.conf
    printf 'root:%s\n' "$SERVER_TOKEN" | chpasswd 2>/dev/null || true
    echo "[entrypoint] sshd: password root = SERVER_TOKEN"
  else
    echo 'PasswordAuthentication no' >> /etc/ssh/sshd_config.d/99-system-server.conf
    echo "[entrypoint] sshd: password auth mati (ALLOW_NO_AUTH) — pakai authorized_keys"
  fi
  /usr/sbin/sshd && echo "[entrypoint] sshd berjalan" \
    || echo "[entrypoint] PERINGATAN: sshd gagal start" >&2
else
  echo "[entrypoint] START_SSHD=0 — SSH dimatikan"
fi

# --- 4) OpenCode (opsional; API tetap jalan bila tidak tersedia) ------------
# Prioritas binary OpenCode:
# 1) OPENCODE_BIN eksplisit dari env (override manual, mis. binary di volume)
# 2) binary baked di image (/usr/local/bin/opencode, diunduh saat docker build)
#    -> setelah publish langsung siap, tanpa unduhan runtime
# 3) fallback lama: binary di repo hasil sync
if [ -z "${OPENCODE_BIN:-}" ]; then
  if [ -x /usr/local/bin/opencode ]; then
    OPENCODE_BIN=/usr/local/bin/opencode
  elif [ -n "${SYSTEM_REPO_DIR:-}" ]; then
    OPENCODE_BIN="$SYSTEM_REPO_DIR/projects/00-container/gateway/opencode/opencode"
  fi
fi
OPENCODE_PID=""
OPENCODE_WANTED=0
OPENCODE_PASSWORD="${SERVER_TOKEN:-}"
if [ -z "$OPENCODE_PASSWORD" ]; then
  if [ "${ALLOW_NO_AUTH:-0}" = "1" ]; then
    if command -v openssl >/dev/null 2>&1; then
      OPENCODE_PASSWORD="$(openssl rand -hex 32 2>/dev/null)"
    else
      OPENCODE_PASSWORD="$(head -c 48 /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \n')"
    fi
    [ -n "$OPENCODE_PASSWORD" ] && echo "[entrypoint] ALLOW_NO_AUTH=1: password OpenCode internal dibuat acak" >&2
  else
    echo "[entrypoint] ERROR: SERVER_TOKEN diperlukan untuk autentikasi OpenCode" >&2
    exit 1
  fi
fi

# Binary OpenCode utama sudah baked di image (/usr/local/bin/opencode, diunduh
# Dockerfile saat build — versi dari build arg OPENCODE_VERSION). Path repo di
# bawah hanya terpakai bila OPENCODE_BIN di-override eksplisit atau image
# kustom tanpa binary baked; unduhan runtime di blok fallback hanya berjalan
# bila binary yang terpilih tidak ada sama sekali.
start_opencode() {
  mkdir -p /data/opencode
  HOME=/data/opencode \
  XDG_CONFIG_HOME=/data/opencode/config \
  XDG_DATA_HOME=/data/opencode/data \
  XDG_CACHE_HOME=/data/opencode/cache \
  OPENCODE_SERVER_PASSWORD="$OPENCODE_PASSWORD" \
    "$OPENCODE_BIN" serve --hostname 0.0.0.0 --port 4096 \
    >/proc/1/fd/1 2>&1 &
  OPENCODE_PID=$!
  local i
  for i in $(seq 1 30); do
    if ! kill -0 "$OPENCODE_PID" 2>/dev/null; then
      return 1
    fi
    if curl -fsS --max-time 2 -u "opencode:${OPENCODE_PASSWORD}" \
        http://127.0.0.1:4096/api/info -o /dev/null 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Fallback saja: pastikan binary OpenCode tersedia (unduh otomatis hanya bila binary baked/repo tidak ada).
if [ -n "${SYSTEM_REPO_DIR:-}" ] && [ -f "$SYSTEM_REPO_DIR/projects/00-container/gateway/main.py" ]; then
  if [ ! -x "$OPENCODE_BIN" ]; then
    echo "[entrypoint] binary OpenCode belum ada, mencoba unduh via projects/00-container/gateway/main.py ..."
    python3 "$SYSTEM_REPO_DIR/projects/00-container/gateway/main.py" --download-opencode 2>/dev/null || \
      echo "[entrypoint] PERINGATAN: unduhan OpenCode otomatis gagal, Anda dapat pasang manual di $OPENCODE_BIN" >&2
  fi
fi

if [ ! -x "$OPENCODE_BIN" ]; then
  echo "[entrypoint] PERINGATAN: binary OpenCode tidak ditemukan: $OPENCODE_BIN — OpenCode dilewati, API tetap dijalankan" >&2
elif [ -z "$OPENCODE_PASSWORD" ]; then
  echo "[entrypoint] PERINGATAN: password OpenCode tidak tersedia — OpenCode dilewati, API tetap dijalankan" >&2
else
  echo "[entrypoint] Menyalakan OpenCode ($OPENCODE_BIN) di port internal 4096 ..."
  if start_opencode; then
    OPENCODE_WANTED=1
    echo "[entrypoint] OpenCode siap; akses melalui http://localhost:4096/"
  else
    echo "[entrypoint] PERINGATAN: OpenCode gagal start; API tetap dijalankan tanpa OpenCode" >&2
    [ -n "$OPENCODE_PID" ] && kill "$OPENCODE_PID" 2>/dev/null
    OPENCODE_PID=""
  fi
fi

# --- 4b) Port tambahan dinamis (EXTRA_PORTS) ---------------------------
# Contoh EXTRA_PORTS="443,8080,1080" -> socat meneruskan 0.0.0.0:<port>
# ke localhost:<port> di dalam container. Berguna untuk project proxy
# (Xray, v2ray, dll) yang bind ke localhost, tanpa harus edit docker-compose.
if [ -n "${EXTRA_PORTS:-}" ]; then
  (
    IFS=',' read -ra _ports <<< "$EXTRA_PORTS"
    for _port in "${_ports[@]}"; do
      _port="$(printf '%s' "$_port" | tr -d '[:space:]')"
      case "$_port" in ''|*[!0-9]*) continue;; esac
      echo "[entrypoint] menyalakan port tambahan $_port -> localhost:$_port"
      socat "TCP-LISTEN:${_port},bind=0.0.0.0,fork,reuseaddr" \
          "TCP:localhost:${_port}" >/proc/1/fd/1 2>&1 &
    done
    wait
  ) &
fi

# --- 5) Auto-sync repo secara berkala (background) ---------------------
if [ "${AUTO_SYNC_ENABLED:-1}" = "1" ]; then
  (
    # Tunggu API system-server siap baru mulai memanggil /repo/sync.
    for i in $(seq 1 60); do
      if curl -fsS "http://127.0.0.1:${SYSTEM_PORT:-8001}/healthz" >/dev/null 2>&1; then break; fi
      sleep 1
    done
    while true; do
      sleep "${AUTO_SYNC_INTERVAL:-300}"
      [ -n "${SERVER_TOKEN:-}" ] || [ "${ALLOW_NO_AUTH:-0}" = "1" ] || continue
      auth=()
      [ -n "${SERVER_TOKEN:-}" ] && auth=(-H "Authorization: Bearer ${SERVER_TOKEN}")
      resp="$(curl -fsS -X POST "http://127.0.0.1:${SYSTEM_PORT:-8001}/repo/sync" \
        "${auth[@]}" -H 'Content-Type: application/json' -d '{}' 2>/dev/null)" || continue
      head="$(printf '%s' "$resp" | jq -r '.head // empty' 2>/dev/null)"
      [ -n "$head" ] || continue
      head_file="/data/.system-server-sync-head"
      old="$(cat "$head_file" 2>/dev/null || echo '')"
      if [ "$head" != "$old" ]; then
        printf '%s' "$head" > "$head_file"
        echo "[auto-sync] repo berubah ($head), menjalankan project baru"
        /app/supervisor.sh --auto-run-projects || true
      fi
    done
  ) &
fi

# --- 6) Jalankan supervisor.sh lewat socat di port internal (diawasi) ----------
echo "[entrypoint] Menjalankan supervisor.sh via socat di port internal ${SYSTEM_PORT:-8001} (diawasi)"
socat "TCP-LISTEN:${SYSTEM_PORT:-8001},bind=127.0.0.1,fork,reuseaddr" \
    EXEC:/app/supervisor.sh &
SOCAT_PID=$!

# --- 7) Front-proxy di port publish: /oc -> gateway:5055, lainnya -> system-server internal ---
echo "[entrypoint] Menjalankan front-proxy di port publish ${PORT:-8000} (supervisor)"
FRONT_PORT="${PORT:-8000}" SYSTEM_PORT="${SYSTEM_PORT:-8001}" GATEWAY_PORT="${GATEWAY_PORT:-5055}" \
python3 /app/front-proxy.py &
FRONT_PID=$!

trap 'kill "$SOCAT_PID" "$FRONT_PID" 2>/dev/null; [ -n "$OPENCODE_PID" ] && kill "$OPENCODE_PID" 2>/dev/null; wait 2>/dev/null; exit 0' TERM INT HUP

while kill -0 "$SOCAT_PID" 2>/dev/null; do
  if [ "$OPENCODE_WANTED" = "1" ] && { [ -z "$OPENCODE_PID" ] || ! kill -0 "$OPENCODE_PID" 2>/dev/null; }; then
    echo "[entrypoint] OpenCode berhenti, mencoba restart ..."
    OPENCODE_PID=""
    sleep 2
    if start_opencode; then
      echo "[entrypoint] OpenCode berjalan lagi"
    else
      echo "[entrypoint] PERINGATAN: restart OpenCode gagal; coba lagi setelah jeda" >&2
      [ -n "$OPENCODE_PID" ] && kill "$OPENCODE_PID" 2>/dev/null
      OPENCODE_PID=""
      sleep 5
    fi
  fi
  if ! kill -0 "$FRONT_PID" 2>/dev/null; then
    echo "[entrypoint] front-proxy berhenti, mencoba restart ..."
    FRONT_PORT="${PORT:-8000}" SYSTEM_PORT="${SYSTEM_PORT:-8001}" GATEWAY_PORT="${GATEWAY_PORT:-5055}" \
    python3 /app/front-proxy.py &
    FRONT_PID=$!
    sleep 2
  fi
  sleep 2
done

wait "$SOCAT_PID" 2>/dev/null
echo "[entrypoint] ERROR: socat berhenti" >&2
exit 1
