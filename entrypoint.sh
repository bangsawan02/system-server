#!/usr/bin/env bash
# Entrypoint: siapkan token, SSH (opsional), Docker daemon (opsional),
# lalu exec perintah utama (default: system server).
set -u

TOKEN_FILE="${TOKEN_FILE:-/data/server-token}"

# --- 1) Token -----------------------------------------------------------------
# SERVER_TOKEN dari environment menang. Kalau kosong, buat/baca dari file
# di volume /data supaya persisten antar-restart.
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

# --- 2) SSH -------------------------------------------------------------------
if [ "${START_SSHD:-1}" = "1" ]; then
  mkdir -p /run/sshd /data/ssh /root/.ssh
  chmod 700 /root/.ssh
  # Host key persisten di /data/ssh
  for type in ed25519 rsa ecdsa; do
    key="/data/ssh/ssh_host_${type}_key"
    if [ ! -f "$key" ]; then
      ssh-keygen -q -t "$type" -f "$key" -N '' || true
    fi
    cp -a "/data/ssh/ssh_host_${type}_key" "/data/ssh/ssh_host_${type}_key.pub" /etc/ssh/ 2>/dev/null || true
  done
  # authorized_keys persisten: taruh public key di ./data/authorized_keys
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
  /usr/sbin/sshd 2>/dev/null && echo "[entrypoint] sshd berjalan" \
    || echo "[entrypoint] PERINGATAN: sshd gagal start" >&2
else
  echo "[entrypoint] START_SSHD=0 — SSH dimatikan"
fi

# --- 3) Docker-in-Docker (butuh --privileged) ---------------------------------
if [ "${START_DOCKERD:-0}" = "1" ]; then
  if docker info >/dev/null 2>&1; then
    echo "[entrypoint] Docker sudah bisa diakses (socket host?)"
  else
    echo "[entrypoint] Menyalakan dockerd (storage vfs, log: /data/dockerd.log) ..."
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

# --- 4) Jalankan perintah utama ------------------------------------------------
echo "[entrypoint] exec: $*"
exec "$@"
