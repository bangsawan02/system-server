#!/usr/bin/env bash
# Entrypoint system-server (shell-only)
# 1. Siapkan token dan sync repo project
# 2. Nyalakan SSHD (opsional)
# 3. Nyalakan dockerd di dalam container (opsional, butuh privileged)
# 4. Jalankan system-server.sh lewat socat (satu proses per koneksi HTTP)
set -u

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
  /app/system-server.sh --auto-run-projects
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
  mkdir -p /etc/ssh/sshd_config.d
  /usr/sbin/sshd && echo "[entrypoint] sshd berjalan" \
    || echo "[entrypoint] PERINGATAN: sshd gagal start" >&2
else
  echo "[entrypoint] START_SSHD=0 — SSH dimatikan"
fi

# --- 4) Docker-in-Docker (butuh --privileged) -------------------------------
if [ "${START_DOCKERD:-0}" = "1" ]; then
  if docker info >/dev/null 2>&1; then
    echo "[entrypoint] Docker sudah bisa diakses"
  else
    echo "[entrypoint] Menyalakan dockerd (log: /data/dockerd.log) ..."
    dockerd --storage-driver=vfs \
      --host=unix:///var/run/docker.sock \
      --host=tcp://127.0.0.1:2375 \
      > /data/dockerd.log 2>&1 &
    for i in $(seq 1 30); do
      docker info >/dev/null 2>&1 && break
      sleep 1
    done
    docker info >/dev/null 2>&1 \
      && echo "[entrypoint] dockerd berjalan" \
      || echo "[entrypoint] PERINGATAN: dockerd belum siap, cek /data/dockerd.log" >&2
  fi
fi

# --- 5) Jalankan system-server.sh lewat socat -------------------------------
echo "[entrypoint] exec system-server.sh via socat di port ${PORT:-8000}"
exec socat "TCP-LISTEN:${PORT:-8000},bind=${HOST:-0.0.0.0},fork,reuseaddr" \
    EXEC:/app/system-server.sh
