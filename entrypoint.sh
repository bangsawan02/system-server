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

# --- 1b) Front-proxy native (port publish) ------------------------------------
# Port publish langsung dilayani front-proxy.py native begitu container start
# tanpa menunggu sync/Podman. manager.js mempertahankan proses ini bila kode
# repo identik, dan hanya merestartnya bila front-proxy.py atau port berubah.
# Matikan dengan ENABLE_FRONT_PROXY_NATIVE=0.
FRONT_NATIVE_PID=""
if [ "${ENABLE_FRONT_PROXY_NATIVE:-1}" = "1" ] && [ -f /app/front-proxy.py ]; then
  _front_port="${FRONT_PROXY_PORT:-${PORT:-8000}}"
  case "$_front_port" in ''|*[!0-9]*) _front_port=8000;; esac
  _state_dir="${CONTAINER_STATE_DIR:-/data/container-runtime}"
  FRONT_PORT="$_front_port" GATEWAY_PORT="${GATEWAY_PORT:-5055}" \
  SYSTEM_PORT="${SYSTEM_PORT:-8001}" ROUTES_FILE="$_state_dir/routes/routes.json" \
  XRAY_PORT="${XRAY_PORT:-443}" \
    python3 /app/front-proxy.py >/proc/1/fd/1 2>&1 &
  FRONT_NATIVE_PID=$!
  mkdir -p "$_state_dir" 2>/dev/null || true
  printf '%s\n' "$FRONT_NATIVE_PID" > "$_state_dir/native-front-proxy.pid" 2>/dev/null || true
  printf '%s\n' "$_front_port" > "$_state_dir/native-front-proxy.port" 2>/dev/null || true
  sha256sum /app/front-proxy.py 2>/dev/null | awk '{print $1}' > "$_state_dir/native-front-proxy.sha256" 2>/dev/null || true
  echo "[entrypoint] front-proxy native aktif di port $_front_port (pid $FRONT_NATIVE_PID)"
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
OPENCODE_PID_FILE="${OPENCODE_PID_FILE:-/data/opencode/opencode.pid}"
start_opencode() {
  mkdir -p /data/opencode
  # Jalankan OpenCode di sesi terpisah (setsid) di luar manager npm,
  # supaya npm run restart / npm stop / reload proyek tidak pernah mematikan OpenCode.
  if command -v setsid >/dev/null 2>&1; then
    HOME=/data/opencode \
    XDG_CONFIG_HOME=/data/opencode/config \
    XDG_DATA_HOME=/data/opencode/data \
    XDG_CACHE_HOME=/data/opencode/cache \
    OPENCODE_SERVER_PASSWORD="$OPENCODE_PASSWORD" \
      setsid "$OPENCODE_BIN" serve --hostname 0.0.0.0 --port 4096 \
      >/proc/1/fd/1 2>&1 </dev/null &
  else
    HOME=/data/opencode \
    XDG_CONFIG_HOME=/data/opencode/config \
    XDG_DATA_HOME=/data/opencode/data \
    XDG_CACHE_HOME=/data/opencode/cache \
    OPENCODE_SERVER_PASSWORD="$OPENCODE_PASSWORD" \
      "$OPENCODE_BIN" serve --hostname 0.0.0.0 --port 4096 \
      >/proc/1/fd/1 2>&1 </dev/null &
  fi
  OPENCODE_PID=$!
  printf '%s\n' "$OPENCODE_PID" > "$OPENCODE_PID_FILE" 2>/dev/null || true
  local i code
  for i in $(seq 1 90); do
    if ! kill -0 "$OPENCODE_PID" 2>/dev/null; then
      return 1
    fi
    # Anggap siap begitu port 4096 merespons HTTP (200/401/404/dll.),
    # supaya tidak salah membunuh OpenCode hanya karena path /api/info berbeda.
    code="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' \
        -u "opencode:${OPENCODE_PASSWORD}" http://127.0.0.1:4096/api/info 2>/dev/null || echo 000)"
    if [ "$code" != "000" ]; then
      return 0
    fi
    sleep 1
  done
  # Proses masih hidup tapi belum merespons dalam 90 dtk: biarkan jalan, jangan di-kill.
  kill -0 "$OPENCODE_PID" 2>/dev/null && return 0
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
  OPENCODE_WANTED=1
  echo "[entrypoint] Menyalakan OpenCode ($OPENCODE_BIN) di port internal 4096 ..."
  if start_opencode; then
    echo "[entrypoint] OpenCode siap; akses melalui http://localhost:4096/"
  else
    echo "[entrypoint] PERINGATAN: OpenCode belum siap saat boot — watchdog akan mencoba lagi" >&2
    if [ -n "$OPENCODE_PID" ] && ! kill -0 "$OPENCODE_PID" 2>/dev/null; then
      OPENCODE_PID=""
      rm -f "$OPENCODE_PID_FILE" 2>/dev/null || true
    fi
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
        echo "[auto-sync] repo berubah ($head), menjalankan project baru"
        if /app/supervisor.sh --auto-run-projects; then
          printf '%s' "$head" > "$head_file"
        else
          echo "[auto-sync] PERINGATAN: auto-run gagal — head tidak dicatat, ditry lagi siklus berikutnya" >&2
        fi
      fi
    done
  ) &
fi

# --- 6) Jalankan supervisor.sh lewat socat di port internal (diawasi) ----------
echo "[entrypoint] Menjalankan supervisor.sh via socat di port internal ${SYSTEM_PORT:-8001} (diawasi)"
socat "TCP-LISTEN:${SYSTEM_PORT:-8001},bind=127.0.0.1,fork,reuseaddr" \
    EXEC:/app/supervisor.sh &
SOCAT_PID=$!

# --- 7) Pengawasan proses native (tanpa Podman / container image) -------------
# Port publish (${PORT:-8000}) dilayani front-proxy.py native (langkah 1b).
# manager.js (projects/00-container) menjalankan proyek lain (gateway, pingy,
# xray, dan proyek npm/node/python/sh baru) langsung sebagai proses native dan
# hanya me-restart front-proxy bila file front-proxy.py/port di repo berubah.

# Jangan bunuh OpenCode/socat pada SIGHUP (sering terkirim saat reload).
trap '' HUP
trap 'kill "$SOCAT_PID" 2>/dev/null; [ -n "$OPENCODE_PID" ] && kill "$OPENCODE_PID" 2>/dev/null; rm -f "$OPENCODE_PID_FILE" 2>/dev/null || true; [ -n "$FRONT_NATIVE_PID" ] && kill "$FRONT_NATIVE_PID" 2>/dev/null; wait 2>/dev/null; exit 0' TERM INT

SUP_RETRY_AT=0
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
  # Watchdog leader supervisor 00-container: bila mati, start ulang via
  # auto-run (yang juga me-restart bila hash run.sh berubah). Dibatasi
  # satu percobaan per 30 detik agar tidak spawn berulang saat gagal start.
  SUP_PID=""
  for _pf in "$SYSTEM_REPO_DIR/.system-server/pids/projects-00%2Dcontainer.pid" "$SYSTEM_REPO_DIR/.system-server/pids/projects-00-container.pid"; do
    if [ -f "$_pf" ]; then SUP_PID="$(awk '{print $1}' "$_pf" 2>/dev/null)"; break; fi
  done
  if [ -z "$SUP_PID" ] || ! kill -0 "$SUP_PID" 2>/dev/null; then
    if [ "$(date +%s)" -ge "$SUP_RETRY_AT" ]; then
      echo "[entrypoint] supervisor 00-container tidak berjalan, mencoba start ulang ..."
      /app/supervisor.sh --auto-run-projects || true
      SUP_RETRY_AT=$(( $(date +%s) + 30 ))
    fi
  fi
  sleep 2
done

wait "$SOCAT_PID" 2>/dev/null
echo "[entrypoint] ERROR: socat berhenti" >&2
exit 1
