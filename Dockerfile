# syntax=docker/dockerfile:1
# ============================================================================
# System Server — container maksimal (privileged-friendly, semua tool utama)
# Base: Debian 12 slim. Build args bisa dimatikan untuk image lebih kecil:
#   --build-arg INSTALL_JAVA=0 --build-arg INSTALL_GO=0 --build-arg INSTALL_RUST=0
#   --build-arg INSTALL_BROWSER=0 (default) / =1 untuk Chromium
# ============================================================================
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG NODE_MAJOR=22
ARG INSTALL_GO=1
ARG INSTALL_JAVA=1
ARG INSTALL_RUST=0
ARG INSTALL_BROWSER=0
ARG INSTALL_PYTHON_PACKAGES=1

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PORT=8000 \
    HOST=0.0.0.0 \
    WORKSPACE_DIR=/workspace \
    TOKEN_FILE=/data/server-token \
    PATH="/usr/local/go/bin:/root/.cargo/bin:${PATH}"

# --- Paket inti: shell, jaringan, SSH, file, arsip, monitoring --------------
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl wget git gnupg lsb-release locales tzdata sudo \
        openssl sshpass rsync \
        bash bash-completion less vim nano \
        procps psmisc htop iotop sysstat util-linux \
        iproute2 iputils-ping dnsutils net-tools netcat-openbsd socat nmap tcpdump \
        strace ltrace gdb \
        openssh-server openssh-client \
        coreutils findutils grep sed gawk diffutils patch \
        file tree jq procps \
        zip unzip tar gzip bzip2 xz-utils zstd p7zip-full \
        sqlite3 \
        ffmpeg imagemagick \
        libffi-dev libssl-dev libxml2-dev libxslt1-dev zlib1g-dev \
        libpng-dev libjpeg-dev libpq-dev default-libmysqlclient-dev \
        && apt-get clean && rm -rf /var/lib/apt/lists/*

# --- Build toolchain ---------------------------------------------------------
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential gcc g++ make cmake ninja-build pkg-config \
        autoconf automake libtool \
        python3 python3-dev python3-pip python3-venv pipx \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# --- Node.js 22 LTS (NodeSource) ---------------------------------------------
RUN curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean && rm -rf /var/lib/apt/lists/* \
    && (corepack enable || true)

# --- Go / Java / Rust / Browser (opsional via build-arg) ---------------------
RUN if [ "$INSTALL_GO" = "1" ]; then \
        apt-get update && apt-get install -y --no-install-recommends golang-go \
        && apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi

RUN if [ "$INSTALL_JAVA" = "1" ]; then \
        apt-get update && apt-get install -y --no-install-recommends \
            default-jdk-headless maven \
        && apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi

RUN if [ "$INSTALL_RUST" = "1" ]; then \
        apt-get update && apt-get install -y --no-install-recommends cargo rustc \
        && apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi

RUN if [ "$INSTALL_BROWSER" = "1" ]; then \
        apt-get update && apt-get install -y --no-install-recommends \
            chromium fonts-liberation fonts-noto-cjk \
        && apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi

# --- Docker CLI + daemon + Compose (untuk Docker-in-Docker saat privileged) --
RUN apt-get update && apt-get install -y --no-install-recommends docker.io \
    && apt-get clean && rm -rf /var/lib/apt/lists/* \
    && arch="$(uname -m)" \
    && case "$arch" in \
         x86_64|aarch64|arm64) ;; \
         *) echo "arsitektur tidak didukung untuk docker-compose binary: $arch" && exit 1 ;; \
       esac \
    && if [ "$arch" = "arm64" ]; then arch=aarch64; fi \
    && curl -fsSL "https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-${arch}" \
         -o /usr/local/bin/docker-compose \
    && chmod +x /usr/local/bin/docker-compose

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
