#!/usr/bin/env bash
# Entrypoint system-server (shell-only)
# 1. Siapkan token
# 2. Nyalakan OpenCode (opsional, bila binary tersedia) SEBELUM sync repo,
#    supaya boot lambat / sync gagal tidak menunda atau mematikan OpenCode.
#    Kegagalan start pertama di-retry watchdog secara berkala (bukan one-shot).
# 3. Sync repo project dan auto-run project (opsional)
# 4. Nyalakan SSHD (opsional)
# 5. Fallback OpenCode setelah sync bila binary baru tersedia dari repo
# 6. Jalankan supervisor.sh lewat socat dan awasi; socat yang mati
#    di-restart di tempat, bukan dengan mematikan container (PID 1
#    keluar = PID namespace dibongkar = OpenCode ikut mati).
# 7. Saat SIGTERM/SIGINT: matikan OpenCode dengan graceful shutdown (tunggu
#    flush SQLite) lalu jalankan hook backup bila dikonfigurasi.
set -u

# Perintah custom (mis. `docker run <image> bash`) dijalankan apa adanya.
[ "$#" -gt 0 ] && exec "$@"

TOKEN_FILE="${TOKEN_FILE:-/data/server-token}"
if [ -f "${SYSTEM_REPO_DIR:-/workspace/system-server-repo}/repo-sync.sh" ]; then
  . "${SYSTEM_REPO_DIR:-/workspace/system-server-repo}/repo-sync.sh"
else
  . /app/repo-sync.sh
fi

SUPERVISOR_LAUNCHER="/tmp/system-server-run-supervisor.sh"
cat > "$SUPERVISOR_LAUNCHER" <<'LAUNCHER_EOF'
#!/usr/bin/env bash
_repo_sup="${SYSTEM_REPO_DIR:-/workspace/system-server-repo}/supervisor.sh"
if [ -f "$_repo_sup" ]; then
  exec bash "$_repo_sup" "$@"
fi
exec bash /app/supervisor.sh "$@"
LAUNCHER_EOF
chmod 755 "$SUPERVISOR_LAUNCHER" 2>/dev/null || true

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

# --- 2) OpenCode: konfigurasi + start awal (sebelum sync) ---------------------
# OpenCode adalah proses yang paling penting di container ini, jadi ia
# dinyalakan paling awal yang mungkin: sebelum sync repo yang bisa lambat
# atau gagal. Hanya start awal yang butuh binary yang sudah ada sekarang
# (baked di image / OPENCODE_BIN eksplisit); binary fallback dari repo
# dicoba lagi setelah sync pada langkah 5.
#
# Prioritas binary OpenCode:
# 1) OPENCODE_BIN eksplisit dari env (override manual, mis. binary di volume)
# 2) binary baked di image (/usr/local/bin/opencode, diunduh saat docker build)
#    -> setelah publish langsung siap, tanpa unduhan runtime
# 3) fallback lama: binary di repo hasil sync
if [ -z "${OPENCODE_BIN:-}" ]; then
  if [ -x /usr/local/bin/opencode ]; then
    OPENCODE_BIN=/usr/local/bin/opencode
  elif [ -n "${SYSTEM_REPO_DIR:-}" ]; then
    OPENCODE_BIN="$SYSTEM_REPO_DIR/projects/node-project/gateway/opencode/opencode"
  fi
fi
OPENCODE_PID=""
# OPENCODE_WANTED=1 berarti "OpenCode harus hidup" (binary ada + password
# ada), BUKAN "start pertama berhasil". Watchdog pada langkah 9 memakai
# flag ini untuk me-retry start secara berkala, sehingga kegagalan start
# pertama kali (boot lambat, healthcheck timeout) tidak lagi
# mematikan OpenCode secara permanen sampai container restart berikutnya.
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
OPENCODE_HOME="${OPENCODE_HOME:-/data/opencode}"
OPENCODE_CONFIG_DIR="${OPENCODE_CONFIG_DIR:-$OPENCODE_HOME/config}"
OPENCODE_DATA_DIR="${OPENCODE_DATA_DIR:-$OPENCODE_HOME/data}"
OPENCODE_CACHE_DIR="${OPENCODE_CACHE_DIR:-$OPENCODE_HOME/cache}"
OPENCODE_STATE_DIR="${OPENCODE_STATE_DIR:-$OPENCODE_DATA_DIR/opencode}"
OPENCODE_PID_FILE="${OPENCODE_PID_FILE:-$OPENCODE_HOME/opencode.pid}"
OPENCODE_SHUTDOWN_TIMEOUT="${OPENCODE_SHUTDOWN_TIMEOUT:-8}"
OPENCODE_BACKUP_FILE="${OPENCODE_BACKUP_FILE:-}"
OPENCODE_BACKUP_HOOK="${OPENCODE_BACKUP_HOOK:-}"
OPENCODE_RESTORE_HOOK="${OPENCODE_RESTORE_HOOK:-}"
OPENCODE_BACKUP_INTERVAL="${OPENCODE_BACKUP_INTERVAL:-0}"
OPENCODE_RESTORE_FORCE="${OPENCODE_RESTORE_FORCE:-0}"
case "$OPENCODE_SHUTDOWN_TIMEOUT" in ''|*[!0-9]*) OPENCODE_SHUTDOWN_TIMEOUT=8;; esac
case "$OPENCODE_BACKUP_INTERVAL" in ''|*[!0-9]*) OPENCODE_BACKUP_INTERVAL=0;; esac

OPENCODE_RESTORED=0
OPENCODE_DIR_WARNED=0
SHUTTING_DOWN=0
SOCAT_PID=""
AUTO_SYNC_PID=""
EXTRA_PORTS_PID=""
BACKUP_LOOP_PID=""

ensure_opencode_dirs() {
  mkdir -p \
    "$OPENCODE_HOME" \
    "$OPENCODE_CONFIG_DIR" \
    "$OPENCODE_DATA_DIR" \
    "$OPENCODE_CACHE_DIR" \
    "$OPENCODE_STATE_DIR" \
    "$(dirname "$OPENCODE_PID_FILE")" 2>/dev/null || {
      if [ "$OPENCODE_DIR_WARNED" != "1" ]; then
        echo "[entrypoint] PERINGATAN: gagal membuat direktori OpenCode di $OPENCODE_HOME" >&2
        OPENCODE_DIR_WARNED=1
      fi
      return 1
    }
  chmod 700 "$OPENCODE_HOME" "$OPENCODE_CONFIG_DIR" "$OPENCODE_DATA_DIR" "$OPENCODE_STATE_DIR" 2>/dev/null || true
}

opencode_state_is_empty() {
  [ -z "$(ls -A "$OPENCODE_STATE_DIR" 2>/dev/null)" ] && \
  [ -z "$(ls -A "$OPENCODE_CONFIG_DIR" 2>/dev/null)" ]
}

opencode_create_backup_archive() {
  local reason="${1:-shutdown}"
  [ -n "$OPENCODE_BACKUP_FILE" ] || return 0
  if opencode_state_is_empty; then
    echo "[entrypoint] backup OpenCode dilewati ($reason): direktori data & config masih kosong"
    return 0
  fi
  local out_dir tmp_archive stage_dir="" rc=0
  out_dir="$(dirname "$OPENCODE_BACKUP_FILE")"
  mkdir -p "$out_dir" 2>/dev/null || {
    echo "[entrypoint] PERINGATAN: gagal membuat direktori backup $out_dir" >&2
    return 1
  }
  tmp_archive="${OPENCODE_BACKUP_FILE}.tmp.$$"
  if [ "$reason" = "interval" ] && command -v python3 >/dev/null 2>&1; then
    stage_dir="$(mktemp -d /tmp/opencode-backup.XXXXXX 2>/dev/null || true)"
    if [ -n "$stage_dir" ]; then
      if python3 - "$OPENCODE_HOME" "$OPENCODE_STATE_DIR" "$OPENCODE_CONFIG_DIR" "$stage_dir" <<'PYBACKUP'
import os, shutil, sqlite3, sys

oc_home, state_dir, config_dir, stage_dir = sys.argv[1:5]

def copy_tree(src, rel_base):
    if not os.path.isdir(src):
        return
    for root, dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        dst_root = os.path.join(stage_dir, rel_base) if rel == "." else os.path.join(stage_dir, rel_base, rel)
        os.makedirs(dst_root, exist_ok=True)
        for name in files:
            src_f = os.path.join(root, name)
            dst_f = os.path.join(dst_root, name)
            if name.endswith((".db-wal", ".db-shm", ".db-journal")):
                continue
            if os.path.islink(src_f):
                continue
            if name.endswith(".db"):
                # Jangan pernah copy .db mentah tanpa -wal/-shm saat mode interval
                # (berisiko korup atau kehilangan transaksi terbaru di WAL).
                s_conn = sqlite3.connect(f"file:{src_f}?mode=ro", uri=True, timeout=10.0)
                d_conn = sqlite3.connect(dst_f)
                try:
                    s_conn.backup(d_conn)
                finally:
                    d_conn.close()
                    s_conn.close()
                continue
            shutil.copy2(src_f, dst_f)

state_rel = os.path.relpath(state_dir, oc_home)
config_rel = os.path.relpath(config_dir, oc_home)
copy_tree(state_dir, state_rel if not state_rel.startswith("..") else "data/opencode")
copy_tree(config_dir, config_rel if not config_rel.startswith("..") else "config")
PYBACKUP
      then
        tar -czf "$tmp_archive" -C "$stage_dir" . || rc=$?
      else
        rc=1
      fi
      rm -rf "$stage_dir" 2>/dev/null || true
    else
      rc=1
    fi
  else
    local -a items=()
    local rel
    rel="${OPENCODE_STATE_DIR#$OPENCODE_HOME/}"
    if [ "$rel" != "$OPENCODE_STATE_DIR" ] && [ -d "$OPENCODE_STATE_DIR" ]; then
      items+=("$rel")
    fi
    rel="${OPENCODE_CONFIG_DIR#$OPENCODE_HOME/}"
    if [ "$rel" != "$OPENCODE_CONFIG_DIR" ] && [ -d "$OPENCODE_CONFIG_DIR" ]; then
      items+=("$rel")
    fi
    if [ "${#items[@]}" -gt 0 ]; then
      tar -czf "$tmp_archive" -C "$OPENCODE_HOME" "${items[@]}" || rc=$?
    else
      tar -czf "$tmp_archive" -C "$OPENCODE_STATE_DIR" . || rc=$?
    fi
  fi
  if [ "$rc" -eq 0 ] && [ -s "$tmp_archive" ]; then
    mv -f "$tmp_archive" "$OPENCODE_BACKUP_FILE" || rc=$?
  else
    rm -f "$tmp_archive" 2>/dev/null || true
    [ "$rc" -eq 0 ] && rc=1
  fi
  if [ "$rc" -eq 0 ]; then
    echo "[entrypoint] backup arsip OpenCode berhasil ($reason) -> $OPENCODE_BACKUP_FILE"
  else
    echo "[entrypoint] PERINGATAN: gagal membuat arsip backup OpenCode ($reason) -> $OPENCODE_BACKUP_FILE" >&2
  fi
  return "$rc"
}

opencode_restore_data() {
  [ "$OPENCODE_RESTORED" = "1" ] && return 0
  OPENCODE_RESTORED=1
  ensure_opencode_dirs || true
  if { [ -n "$OPENCODE_BACKUP_FILE" ] || [ -n "$OPENCODE_RESTORE_HOOK" ] || [ -n "$OPENCODE_BACKUP_HOOK" ]; } &&      { [ -s /data/opencode-backup/settings.json ] || [ -n "${OPENCODE_BACKUP_REPO:-}" ]; }; then
    echo "[entrypoint] PERINGATAN: hook backup entrypoint.sh dan proyek opencode-backup sama-sama terkonfigurasi — pilih salah satu agar tidak saling menimpa opencode.db" >&2
  fi
  if [ -n "$OPENCODE_RESTORE_HOOK" ]; then
    echo "[entrypoint] menjalankan OPENCODE_RESTORE_HOOK ..."
    if OPENCODE_HOME="$OPENCODE_HOME"        OPENCODE_CONFIG_DIR="$OPENCODE_CONFIG_DIR"        OPENCODE_DATA_DIR="$OPENCODE_DATA_DIR"        OPENCODE_CACHE_DIR="$OPENCODE_CACHE_DIR"        OPENCODE_STATE_DIR="$OPENCODE_STATE_DIR"        OPENCODE_BACKUP_FILE="$OPENCODE_BACKUP_FILE"        bash -c "$OPENCODE_RESTORE_HOOK"; then
      echo "[entrypoint] OPENCODE_RESTORE_HOOK selesai"
    else
      echo "[entrypoint] PERINGATAN: OPENCODE_RESTORE_HOOK gagal — lanjut boot tanpa memblokir" >&2
    fi
  elif [ -n "$OPENCODE_BACKUP_FILE" ]; then
    if [ ! -s "$OPENCODE_BACKUP_FILE" ]; then
      echo "[entrypoint] arsip backup belum ditemukan ($OPENCODE_BACKUP_FILE) — mulai sesi baru"
    elif [ "$OPENCODE_RESTORE_FORCE" != "1" ] && ! opencode_state_is_empty; then
      echo "[entrypoint] data OpenCode sudah ada di $OPENCODE_STATE_DIR — lewati restore arsip (set OPENCODE_RESTORE_FORCE=1 untuk menimpa)"
    elif tar -tzf "$OPENCODE_BACKUP_FILE" >/dev/null 2>&1; then
      echo "[entrypoint] merestore data OpenCode dari $OPENCODE_BACKUP_FILE ..."
      # Hapus WAL/SHM/journal lama sebelum menimpa DB agar SQLite tidak korup.
      find "$OPENCODE_STATE_DIR" -type f \( -name '*.db-wal' -o -name '*.db-shm' -o -name '*.db-journal' \) -delete 2>/dev/null || true
      if tar -xzf "$OPENCODE_BACKUP_FILE" -C "$OPENCODE_HOME"; then
        ensure_opencode_dirs || true
        echo "[entrypoint] restore OpenCode berhasil"
      else
        echo "[entrypoint] PERINGATAN: gagal ekstrak backup OpenCode dari $OPENCODE_BACKUP_FILE" >&2
      fi
    else
      echo "[entrypoint] PERINGATAN: arsip backup korup/tidak valid: $OPENCODE_BACKUP_FILE" >&2
    fi
  fi
}

opencode_backup_data() {
  local reason="${1:-shutdown}"
  [ -n "$OPENCODE_BACKUP_FILE" ] || [ -n "$OPENCODE_BACKUP_HOOK" ] || return 0
  if opencode_state_is_empty; then
    echo "[entrypoint] backup OpenCode dilewati ($reason): direktori data & config masih kosong"
    return 0
  fi
  local lock_dir="/tmp/opencode-backup.lock"
  local lock_pid_file="$lock_dir/pid"
  local got_lock=0
  if mkdir "$lock_dir" 2>/dev/null; then
    got_lock=1
  else
    local owner_pid
    owner_pid="$(cat "$lock_pid_file" 2>/dev/null || echo '')"
    if [ -n "$owner_pid" ] && ! pid_is_alive "$owner_pid"; then
      rm -rf "$lock_dir" 2>/dev/null || true
      mkdir "$lock_dir" 2>/dev/null && got_lock=1
    fi
  fi
  if [ "$got_lock" != "1" ]; then
    if [ "$reason" = "shutdown" ]; then
      local _w owner_pid
      for _w in $(seq 1 20); do
        sleep 0.2
        owner_pid="$(cat "$lock_pid_file" 2>/dev/null || echo '')"
        if [ -n "$owner_pid" ] && ! pid_is_alive "$owner_pid"; then
          rm -rf "$lock_dir" 2>/dev/null || true
        fi
        if mkdir "$lock_dir" 2>/dev/null; then
          got_lock=1
          break
        fi
      done
    else
      echo "[entrypoint] backup OpenCode dilewati ($reason): backup lain sedang berjalan"
      return 0
    fi
  fi
  if [ "$got_lock" = "1" ]; then
    printf '%s\n' "${BASHPID:-$$}" > "$lock_pid_file" 2>/dev/null || true
    # Bersihkan lock secara eksplisit di akhir fungsi (tanpa menimpa trap TERM/INT)
    local rc=0
    if [ -n "$OPENCODE_BACKUP_FILE" ]; then
      opencode_create_backup_archive "$reason" || rc=1
    fi
    if [ -n "$OPENCODE_BACKUP_HOOK" ]; then
      echo "[entrypoint] menjalankan OPENCODE_BACKUP_HOOK ($reason) ..."
      if OPENCODE_BACKUP_REASON="$reason"          OPENCODE_HOME="$OPENCODE_HOME"          OPENCODE_CONFIG_DIR="$OPENCODE_CONFIG_DIR"          OPENCODE_DATA_DIR="$OPENCODE_DATA_DIR"          OPENCODE_CACHE_DIR="$OPENCODE_CACHE_DIR"          OPENCODE_STATE_DIR="$OPENCODE_STATE_DIR"          OPENCODE_BACKUP_FILE="$OPENCODE_BACKUP_FILE"          bash -c "$OPENCODE_BACKUP_HOOK"; then
        echo "[entrypoint] OPENCODE_BACKUP_HOOK selesai ($reason)"
      else
        echo "[entrypoint] PERINGATAN: OPENCODE_BACKUP_HOOK gagal ($reason)" >&2
        rc=1
      fi
    fi
    rm -rf "$lock_dir" 2>/dev/null || true
    return "$rc"
  fi
  return 1
}

stop_opencode_gracefully() {
  if [ -s "$OPENCODE_PID_FILE" ]; then
    local pf_pid
    pf_pid="$(awk '{print $1}' "$OPENCODE_PID_FILE" 2>/dev/null)"
    case "$pf_pid" in ''|*[!0-9]*) ;; *) OPENCODE_PID="$pf_pid";; esac
  fi
  if [ -n "${OPENCODE_PID:-}" ] && pid_is_alive "$OPENCODE_PID"; then
    echo "[entrypoint] menghentikan OpenCode (pid $OPENCODE_PID) secara graceful (timeout ${OPENCODE_SHUTDOWN_TIMEOUT}s) ..."
    kill -TERM "$OPENCODE_PID" 2>/dev/null || true
    local ticks=$(( OPENCODE_SHUTDOWN_TIMEOUT * 5 )) _t
    for _t in $(seq 1 "$ticks"); do
      pid_is_alive "$OPENCODE_PID" || break
      sleep 0.2
    done
    if pid_is_alive "$OPENCODE_PID"; then
      echo "[entrypoint] OpenCode belum berhenti setelah ${OPENCODE_SHUTDOWN_TIMEOUT}s, kirim SIGKILL" >&2
      kill -KILL "$OPENCODE_PID" 2>/dev/null || true
      for _t in $(seq 1 5); do
        pid_is_alive "$OPENCODE_PID" || break
        sleep 0.2
      done
    else
      echo "[entrypoint] OpenCode berhenti dengan bersih"
    fi
  fi
  rm -f "$OPENCODE_PID_FILE" 2>/dev/null || true
  OPENCODE_PID=""
}

graceful_shutdown() {
  [ "$SHUTTING_DOWN" = "1" ] && return 0
  SHUTTING_DOWN=1
  trap '' TERM INT HUP
  echo "[entrypoint] menerima sinyal berhenti, menjalankan graceful shutdown ..."
  for _bg in "${BACKUP_LOOP_PID:-}" "${AUTO_SYNC_PID:-}" "${EXTRA_PORTS_PID:-}"; do
    [ -n "$_bg" ] && kill -TERM "$_bg" 2>/dev/null || true
  done
  [ -n "${FRONT_NATIVE_PID:-}" ] && kill -TERM "$FRONT_NATIVE_PID" 2>/dev/null || true
  [ -n "${SOCAT_PID:-}" ] && kill -TERM "$SOCAT_PID" 2>/dev/null || true
  stop_opencode_gracefully
  opencode_backup_data shutdown || true
  sync 2>/dev/null || true
  echo "[entrypoint] graceful shutdown selesai"
  exit 0
}

# pid_is_alive: hidup = ada di /proc dan bukan zombie. kill -0 saja tidak
# cukup karena zombie (anak PID 1 yang belum di-reap) tetap membalas
# kill -0, sehingga watchdog bisa mengira proses yang sudah mati sebagai
# masih hidup dan tidak pernah me-restart-nya.
pid_is_alive() {
  local pid="${1:-}" s state
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  [ -r "/proc/$pid/stat" ] || return 1
  s="$(cat "/proc/$pid/stat" 2>/dev/null)" || return 1
  [ -n "$s" ] || return 1
  s="${s##*) }"
  state="${s%% *}"
  [ "$state" != "Z" ]
}

# Jangan bunuh OpenCode/socat pada SIGHUP (sering terkirim saat reload).
trap '' HUP
trap graceful_shutdown TERM INT

resolve_nvidia_key() {
  if [ -n "${NVIDIA_API_KEY:-}" ]; then printf '%s' "$NVIDIA_API_KEY"; return 0; fi
  if [ -n "${NVIDIA_TOKEN:-}" ]; then printf '%s' "$NVIDIA_TOKEN"; return 0; fi
  local tf="$OPENCODE_HOME/nvidia-token"
  if [ -s "$tf" ]; then tr -d '\r\n' < "$tf"; return 0; fi
  return 1
}

ensure_opencode_nvidia_auth() {
  local nvidia_key
  nvidia_key="$(resolve_nvidia_key 2>/dev/null || true)"
  [ -n "$nvidia_key" ] || return 0
  command -v python3 >/dev/null 2>&1 || return 0
  local auth_file="$OPENCODE_STATE_DIR/auth.json"
  local cfg_dir="$OPENCODE_CONFIG_DIR/opencode"
  local cfg_file="$cfg_dir/opencode.json"
  local cfg_jsonc="$cfg_dir/opencode.jsonc"
  mkdir -p "$OPENCODE_STATE_DIR" "$cfg_dir" 2>/dev/null || return 0
  NVIDIA_KEY_VALUE="$nvidia_key" python3 - "$auth_file" "$cfg_file" "$cfg_jsonc" <<'PYNVIDIA' || true
import json, os, sys

auth_file, cfg_file, cfg_jsonc = sys.argv[1:4]
key = os.environ.get("NVIDIA_KEY_VALUE", "").strip()
if not key:
    sys.exit(0)

# 1) auth.json (mode 600): simpan kredensial provider "nvidia" tanpa menimpa provider lain.
auth_data = {}
write_auth = True
if os.path.exists(auth_file):
    try:
        with open(auth_file, "r", encoding="utf-8") as f:
            loaded = json.load(f)
        if isinstance(loaded, dict):
            auth_data = loaded
        else:
            write_auth = False
    except Exception:
        write_auth = False

if write_auth:
    desired = {"type": "api", "key": key}
    if auth_data.get("nvidia") != desired:
        auth_data["nvidia"] = desired
        tmp = f"{auth_file}.{os.getpid()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(auth_data, f, indent=2)
            f.write("\n")
        os.replace(tmp, auth_file)
        try:
            os.chmod(auth_file, 0o600)
        except OSError:
            pass
        print("[entrypoint] auth NVIDIA ditambahkan ke auth.json OpenCode")

# 2) opencode.json: daftarkan provider nvidia memakai {env:NVIDIA_API_KEY} (tanpa menulis token).
# Lewati jika user sudah memakai opencode.jsonc atau sudah punya provider.nvidia sendiri.
if not os.path.exists(cfg_jsonc):
    cfg_data = None
    if os.path.exists(cfg_file):
        try:
            with open(cfg_file, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                cfg_data = loaded
        except Exception:
            cfg_data = None
    else:
        cfg_data = {"$schema": "https://opencode.ai/config.json"}

    if isinstance(cfg_data, dict):
        providers = cfg_data.get("provider")
        if providers is None:
            providers = {}
            cfg_data["provider"] = providers
        if isinstance(providers, dict) and "nvidia" not in providers:
            providers["nvidia"] = {
                "npm": "@ai-sdk/openai-compatible",
                "name": "NVIDIA NIM",
                "options": {
                    "baseURL": "https://integrate.api.nvidia.com/v1",
                    "apiKey": "{env:NVIDIA_API_KEY}",
                },
            }
            tmp = f"{cfg_file}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(cfg_data, f, indent=2)
                f.write("\n")
            os.replace(tmp, cfg_file)
            print("[entrypoint] provider nvidia ditambahkan ke opencode.json (via env NVIDIA_API_KEY)")
PYNVIDIA
}

start_opencode() {
  ensure_opencode_dirs || true
  ensure_opencode_nvidia_auth || true
  local -a oc_env=(
    "HOME=$OPENCODE_HOME"
    "XDG_CONFIG_HOME=$OPENCODE_CONFIG_DIR"
    "XDG_DATA_HOME=$OPENCODE_DATA_DIR"
    "XDG_CACHE_HOME=$OPENCODE_CACHE_DIR"
    "OPENCODE_SERVER_PASSWORD=$OPENCODE_PASSWORD"
  )
  local nvidia_key
  nvidia_key="$(resolve_nvidia_key 2>/dev/null || true)"
  if [ -n "$nvidia_key" ]; then
    oc_env+=("NVIDIA_API_KEY=$nvidia_key")
  fi
  rm -f "$OPENCODE_PID_FILE" 2>/dev/null || true
  # Jalankan OpenCode di sesi terpisah (setsid) di luar manager npm,
  # supaya npm run restart / npm stop / reload proyek tidak pernah mematikan OpenCode.
  # Shell pembungkus menulis pid-nya sendiri ke pidfile sebelum exec ke
  # binary OpenCode (pid tetap sama setelah exec). Ini penting karena
  # setsid bisa fork bila ia sudah process-group leader, sehingga $!
  # bisa menunjuk induk setsid yang langsung keluar — pidfile dari anak
  # itulah yang selalu menunjuk proses OpenCode yang sebenarnya,
  # dan pidfile lama (dari boot sebelumnya) dibuang lebih dulu.
  if command -v setsid >/dev/null 2>&1; then
    env "${oc_env[@]}" \
      setsid bash -c 'printf "%s\n" "$$" >"$1"; shift; exec "$@"' _ \
      "$OPENCODE_PID_FILE" "$OPENCODE_BIN" serve --hostname 0.0.0.0 --port 4096 \
      >/proc/1/fd/1 2>&1 </dev/null &
  else
    env "${oc_env[@]}" \
      bash -c 'printf "%s\n" "$$" >"$1"; shift; exec "$@"' _ \
      "$OPENCODE_PID_FILE" "$OPENCODE_BIN" serve --hostname 0.0.0.0 --port 4096 \
      >/proc/1/fd/1 2>&1 </dev/null &
  fi
  local launcher_pid=$! _i
  OPENCODE_PID="$launcher_pid"
  for _i in $(seq 1 20); do
    if [ -s "$OPENCODE_PID_FILE" ]; then
      OPENCODE_PID="$(awk '{print $1}' "$OPENCODE_PID_FILE" 2>/dev/null)"
      case "$OPENCODE_PID" in ''|*[!0-9]*) OPENCODE_PID="$launcher_pid";; esac
      break
    fi
    sleep 0.1
  done
  printf '%s\n' "$OPENCODE_PID" > "$OPENCODE_PID_FILE" 2>/dev/null || true
  local i code
  for i in $(seq 1 90); do
    if ! pid_is_alive "$OPENCODE_PID"; then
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
  pid_is_alive "$OPENCODE_PID" && return 0
  return 1
}

# try_start_opencode: tandai OpenCode diinginkan (bila konfigurasi siap),
# lalu coba nyalakan. Kegagalan di sini tidak menghapus keinginan itu —
# watchdog langkah 9 akan me-retry berkala sampai berhasil.
try_start_opencode() {
  [ -x "$OPENCODE_BIN" ] || return 1
  [ -n "$OPENCODE_PASSWORD" ] || return 1
  OPENCODE_WANTED=1
  echo "[entrypoint] Menyalakan OpenCode ($OPENCODE_BIN) di port internal 4096 ..."
  if start_opencode; then
    echo "[entrypoint] OpenCode siap; akses melalui http://localhost:4096/"
    return 0
  fi
  echo "[entrypoint] PERINGATAN: OpenCode belum siap saat boot — watchdog akan mencoba lagi" >&2
  # Jangan kill proses yang masih hidup (start_opencode sudah memberi
  # toleransi 90 detik); hanya bersihkan pid bila prosesnya memang mati
  # supaya watchdog me-restart-nya pada putaran berikutnya.
  if ! pid_is_alive "$OPENCODE_PID"; then
    OPENCODE_PID=""
    rm -f "$OPENCODE_PID_FILE" 2>/dev/null || true
  fi
  return 1
}

# Pastikan direktori OpenCode selalu siap dan jalankan hook restore sekali
# sebelum OpenCode dinyalakan pertama kali.
ensure_opencode_dirs || true
opencode_restore_data || true

# Start awal: hanya bila binary sudah ada sekarang (baked di image /
# OPENCODE_BIN eksplisit). Binary fallback dari repo yang belum ter-sync
# dicoba lagi setelah sync pada langkah 5.
if [ -x "$OPENCODE_BIN" ] && [ -n "$OPENCODE_PASSWORD" ]; then
  try_start_opencode || true
else
  echo "[entrypoint] OpenCode belum bisa start awal (binary/password belum siap); dicoba lagi setelah sync repo"
fi

# --- 3) Sync repo project saat startup --------------------------------------
echo "[entrypoint] Sync $SYSTEM_REPO_URL ($SYSTEM_REPO_BRANCH) ..."
if repo_sync_repository "$SYSTEM_REPO_BRANCH" 0; then
  echo "[entrypoint] Repo sync berhasil di $REPO_SYNC_HEAD"
  "$SUPERVISOR_LAUNCHER" --auto-run-projects
else
  echo "[entrypoint] PERINGATAN: repo sync gagal: $REPO_SYNC_ERROR" >&2
fi

# --- 4) SSH -----------------------------------------------------------------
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

# --- 5) OpenCode fallback setelah sync (opsional; API tetap jalan bila tidak tersedia) -
# Hanya dijalankan bila start awal pada langkah 2 belum terkonfigurasi,
# misalnya binary baked tidak ada dan binary baru tersedia dari repo
# hasil sync. Bila start awal sudah berjalan (atau sedang di-retry
# watchdog), blok ini tidak menyalakan OpenCode kedua.
if [ -n "${SYSTEM_REPO_DIR:-}" ] && [ -f "$SYSTEM_REPO_DIR/projects/node-project/gateway/main.py" ]; then
  if [ ! -x "$OPENCODE_BIN" ]; then
    echo "[entrypoint] binary OpenCode belum ada, mencoba unduh via projects/node-project/gateway/main.py ..."
    python3 "$SYSTEM_REPO_DIR/projects/node-project/gateway/main.py" --download-opencode 2>/dev/null || \
      echo "[entrypoint] PERINGATAN: unduhan OpenCode otomatis gagal, Anda dapat pasang manual di $OPENCODE_BIN" >&2
  fi
fi

if [ "$OPENCODE_WANTED" != "1" ]; then
  if [ ! -x "$OPENCODE_BIN" ]; then
    echo "[entrypoint] PERINGATAN: binary OpenCode tidak ditemukan: $OPENCODE_BIN — OpenCode dilewati, API tetap dijalankan" >&2
  elif [ -z "$OPENCODE_PASSWORD" ]; then
    echo "[entrypoint] PERINGATAN: password OpenCode tidak tersedia — OpenCode dilewati, API tetap dijalankan" >&2
  else
    try_start_opencode || true
  fi
fi

# --- 6) Port tambahan dinamis (EXTRA_PORTS) ---------------------------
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
  EXTRA_PORTS_PID=$!
fi

# --- 6b) Backup berkala OpenCode (opsional) ----------------------------
if [ "$OPENCODE_BACKUP_INTERVAL" -gt 0 ] && { [ -n "$OPENCODE_BACKUP_FILE" ] || [ -n "$OPENCODE_BACKUP_HOOK" ]; }; then
  (
    trap 'exit 0' TERM INT
    while true; do
      sleep "$OPENCODE_BACKUP_INTERVAL" &
      wait $! || exit 0
      opencode_backup_data interval || true
    done
  ) &
  BACKUP_LOOP_PID=$!
  echo "[entrypoint] backup berkala OpenCode aktif setiap ${OPENCODE_BACKUP_INTERVAL}s"
fi

# --- 7) Auto-sync repo secara berkala (background) ---------------------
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
        if "$SUPERVISOR_LAUNCHER" --auto-run-projects; then
          printf '%s' "$head" > "$head_file"
        else
          echo "[auto-sync] PERINGATAN: auto-run gagal — head tidak dicatat, ditry lagi siklus berikutnya" >&2
        fi
      fi
    done
  ) &
  AUTO_SYNC_PID=$!
fi

# --- 8) Jalankan supervisor.sh lewat socat di port internal (diawasi) ----------
start_socat() {
  socat "TCP-LISTEN:${SYSTEM_PORT:-8001},bind=127.0.0.1,fork,reuseaddr" \
      "EXEC:$SUPERVISOR_LAUNCHER" &
  SOCAT_PID=$!
}
echo "[entrypoint] Menjalankan supervisor.sh via socat di port internal ${SYSTEM_PORT:-8001} (diawasi)"
start_socat

# --- 9) Pengawasan proses native (tanpa Podman / container image) -------------
# Port publish (${PORT:-8000}) dilayani front-proxy.py native (langkah 1b).
# manager.js (projects/node-project) menjalankan proyek lain (gateway, pingy,
# xray, dan proyek npm/node/python/sh baru) langsung sebagai proses native dan
# hanya me-restart front-proxy bila file front-proxy.py/port di repo berubah.
# Loop ini tidak pernah keluar karena proses anak mati: OpenCode dan
# socat yang mati di-restart di tempat. Sebelumnya loop berhenti saat
# socat mati lalu entrypoint exit 1 — sebagai PID 1, keluarnya berarti
# namespace dibongkar dan OpenCode (yang setsid) ikut mati juga.
# Loop hanya berakhir lewat trap TERM/INT (container stop).

# Trap HUP/TERM/INT sudah dipasang di awal (graceful_shutdown).

SUP_RETRY_AT=0
while true; do
  if [ "$OPENCODE_WANTED" = "1" ] && ! pid_is_alive "$OPENCODE_PID"; then
    echo "[entrypoint] OpenCode berhenti, mencoba restart ..."
    OPENCODE_PID=""
    sleep 2
    if start_opencode; then
      echo "[entrypoint] OpenCode berjalan lagi"
    else
      echo "[entrypoint] PERINGATAN: restart OpenCode gagal; coba lagi setelah jeda" >&2
      if ! pid_is_alive "$OPENCODE_PID"; then
        OPENCODE_PID=""
        rm -f "$OPENCODE_PID_FILE" 2>/dev/null || true
      fi
      sleep 5
    fi
  fi
  if ! pid_is_alive "$SOCAT_PID"; then
    echo "[entrypoint] socat berhenti, mencoba restart ..."
    sleep 2
    start_socat
  fi
  # Watchdog leader supervisor node-project: bila mati, start ulang via
  # auto-run (yang juga me-restart bila hash run.sh berubah). Dibatasi
  # satu percobaan per 30 detik agar tidak spawn berulang saat gagal start.
  SUP_PID=""
  for _pf in "$SYSTEM_REPO_DIR/.system-server/pids/projects-node%2Dproject.pid" "$SYSTEM_REPO_DIR/.system-server/pids/projects-node-project.pid"; do
    if [ -f "$_pf" ]; then SUP_PID="$(awk '{print $1}' "$_pf" 2>/dev/null)"; break; fi
  done
  if [ -z "$SUP_PID" ] || ! pid_is_alive "$SUP_PID"; then
    if [ "$(date +%s)" -ge "$SUP_RETRY_AT" ]; then
      echo "[entrypoint] supervisor node-project tidak berjalan, mencoba start ulang ..."
      "$SUPERVISOR_LAUNCHER" --auto-run-projects || true
      SUP_RETRY_AT=$(( $(date +%s) + 30 ))
    fi
  fi
  sleep 2
done
