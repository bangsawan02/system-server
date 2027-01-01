# syntax=docker/dockerfile:1
# ============================================================================
# System Server — Dockerfile SLIM + auto-install runtime on-demand
#
# Image ramping: hanya utilitas inti server, Python3 dasar, Podman, dan
# binary OpenCode yang baked. Node.js, pip/venv Python, dan deps aux Podman
# (iproute2/nftables) TIDAK baked — supervisor memasangnya on-demand setelah
# publish (Node/Go ke cache /data/toolchains, paket apt via ensure_runtime /
# ensure_packages), jadi image kecil dan tidak mengunduh ulang tiap publish.
# Docker (dockerd) sengaja TIDAK dipasang: di kernel gVisor daemon bisa
# dipaksa naik tetapi `docker run` gagal (runc tidak bisa mount cgroup) —
# runtime container yang dipakai adalah Podman (crun).
# Catatan: binary dockerd/podman di image hanya jadi bahan; daemon hanya
# masuk akal dijalankan di container privileged (docker-compose.yml) dan
# dihidupkan project 00-container, bukan oleh entrypoint itu sendiri.
#
# Binary OpenCode DIUNDUH saat build ke /usr/local/bin/opencode, supaya
# setelah publish container langsung siap tanpa unduhan runtime ataupun
# binary di volume repo. Entrypoint tetap menerima override OPENCODE_BIN
# (mis. binary manual di volume) dan fallback unduhan runtime lama hanya
# bila binary baked tidak ada.
#
# Build args:
#   OPENCODE_VERSION: versi OpenCode yang diunduh saat build (default v2.5.1)
#   OPENCODE_SHA256: pin sha256 tarball rilis (default kosong = tanpa verifikasi)
# ============================================================================
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG TARGETARCH
ARG OPENCODE_VERSION=v2.5.1
ARG OPENCODE_SHA256=

ENV PYTHONUNBUFFERED=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    OPENCODE_VERSION=${OPENCODE_VERSION} \
    PORT=8000 \
    HOST=0.0.0.0 \
    WORKSPACE_DIR=/workspace \
    TOKEN_FILE=/data/server-token \
    TOOLCHAIN_DIR=/data/toolchains \
    PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH}"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# --- Dependensi server inti (ramping; sisanya on-demand via supervisor) -------
# Sengaja TIDAK di sini: gnupg (hanya untuk repo NodeSource), nodejs+npm
# (ensure_runtime mengunduh ke /data/toolchains), python3-pip/python3-venv
# (ensure_runtime memasangnya bila project membutuhkannya), iproute2/nftables
# (ensure_packages supervisor memasangnya saat runtime bila kurang).
# iptables/uidmap/slirp4netns/fuse-overlayfs tidak ditulis eksplisit karena
# itu Depends keras paket podman di Debian — apt tetap memasangnya sebagai
# dependensi podman core yang dipertahankan.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git \
        openssh-server openssh-client \
        bash socat jq tar xz-utils util-linux \
        python3 \
        podman \
        && apt-get clean && rm -rf /var/lib/apt/lists/*

# --- Binary OpenCode: diunduh saat build, publish langsung siap ---------------
RUN set -eu; \
    arch="${TARGETARCH:-}"; \
    if [ -z "$arch" ]; then \
        case "$(uname -m)" in \
            x86_64|amd64) arch=amd64;; \
            aarch64|arm64) arch=arm64;; \
            *) echo "arsitektur tidak didukung untuk OpenCode: $(uname -m)" >&2; exit 1;; \
        esac; \
    fi; \
    case "$arch" in \
        amd64) oc_arch=x64;; \
        arm64) oc_arch=arm64;; \
        *) echo "arsitektur tidak didukung untuk OpenCode: $arch" >&2; exit 1;; \
    esac; \
    oc_version="${OPENCODE_VERSION}"; \
    case "$oc_version" in v*) ;; *) oc_version="v${oc_version}";; esac; \
    url="https://github.com/anomalyco/opencode/releases/download/${oc_version}/opencode-linux-${oc_arch}.tar.gz"; \
    echo "Mengunduh OpenCode ${oc_version} (${oc_arch}) dari ${url}"; \
    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT; \
    curl -fsSL --retry 3 -o "$tmp/opencode.tar.gz" "$url"; \
    if [ -n "${OPENCODE_SHA256:-}" ]; then \
        echo "${OPENCODE_SHA256}  $tmp/opencode.tar.gz" | sha256sum -c -; \
    fi; \
    mkdir -p "$tmp/oc"; tar -xzf "$tmp/opencode.tar.gz" -C "$tmp/oc"; \
    bin="$(find "$tmp/oc" -type f -name opencode | head -n 1)"; \
    [ -n "$bin" ]; \
    install -m 0755 "$bin" /usr/local/bin/opencode; \
    opencode --version

# --- Aplikasi: system server (shell, bukan Python) ---------------------------
WORKDIR /app
COPY supervisor.sh /app/supervisor.sh
COPY entrypoint.sh /entrypoint.sh
COPY repo-sync.sh /app/repo-sync.sh
# front-proxy bukan lagi file image: ia project container ss-front-proxy di
# projects/00-container/front-proxy (repo hasil sync), dijalankan supervisor.

RUN chmod +x /entrypoint.sh /app/supervisor.sh /app/repo-sync.sh \
    && mkdir -p /workspace /data/ssh /root/.ssh /run/sshd \
    && chmod 700 /root/.ssh \
    && touch /workspace/.keep

VOLUME ["/workspace", "/data"]
EXPOSE 8000 22 4096

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${FRONT_PROXY_PORT:-${PORT:-8000}}/healthz" || exit 1

ENTRYPOINT ["/entrypoint.sh"]
