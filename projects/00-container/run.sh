#!/usr/bin/env bash
# Project 00-container — supervisor container runtime berbasis Podman.
# Rencana arsitektur: system-server sendiri TIDAK lagi menjalankan project
# secara native satu per satu; ia hanya menyalakan supervisor ini, dan
# project-project berjalan SEBAGAI CONTAINER di dalam Podman.
#
# Pengecualian penting: OpenCode server tetap di LUAR Podman (native,
# dijalankan entrypoint seperti sebelumnya, binary di
# projects/00-container/gateway/opencode/opencode) agar tidak berpengaruh
# apa pun ke sesi/agent yang dilayaninya. Yang masuk Podman adalah:
#   - ss-gateway : proxy /oc (:5055) -> opencode native (127.0.0.1:4096)
#   - ss-xray    : proxy Xray (:443, host network)
#   - ss-pingy   : Pingy Lite report website (:5056, host network)
# Semuanya host-network, jadi "berbicara" ke loopback yang sama persis
# seperti proses native sebelumnya.
#
# Transisi aman: bila port native (5055/443) sudah dipakai proses lama,
# container terkait DILEWATI (log "transisi"). Setelah image di-rebuild
# dengan auto-run yang hanya menyalakan supervisor ini, port-port itu
# bebas dan container langsung diambil alih supervisor.
#
# Runtime dipasang on-demand dan di-cache di state persisten
# (${CONTAINER_STATE_DIR:-/data/container-runtime},
# ${TOOLCHAIN_DIR:-/data/toolchains}), mengikuti pola projects/xray.
# Script ini leader pidfile system-server: HARUS tetap hidup sebagai
# supervisor (restart service/container yang mati), bukan exit.
#
# Jalur dockerd eksperimental ("paksa naik" via mount-namespace cgroup di
# gVisor) tetap tersedia lewat ENABLE_DOCKERD=1; default 0 dan docker
# tidak baked di image karena `docker run` gagal di gVisor.
#
# Env override:
#   ENABLE_PODMAN=1             podman service (default 1)
#   ENABLE_PROJECT_CONTAINERS=1 jalankan ss-gateway/ss-xray/ss-pingy (default 1)
#   ENABLE_PINGY=1              jalankan ss-pingy (default 1)
#   PINGY_PORT=5056             port ss-pingy (default 5056)
#   PINGY_TOKEN                 token API ss-pingy (default: teruskan SERVER_TOKEN)
#   ENABLE_DOCKERD=0            dockerd eksperimen (default 0)
#   DOCKER_STORAGE_DIR          data-root dockerd (default /data/docker)
#   PODMAN_STORAGE_DIR          storage podman (default /data/containers/storage)
#   MIN_MEM_MB                  guardrail OOM kasar (default 1024)
set -u

log() { printf '[00-container] %s\n' "$*" >&2; }

STATE_DIR="${CONTAINER_STATE_DIR:-/data/container-runtime}"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/data/toolchains}"
BUNDLE_DIR="$TOOLCHAIN_DIR/container-runtime"
REPO_DIR="${SYSTEM_REPO_DIR:-/workspace/system-server-repo}"
GW_DIR="$REPO_DIR/projects/00-container/gateway"
XR_DIR="$REPO_DIR/projects/00-container/xray"
PG_DIR="$REPO_DIR/projects/00-container/pingy"
DOCKER_DATA="${DOCKER_STORAGE_DIR:-/data/docker}"
PODMAN_ROOT_DIR="${PODMAN_STORAGE_DIR:-/data/containers/storage}"
PODMAN_RUNROOT="/run/podman-run"
DOCKER_SOCK="/run/docker.sock"
PODMAN_SOCK="/run/podman/podman.sock"
PODMANW="$STATE_DIR/bin/podmanw"
ENABLE_DOCKERD="${ENABLE_DOCKERD:-0}"
ENABLE_PODMAN="${ENABLE_PODMAN:-1}"
ENABLE_PROJECT_CONTAINERS="${ENABLE_PROJECT_CONTAINERS:-1}"
ENABLE_PINGY="${ENABLE_PINGY:-1}"
PINGY_PORT="${PINGY_PORT:-5056}"
MIN_MEM_MB="${MIN_MEM_MB:-1024}"

mkdir -p "$STATE_DIR/bin" "$STATE_DIR/run" "$BUNDLE_DIR" 2>/dev/null || true

# Satu instance supervisor saja (lock dipegang leader sampai mati).
exec 9>"$STATE_DIR/run/supervisor.lock"
if ! flock -n 9; then log "instance lain sudah berjalan (lock), keluar"; exit 0; fi

IS_GVISOR=0
grep -qi gvisor /proc/version 2>/dev/null && IS_GVISOR=1
[ "$IS_GVISOR" = "1" ] && log "kernel gVisor terdeteksi: mode sandbox (storage vfs, podman cgroups=disabled, network host)"

mem_available_mb() {
    awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 999999
}
mem_ok() { [ "$(mem_available_mb)" -ge "$MIN_MEM_MB" ]; }

port_listening() { # port
    local hex; hex="$(printf '%04X' "$1")"
    awk -v p=":$hex" '$2 ~ p"$" && $4 == "0A" {f=1} END {exit !f}' /proc/net/tcp /proc/net/tcp6 2>/dev/null
}

# --- 1) Pastikan paket runtime ada (idempotent) ------------------------------
ensure_packages() {
    local missing=""
    command -v podman >/dev/null 2>&1 || missing="$missing podman"
    [ "$ENABLE_DOCKERD" = "1" ] && { command -v dockerd >/dev/null 2>&1 || missing="$missing docker.io"; }
    command -v crun >/dev/null 2>&1 || missing="$missing crun"
    command -v ip >/dev/null 2>&1 || missing="$missing iproute2"
    command -v nft >/dev/null 2>&1 || missing="$missing nftables"
    [ -x /usr/sbin/iptables-legacy ] || command -v iptables >/dev/null 2>&1 || missing="$missing iptables"
    command -v newuidmap >/dev/null 2>&1 || missing="$missing uidmap"
    command -v slirp4netns >/dev/null 2>&1 || missing="$missing slirp4netns"
    [ -n "$missing" ] || return 0
    log "memasang paket runtime:$missing"
    mem_ok || log "peringatan: MemAvailable rendah ($(mem_available_mb) MB < $MIN_MEM_MB MB), tetap lanjut install (I/O, bukan RAM)"
    apt-get update -qq >/dev/null 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $missing \
        >/dev/null 2>&1 || { log "gagal memasang paket:$missing"; return 1; }
    log "paket runtime terpasang"
}

setup_iptables_shim() {
    [ -x /usr/sbin/iptables-legacy ] || return 0
    ln -sf /usr/sbin/iptables-legacy "$STATE_DIR/bin/iptables" 2>/dev/null || true
    ln -sf /usr/sbin/ip6tables-legacy "$STATE_DIR/bin/ip6tables" 2>/dev/null || true
    export PATH="$STATE_DIR/bin:$PATH"
}

# --- 2) Deteksi storage driver SEKALI, simpan di state (jangan berganti) -----
detect_storage_driver() {
    local f="$STATE_DIR/storage-driver"
    if [ -s "$f" ]; then cat "$f"; return; fi
    local drv="vfs"
    if [ "$IS_GVISOR" != "1" ]; then
        local t="$STATE_DIR/.overlay-probe"; mkdir -p "$t"/{lower,upper,work,merged} 2>/dev/null
        if unshare -m bash -c "mount -t overlay overlay -o lowerdir=$t/lower,upperdir=$t/upper,workdir=$t/work $t/merged 2>/dev/null" 2>/dev/null; then
            drv="overlay"
        fi
        rm -rf "$t" 2>/dev/null || true
    fi
    printf '%s' "$drv" > "$f" 2>/dev/null || true
    log "storage driver dipilih: $drv (tersimpan di $f)"
    printf '%s' "$drv"
}

# --- 3) File bantu untuk project konsumen ------------------------------------
write_helpers() {
    local drv="$1"
    cat > "$STATE_DIR/bin/podmanw" <<EOF
#!/bin/sh
# Wrapper podman dengan root/storage tetap. Container project di sandbox
# dijalankan dengan: podmanw run -d --network host --cgroups=disabled ...
exec /usr/bin/podman --root "$PODMAN_ROOT_DIR" --runroot "$PODMAN_RUNROOT" --storage-driver "$drv" "\$@"
EOF
    cat > "$STATE_DIR/env.sh" <<EOF
# Sumber oleh run.sh project lain: . ${STATE_DIR}/env.sh
export CONTAINER_STATE_DIR="${STATE_DIR}"
export CONTAINER_STORAGE_DRIVER="${drv}"
export DOCKER_HOST="unix://${DOCKER_SOCK}"
export PODMAN_SOCK="unix://${PODMAN_SOCK}"
export PATH="${STATE_DIR}/bin:\$PATH"
EOF
    chmod +x "$STATE_DIR/bin/podmanw" 2>/dev/null || true
    if [ "$IS_GVISOR" = "1" ]; then : > "$STATE_DIR/cgroups-disabled"; else rm -f "$STATE_DIR/cgroups-disabled"; fi
}

wait_socket() { # path timeout_detik [pid]
    local p="$1" n="$2" pid="${3:-}" i=0
    while [ $i -lt "$n" ]; do
        [ -S "$p" ] && return 0
        [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null && return 1
        sleep 1; i=$((i+1))
    done
    return 1
}

# --- 4) Dockerd eksperimen: langsung di host asli, "dipaksa" di gVisor --------
DOCKER_PID=""; PODMAN_PID=""
start_dockerd() {
    [ "$ENABLE_DOCKERD" = "1" ] || return 0
    command -v dockerd >/dev/null 2>&1 || { log "dockerd tidak ditemukan, dilewati"; return 1; }
    mkdir -p "$DOCKER_DATA" /run/docker-exec 2>/dev/null || true
    if [ "$IS_GVISOR" = "1" ]; then
        log "memaksa dockerd naik via mount-namespace cgroup (data-root $DOCKER_DATA)"
        DOCKER_DATA="$DOCKER_DATA" DOCKER_SOCK="$DOCKER_SOCK" unshare -m bash -c '
            mount -t tmpfs tmpfs /sys/fs/cgroup 2>/dev/null || exit 1
            mkdir -p /sys/fs/cgroup/{cpu,cpuacct,memory,cpuset,devices,pids}
            for c in devices pids cpu cpuacct memory cpuset; do
                mount -t cgroup -o $c none /sys/fs/cgroup/$c 2>/dev/null || true
            done
            exec dockerd --storage-driver=vfs --data-root="$DOCKER_DATA" --exec-root=/run/docker-exec --host="unix://$DOCKER_SOCK" --bridge=none --iptables=false --ip-forward=false --ip-masq=false
        ' >>"$STATE_DIR/dockerd.log" 2>&1 &
        DOCKER_PID=$!
    else
        log "menyalakan dockerd normal (data-root $DOCKER_DATA)"
        dockerd --data-root="$DOCKER_DATA" --host="unix://$DOCKER_SOCK" >>"$STATE_DIR/dockerd.log" 2>&1 &
        DOCKER_PID=$!
    fi
    if wait_socket "$DOCKER_SOCK" 30 "$DOCKER_PID"; then
        log "dockerd siap di $DOCKER_SOCK (pid $DOCKER_PID)"
        return 0
    fi
    log "dockerd belum siap dalam 30 dtk (pid $DOCKER_PID); biarkan supervisor mencoba lagi"
    return 1
}

# --- 5) Podman service (API socket) -------------------------------------------
start_podman() {
    [ "$ENABLE_PODMAN" = "1" ] || return 0
    command -v podman >/dev/null 2>&1 || { log "podman tidak ditemukan, dilewati"; return 1; }
    mkdir -p "$(dirname "$PODMAN_SOCK")" "$PODMAN_ROOT_DIR" "$PODMAN_RUNROOT" 2>/dev/null || true
    log "menyalakan podman service (storage $PODMAN_STORAGE_DRIVER, root $PODMAN_ROOT_DIR)"
    podman --root "$PODMAN_ROOT_DIR" --runroot "$PODMAN_RUNROOT" \
        --storage-driver "$PODMAN_STORAGE_DRIVER" \
        system service --time=0 "unix://$PODMAN_SOCK" >>"$STATE_DIR/podman-service.log" 2>&1 &
    PODMAN_PID=$!
    if wait_socket "$PODMAN_SOCK" 20 "$PODMAN_PID"; then
        log "podman service siap di $PODMAN_SOCK (pid $PODMAN_PID)"
        return 0
    fi
    log "podman service belum siap; supervisor akan mencoba lagi"
    return 1
}

# --- 6) Container project: gateway + xray + pingy (OpenCode tetap native) -----
RUN_FLAGS=(--network host)
GW_SKIP_LOGGED=0; XR_SKIP_LOGGED=0; PG_SKIP_LOGGED=0
container_running() {
    [ "$("$PODMANW" inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}
build_image_if_missing() { # tag context containerfile
    local tag="$1" ctx="$2" cf="$3" iso="" now last
    "$PODMANW" image exists "$tag" 2>/dev/null && return 0
    # Guardrail OOM + anti-spam: build paling sering satu kali per 5 menit
    # per percobaan; build ditolak bila MemAvailable di bawah ambang.
    last="$(cat "$STATE_DIR/last-build-attempt" 2>/dev/null || echo 0)"
    now="$(date +%s)"
    [ $((now - last)) -lt 300 ] && { log "build $tag dilewati (percobaan <5 menit lalu)"; return 1; }
    printf '%s' "$now" > "$STATE_DIR/last-build-attempt" 2>/dev/null || true
    if ! mem_ok; then log "build $tag DITOLAK: MemAvailable $(mem_available_mb) MB < $MIN_MEM_MB MB"; return 1; fi
    [ -f "$STATE_DIR/cgroups-disabled" ] && iso="--isolation chroot"
    log "build image $tag dari $ctx"
    # shellcheck disable=SC2086 -- $iso sengaja dipecah kata
    "$PODMANW" build $iso -f "$cf" -t "$tag" "$ctx" >>"$STATE_DIR/build.log" 2>&1 \
        || { log "build $tag GAGAL, lihat $STATE_DIR/build.log"; return 1; }
    log "image $tag siap"
}

ensure_gateway_container() {
    local name="ss-gateway" img="localhost/ss-gateway:latest"
    [ "$ENABLE_PROJECT_CONTAINERS" = "1" ] || return 0
    [ -x "$PODMANW" ] || return 0
    container_running "$name" && return 0
    if port_listening 5055; then
        if [ "$GW_SKIP_LOGGED" != "1" ]; then
            log "container gateway dilewati: port 5055 sudah dipakai proses native (transisi)"
            GW_SKIP_LOGGED=1
        fi
        return 0
    fi
    GW_SKIP_LOGGED=0
    [ -f "$GW_DIR/Containerfile" ] || { log "Containerfile gateway tidak ada di $GW_DIR"; return 1; }
    build_image_if_missing "$img" "$GW_DIR" "$GW_DIR/Containerfile" || return 1
    log "menjalankan container gateway (proxy ke opencode native 127.0.0.1:4096)"
    "$PODMANW" run -d --name "$name" "${RUN_FLAGS[@]}" \
        -e GATEWAY_PORT=5055 -e OPENCODE_UPSTREAM=http://127.0.0.1:4096 \
        "$img" >>"$STATE_DIR/container.log" 2>&1 \
        || { log "gagal menjalankan $name, lihat $STATE_DIR/container.log"; return 1; }
    log "container $name berjalan"
}

ensure_xray_container() {
    local name="ss-xray" img="localhost/ss-xray:latest" port="${XRAY_PORT:-443}"
    [ "$ENABLE_PROJECT_CONTAINERS" = "1" ] || return 0
    [ -x "$PODMANW" ] || return 0
    container_running "$name" && return 0
    if port_listening "$port"; then
        if [ "$XR_SKIP_LOGGED" != "1" ]; then
            log "container xray dilewati: port $port sudah dipakai proses native (transisi)"
            XR_SKIP_LOGGED=1
        fi
        return 0
    fi
    XR_SKIP_LOGGED=0
    [ -f "$XR_DIR/Containerfile" ] || { log "Containerfile xray tidak ada di $XR_DIR"; return 1; }
    build_image_if_missing "$img" "$XR_DIR" "$XR_DIR/Containerfile" || return 1
    mkdir -p /data/xray /data/toolchains/xray 2>/dev/null || true
    log "menjalankan container xray (host network, port $port)"
    "$PODMANW" run -d --name "$name" "${RUN_FLAGS[@]}" \
        -e XRAY_DATA_DIR=/data/xray -e TOOLCHAIN_DIR=/data/toolchains -e XRAY_PORT="$port" \
        -v /data/xray:/data/xray -v /data/toolchains/xray:/data/toolchains/xray \
        "$img" >>"$STATE_DIR/container.log" 2>&1 \
        || { log "gagal menjalankan $name, lihat $STATE_DIR/container.log"; return 1; }
    log "container $name berjalan"
}

ensure_pingy_container() {
    local name="ss-pingy" img="localhost/ss-pingy:latest" port="${PINGY_PORT:-5056}"
    [ "$ENABLE_PROJECT_CONTAINERS" = "1" ] || return 0
    [ "$ENABLE_PINGY" = "1" ] || return 0
    [ -x "$PODMANW" ] || return 0
    container_running "$name" && return 0
    if port_listening "$port"; then
        if [ "$PG_SKIP_LOGGED" != "1" ]; then
            log "container pingy dilewati: port $port sudah dipakai proses native (transisi)"
            PG_SKIP_LOGGED=1
        fi
        return 0
    fi
    PG_SKIP_LOGGED=0
    [ -f "$PG_DIR/Containerfile" ] || { log "Containerfile pingy tidak ada di $PG_DIR"; return 1; }
    build_image_if_missing "$img" "$PG_DIR" "$PG_DIR/Containerfile" || return 1
    log "menjalankan container pingy (report website, port $port)"
    "$PODMANW" run -d --name "$name" "${RUN_FLAGS[@]}" \
        -e PINGY_PORT="$port" -e PINGY_TOKEN="${PINGY_TOKEN:-${SERVER_TOKEN:-}}" \
        "$img" >>"$STATE_DIR/container.log" 2>&1 \
        || { log "gagal menjalankan $name, lihat $STATE_DIR/container.log"; return 1; }
    log "container $name berjalan"
}

ensure_project_containers() {
    [ "$ENABLE_PROJECT_CONTAINERS" = "1" ] || return 0
    ensure_gateway_container || true
    ensure_xray_container || true
    ensure_pingy_container || true
}

stop_children() {
    if [ -x "$PODMANW" ]; then
        "$PODMANW" rm -f ss-gateway ss-xray ss-pingy >/dev/null 2>&1 || true
    fi
    [ -n "$DOCKER_PID" ] && kill "$DOCKER_PID" 2>/dev/null || true
    [ -n "$PODMAN_PID" ] && kill "$PODMAN_PID" 2>/dev/null || true
}
trap 'stop_children; exit 0' TERM INT

# --- Main ----------------------------------------------------------------------
if ensure_packages; then :; else log "PERINGATAN: sebagian paket gagal dipasang, lanjut apa adanya"; fi
setup_iptables_shim
PODMAN_STORAGE_DRIVER="$(detect_storage_driver)"
write_helpers "$PODMAN_STORAGE_DRIVER"
if [ -f "$STATE_DIR/cgroups-disabled" ]; then RUN_FLAGS+=(--cgroups=disabled); fi

start_dockerd || true
start_podman || true
ensure_project_containers || true

# Supervisi dengan backoff (pola entrypoint OpenCode, tapi tidak spam).
DOCKER_FAILS=0; PODMAN_FAILS=0; DOCKER_UP_AT=0; PODMAN_UP_AT=0
while true; do
    now="$(date +%s)"
    if [ "$ENABLE_DOCKERD" = "1" ]; then
        if [ -z "$DOCKER_PID" ] || ! kill -0 "$DOCKER_PID" 2>/dev/null; then
            [ -n "$DOCKER_PID" ] && [ $((now - DOCKER_UP_AT)) -gt 60 ] && DOCKER_FAILS=0
            DOCKER_FAILS=$((DOCKER_FAILS+1))
            backoff=$(( DOCKER_FAILS < 5 ? DOCKER_FAILS*5 : 60 ))
            log "dockerd mati/belum jalan, restart #${DOCKER_FAILS} setelah ${backoff}d"
            sleep "$backoff"
            start_dockerd && DOCKER_UP_AT="$(date +%s)" || true
        fi
    fi
    if [ "$ENABLE_PODMAN" = "1" ]; then
        if [ -z "$PODMAN_PID" ] || ! kill -0 "$PODMAN_PID" 2>/dev/null; then
            [ -n "$PODMAN_PID" ] && [ $((now - PODMAN_UP_AT)) -gt 60 ] && PODMAN_FAILS=0
            PODMAN_FAILS=$((PODMAN_FAILS+1))
            backoff=$(( PODMAN_FAILS < 5 ? PODMAN_FAILS*5 : 60 ))
            log "podman service mati/belum jalan, restart #${PODMAN_FAILS} setelah ${backoff}d"
            sleep "$backoff"
            start_podman && PODMAN_UP_AT="$(date +%s)" || true
        fi
    fi
    if [ -n "$PODMAN_PID" ] && kill -0 "$PODMAN_PID" 2>/dev/null; then
        ensure_project_containers || true
    fi
    sleep 5
done
