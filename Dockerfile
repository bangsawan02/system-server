# ============================================================================
# System Server — Ubuntu Jammy (native Node.js + npm, tanpa Podman / image)
#
# Berisi:
# - Paket dasar OS: bash, curl, git, openssh, socat, jq, tar, xz, python3
# - Node.js 22 LTS + npm (diunduh saat build ke /usr/local)
# - Binary OpenCode (diunduh saat build ke /usr/local/bin/opencode)
# - Control plane: supervisor.sh, entrypoint.sh, repo-sync.sh, front-proxy.py
#
# Tidak ada Podman, tidak ada Docker-in-Docker, tidak ada build/import image
# tambahan saat runtime. Semua proyek di projects/00-container/ dijalankan
# langsung sebagai proses native oleh manager.js (via npm scripts).
#
# Build args:
#   NODE_VERSION: major versi Node.js yang diunduh saat build (default 22)
#   OPENCODE_VERSION: versi OpenCode yang diunduh saat build (default v2.5.1)
#   OPENCODE_SHA256: pin sha256 tarball rilis (default kosong = tanpa verifikasi)
# ============================================================================
FROM ubuntu:jammy

ARG DEBIAN_FRONTEND=noninteractive
ARG TARGETARCH
ARG NODE_VERSION=22
ARG OPENCODE_VERSION=v2.5.1
ARG OPENCODE_SHA256=

ENV PYTHONUNBUFFERED=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    NODE_VERSION=${NODE_VERSION} \
    OPENCODE_VERSION=${OPENCODE_VERSION} \
    PORT=8000 \
    HOST=0.0.0.0 \
    WORKSPACE_DIR=/workspace \
    TOKEN_FILE=/data/server-token \
    TOOLCHAIN_DIR=/data/toolchains \
    PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH}"

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# --- Dependensi OS inti (tanpa Podman/crun/conmon/uidmap/slirp4netns) --------
RUN --mount=type=cache,target=/var/cache/apt/archives,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git \
        openssh-server openssh-client \
        bash socat jq tar xz-utils util-linux \
        python3

# --- Node.js + npm: diunduh saat build ke /usr/local -------------------------
# Ubuntu Jammy default apt nodejs terlalu lama (v12); pasang rilis resmi
# nodejs.org agar proyek JS/npm (pingy, manager.js, proyek baru) langsung siap.
RUN --mount=type=cache,target=/root/.cache/node-dl,sharing=locked \
    set -eu; \
    arch="${TARGETARCH:-}"; \
    if [ -z "$arch" ]; then \
        case "$(uname -m)" in \
            x86_64|amd64) arch=amd64;; \
            aarch64|arm64) arch=arm64;; \
            *) echo "arsitektur tidak didukung untuk Node.js: $(uname -m)" >&2; exit 1;; \
        esac; \
    fi; \
    case "$arch" in \
        amd64) node_arch=x64;; \
        arm64) node_arch=arm64;; \
        *) echo "arsitektur tidak didukung untuk Node.js: $arch" >&2; exit 1;; \
    esac; \
    major="${NODE_VERSION%%.*}"; \
    case "$major" in ''|*[!0-9]*) major=22;; esac; \
    ver="$(curl -fsSL --retry 3 "https://nodejs.org/dist/index.json" \
        | jq -r --arg p "v${major}." '[.[] | select(.version | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$")) | select(.version | startswith($p))] | .[0].version // empty')"; \
    [ -n "$ver" ] && [ "$ver" != "null" ]; \
    cache_tar="/root/.cache/node-dl/node-${ver}-linux-${node_arch}.tar.xz"; \
    if [ -s "$cache_tar" ]; then \
        echo "Memakai tarball Node.js dari cache build: $cache_tar"; \
    else \
        url="https://nodejs.org/dist/${ver}/node-${ver}-linux-${node_arch}.tar.xz"; \
        echo "Mengunduh Node.js ${ver} (${node_arch}) dari ${url}"; \
        curl -fsSL --retry 3 -o "$cache_tar.tmp" "$url"; \
        mv "$cache_tar.tmp" "$cache_tar"; \
    fi; \
    tar -xJf "$cache_tar" -C /usr/local --strip-components=1; \
    node --version && npm --version

# --- Binary OpenCode: diunduh saat build, publish langsung siap ---------------
RUN --mount=type=cache,target=/root/.cache/opencode-dl,sharing=locked \
    set -eu; \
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
    cache_tgz="/root/.cache/opencode-dl/opencode-${oc_version}-linux-${oc_arch}.tar.gz"; \
    if [ -s "$cache_tgz" ]; then \
        echo "Memakai tarball OpenCode dari cache build: $cache_tgz"; \
    else \
        echo "Mengunduh OpenCode ${oc_version} (${oc_arch}) dari ${url}"; \
        curl -fsSL --retry 3 -o "$cache_tgz.tmp" "$url"; \
        mv "$cache_tgz.tmp" "$cache_tgz"; \
    fi; \
    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT; \
    if [ -n "${OPENCODE_SHA256:-}" ]; then \
        echo "${OPENCODE_SHA256}  $cache_tgz" | sha256sum -c -; \
    fi; \
    mkdir -p "$tmp/oc"; tar -xzf "$cache_tgz" -C "$tmp/oc"; \
    bin="$(find "$tmp/oc" -type f -name opencode | head -n 1)"; \
    [ -n "$bin" ]; \
    install -m 0755 "$bin" /usr/local/bin/opencode; \
    opencode --version

# --- Aplikasi: system server + front-proxy native -----------------------------
WORKDIR /app
COPY supervisor.sh /app/supervisor.sh
COPY entrypoint.sh /entrypoint.sh
COPY repo-sync.sh /app/repo-sync.sh
COPY projects/00-container/front-proxy/front-proxy.py /app/front-proxy.py

RUN chmod +x /entrypoint.sh /app/supervisor.sh /app/repo-sync.sh \
    && mkdir -p /workspace /data/ssh /root/.ssh /run/sshd \
    && chmod 700 /root/.ssh \
    && touch /workspace/.keep

VOLUME ["/workspace", "/data"]
EXPOSE 8000 22 4096

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
    CMD curl -fsS "http://127.0.0.1:${FRONT_PROXY_PORT:-${PORT:-8000}}/healthz" || exit 1

ENTRYPOINT ["/entrypoint.sh"]
