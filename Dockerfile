# syntax=docker/dockerfile:1
# ============================================================================
# System Server — Dockerfile SLIM + auto-install runtime on-demand
#
# Base image hanya berisi inti (Python3, git, curl, ssh, build-essential).
# Node.js, Go, Rust, pip package, dan runtime lainnya di-instal OTOMATIS
# pertama kali sebuah project membutuhkannya (lewat POST /repo/run atau
# /run), lalu di-cache di /data/toolchains agar build berikutnya cepat.
#
# Build args:
#   INSTALL_PYTHON_PACKAGES=1  -> install requirements.txt saat build
# ============================================================================
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG INSTALL_PYTHON_PACKAGES=1

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PORT=8000 \
    HOST=0.0.0.0 \
    WORKSPACE_DIR=/workspace \
    TOKEN_FILE=/data/server-token \
    TOOLCHAIN_DIR=/data/toolchains \
    PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH}"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# --- Paket inti: Python, git, jaringan, ssh, compression, build tools minimal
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
        python3 python3-dev python3-pip python3-venv \
        build-essential make pkg-config \
        && apt-get clean && rm -rf /var/lib/apt/lists/*

# --- Aplikasi: system server --------------------------------------------------
WORKDIR /app
COPY server/requirements.txt /app/server/requirements.txt
RUN if [ "$INSTALL_PYTHON_PACKAGES" = "1" ]; then \
        pip3 install --break-system-packages --root-user-action=ignore -r /app/server/requirements.txt; \
    fi

COPY server/system_server.py /app/server/system_server.py
COPY entrypoint.sh /entrypoint.sh

RUN chmod +x /entrypoint.sh /app/server/system_server.py \
    && mkdir -p /workspace /data/ssh /root/.ssh /run/sshd \
    && chmod 700 /root/.ssh \
    && touch /workspace/.keep

VOLUME ["/workspace", "/data"]
EXPOSE 8000 22

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8000}/healthz" || exit 1

ENTRYPOINT ["/entrypoint.sh"]
CMD ["python3", "-u", "/app/server/system_server.py"]
