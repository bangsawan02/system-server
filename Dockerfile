# syntax=docker/dockerfile:1
# ============================================================================
# System Server — Dockerfile SLIM + auto-install runtime on-demand
#
# Image memasang utilitas server, Python, Node.js, dan Podman langsung saat
# build, agar project container (projects/00-container) tidak perlu apt-get
# saat container start. Docker (dockerd) sengaja TIDAK dipasang: di kernel
# gVisor daemon bisa dipaksa naik tetapi `docker run` gagal (runc tidak bisa
# mount cgroup) — runtime container yang dipakai adalah Podman (crun).
# Go, compiler, dan toolchain tambahan tidak dipasang saat build; runtime
# yang didukung dipasang otomatis ketika project membutuhkannya.
# Catatan: binary dockerd/podman di image hanya jadi bahan; daemon hanya
# masuk akal dijalankan di container privileged (docker-compose.yml) dan
# dihidupkan project 00-container, bukan oleh entrypoint itu sendiri.
#
# Binary OpenCode TIDAK dipasang di image: binary-nya disimpan di project
# gateway eksternal di repo hasil sync, yaitu
# $SYSTEM_REPO_DIR/projects/00-container/gateway/opencode/opencode (di volume /workspace),
# dan dijalankan oleh entrypoint.sh dari path tersebut.
#
# Build args:
#   NODE_MAJOR: versi Node.js bawaan (default 22)
# ============================================================================
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG NODE_MAJOR=22

ENV PYTHONUNBUFFERED=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PORT=8000 \
    HOST=0.0.0.0 \
    WORKSPACE_DIR=/workspace \
    TOKEN_FILE=/data/server-token \
    TOOLCHAIN_DIR=/data/toolchains \
    PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH}"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# --- Dependensi server dan runtime bawaan -----------------------------------
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git gnupg \
        openssh-server openssh-client \
        bash socat jq tar xz-utils util-linux \
        python3 python3-pip python3-venv \
        iproute2 iptables nftables uidmap slirp4netns fuse-overlayfs \
        podman \
        && apt-get clean && rm -rf /var/lib/apt/lists/*

# --- Runtime Node.js bawaan untuk project yang tidak perlu versi khusus -------
RUN mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
        | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
        > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# --- Aplikasi: system server (shell, bukan Python) ---------------------------
WORKDIR /app
COPY system-server.sh /app/system-server.sh
COPY entrypoint.sh /entrypoint.sh
COPY repo-sync.sh /app/repo-sync.sh
COPY front-proxy.py /app/front-proxy.py

RUN chmod +x /entrypoint.sh /app/system-server.sh /app/repo-sync.sh \
    && mkdir -p /workspace /data/ssh /root/.ssh /run/sshd \
    && chmod 700 /root/.ssh \
    && touch /workspace/.keep

VOLUME ["/workspace", "/data"]
EXPOSE 8000 22 4096

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8000}/healthz" || exit 1

ENTRYPOINT ["/entrypoint.sh"]
