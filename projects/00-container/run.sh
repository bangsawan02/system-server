#!/usr/bin/env bash
# Project 00-container — bootstrap container runtime (Podman + "paksa" Dockerd)
# saat container system-server start, TANPA rebuild image utama.
#
# Pola mengikuti projects/xray: binary/config tidak di-commit ke git; runtime
# dipasang on-demand dan di-cache di ${TOOLCHAIN_DIR:-/data/toolchains},
# state persisten di ${CONTAINER_STATE_DIR:-/data/container-runtime}.
# Script ini adalah leader pidfile system-server: ia harus TETAP HIDUP sebagai
# supervisor (restart daemon yang mati dengan backoff), bukan daemonize-lalu-exit.
#
# Dua jalur yang dijalankan berdampingan:
#   1. dockerd  — "dipaksa naik": di kernel gVisor (sandbox) dockerd gagal
#                 normal ("Devices cgroup isn't mounted"), jadi ia dijalankan
#                 di mount-namespace privat yang cgroup devices/pids/cpu/
#                 memory-nya direkonstruksi dulu. Daemon + pull terbukti bisa;
#                 `docker run` di gVisor masih mentok di mount cgroup runc.
#                 Di kernel asli (host target) mode normal dipakai apa adanya.
#   2. podman system service (API socket) — jalur yang benar-benar bisa
#                 menjalankan container di sandbox (crun, storage vfs,
#                 network host, cgroups disabled) dan di host asli.
#
# Env override:
#   ENABLE_DOCKERD=0        nyalakan dockerd eksperimen "paksa naik" (default 0;
#                           docker tidak baked di image, run.sh apt install bila 1)
#   ENABLE_PODMAN=1         nyalakan podman service (default 1)
#   DOCKER_STORAGE_DIR      data-root dockerd   (default /data/docker)
#   PODMAN_STORAGE_DIR      storage podman      (default /data/containers/storage)
#   MIN_MEM_MB              tolak operasi berat bila MemAvailable di bawah ini
#                           (default 1024). Pelajaran: jangan sampai OOM.
set -u

log() { printf '[00-container] %s\n' "$*" >&2; }

STATE_DIR="${CONTAINER_STATE_DIR:-/data/container-runtime}"
TOOLCHAIN_DIR="${TOOLCHAIN_DIR:-/data/toolchains}"
BUNDLE_DIR="$TOOLCHAIN_DIR/container-runtime"
DOCKER_DATA="${DOCKER_STORAGE_DIR:-/data/docker}"
PODMAN_ROOT_DIR="${PODMAN_STORAGE_DIR:-/data/containers/storage}"
PODMAN_RUNROOT="/run/podman-run"
DOCKER_SOCK="/run/docker.sock"
PODMAN_SOCK="/run/podman/podman.sock"
ENABLE_DOCKERD="${ENABLE_DOCKERD:-0}"
ENABLE_PODMAN="${ENABLE_PODMAN:-1}"
MIN_MEM_MB="${MIN_MEM_MB:-1024}"

mkdir -p "$STATE_DIR/bin" "$STATE_DIR/run" "$BUNDLE_DIR" 2>/dev/null || true

# Satu instance supervisor saja (lock dipegang leader sampai mati).
exec 9>"$STATE_DIR/run/supervisor.lock"
if ! flock -n 9; then log "instance lain sudah berjalan (lock), keluar"; exit 0; fi

IS_GVISOR=0
grep -qi gvisor /proc/version 2>/dev/null && IS_GVISOR=1
[ "$IS_GVISOR" = "1" ] && log "kernel gVisor terdeteksi: mode sandbox (vfs, dockerd paksa via mount-namespace, podman cgroups=disabled)"

mem_available_mb() {
    awk '/MemAvailable:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 999999
}
mem_ok() { [ "$(mem_available_mb)" -ge "$MIN_MEM_MB" ]; }

# --- 1) Pastikan paket runtime ada (idempotent, persis pola ensure_runtime) --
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
    # Cache .deb di toolchain agar cold-start berikutnya bisa pakai --download-only
    # tanpa apt-get update jauh-jauh bila /var/cache/apt hilang.
    apt-get update -qq >/dev/null 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $missing \
        >/dev/null 2>&1 || { log "gagal memasang paket:$missing"; return 1; }
    log "paket runtime terpasang"
}

# Shim iptables-legacy di depan PATH khusus anak kita (nft tidak didukung gVisor;
# di kernel asli legacy juga tetap berfungsi untuk dockerd/podman).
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
        # Uji nyata: mount overlay di mount-namespace privat.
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
# Wrapper podman dengan root/storage tetap. Di sandbox tambahkan flag per-run:
#   podmanw run --rm --cgroups=disabled --network host <image> ...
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

wait_socket() { # path timeout_detik [pid; berhenti lebih cepat bila pid mati]
    local p="$1" n="$2" pid="${3:-}" i=0
    while [ $i -lt "$n" ]; do
        [ -S "$p" ] && return 0
        [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null && return 1
        sleep 1; i=$((i+1))
    done
    return 1
}

# --- 4) Dockerd: langsung di host asli, "dipaksa" di gVisor -------------------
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

# --- 5) Podman service (API socket untuk docker CLI / podman-remote) ----------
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

stop_children() {
    [ -n "$DOCKER_PID" ] && kill "$DOCKER_PID" 2>/dev/null || true
    [ -n "$PODMAN_PID" ] && kill "$PODMAN_PID" 2>/dev/null || true
}
trap 'stop_children; exit 0' TERM INT

# --- Main ----------------------------------------------------------------------
if ensure_packages; then :; else log "PERINGATAN: sebagian paket gagal dipasang, lanjut apa adanya"; fi
setup_iptables_shim
PODMAN_STORAGE_DRIVER="$(detect_storage_driver)"
write_helpers "$PODMAN_STORAGE_DRIVER"

start_dockerd || true
start_podman || true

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
    sleep 5
done
