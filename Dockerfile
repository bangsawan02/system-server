# syntax=docker/dockerfile:1
# ============================================================================
# System Server — Dockerfile SLIM + auto-install runtime on-demand
#
# Base image hanya berisi inti shell + alat jaringan/build. Python, Node.js,
# Go, Rust, pip, dan runtime lainnya di-instal OTOMATIS pertama kali sebuah
# project membutuhkannya (lewat POST /repo/run), lalu di-cache di
# /data/toolchains agar build berikutnya cepat.
#
# Build args:
#   INSTALL_PYTHON_PACKAGES=0 -> diabaikan (server tidak lagi pakai Python)
# ============================================================================
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive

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

# --- Paket inti: shell, jaringan, ssh, compression, build tools minimal ---
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl wget git gnupg lsb-release tzdata sudo \
        openssh-server openssh-client \
        bash bash-completion less vim nano \
        procps psmisc util-linux \
        iproute2 iputils-ping dnsutils net-tools netcat-openbsd socat \
        coreutils findutils grep sed gawk diffutils patch \
        file tree jq \
        zip unzip tar gzip bzip2 xz-utils zstd \
        sqlite3 \
        build-essential make pkg-config \
        && apt-get clean && rm -rf /var/lib/apt/lists/*

# --- Aplikasi: system server (shell, bukan Python) ---------------------------
WORKDIR /app
COPY system-server.sh /app/system-server.sh
COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh /app/system-server.sh \
    && mkdir -p /workspace /data/ssh /root/.ssh /run/sshd \
    && chmod 700 /root/.ssh \
    && touch /workspace/.keep

VOLUME ["/workspace", "/data"]
EXPOSE 8000 22

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8000}/healthz" || exit 1

ENTRYPOINT ["/entrypoint.sh"]
CMD ["/app/system-server.sh"]
