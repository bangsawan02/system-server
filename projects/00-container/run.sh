#!/usr/bin/env bash
# Project 00-container — supervisor container runtime berbasis Podman.
# Rencana arsitektur: system-server sendiri TIDAK lagi menjalankan project
# secara native satu per satu; ia hanya menyalakan supervisor ini, dan
# project-project berjalan SEBAGAI CONTAINER di dalam Podman.
#
# Pengecualian penting: OpenCode server tetap di LUAR Podman (native,
# dijalankan entrypoint; binary baked di image utama) agar tidak
# berpengaruh apa pun ke sesi/agent yang dilayaninya. Yang masuk Podman
# adalah:
#   - ss-gateway : proxy /oc (:5055) -> opencode native (127.0.0.1:4096)
#   - ss-xray    : proxy Xray (:443, host network)
#   - ss-pingy   : Pingy Lite report website (:5056, host network)
#   - ss-front-proxy : front-proxy port publish (:8000/PORT, host network)
# Semuanya host-network, jadi "berbicara" ke loopback yang sama persis
# seperti proses native sebelumnya.
#
# SATU image bersama untuk semua proyek: image utama hasil docker build
# hanya membawa control plane + OpenCode native (+ front-proxy.py sebagai
# proxy native sementara). Setelah publish, supervisor inilah yang
# membangun SATU image bersama (Containerfile.shared di folder ini,
# localhost/ss-projects) dari repo hasil sync — sekali build, bukan satu
# image per proyek — lalu menjalankan semua container project dari image
# itu dengan command masing-masing. Port publish selama build dilayani
# front-proxy native sementara; begitu ss-front-proxy siap jalan,
# supervisor menghentikan proses native itu (pidfile
# native-front-proxy.pid) dan container mengambil alih port yang sama.
# Project container baru cukup tambah subfolder di projects/00-container/
# berisi kode (+ project.env opsional: PORT=, ROUTE=1, ROUTE_PATH=,
# ENABLE=0, COMMAND=); supervisor menemukannya otomatis pada pemeriksaan
# berikutnya dan ikut membangunnya ke image bersama.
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
MIN_MEM_MB="${MIN_MEM_MB:-1024}"

mkdir -p "$STATE_DIR/bin" "$STATE_DIR/run" "$BUNDLE_DIR" 2>/dev/null || true

# Satu instance supervisor saja (lock dipegang leader sampai mati).
exec 9>"$STATE_DIR/run/supervisor.lock"
if ! flock -n 9; then log "instance lain sudah berjalan (lock), keluar"; exit 0; fi
# fd lock tidak boleh diwarisi anak berumur panjang (podman service -> conmon,
# dockerd): kalau diwarisi, lock tetap dipegang setelah supervisor mati dan
# instance baru tidak pernah bisa start (harus restart container). Karena itu
# setiap spawn layanan di bawah memakai redirection 9>&-.

# Catat hash script yang sedang jalan. supervisor.sh membandingkannya dengan
# file di repo hasil sync dan me-restart supervisor ini bila berubah, agar
# perubahan run.sh termuat tanpa rebuild image.
{ sha256sum "$REPO_DIR/projects/00-container/run.sh" 2>/dev/null || sha256sum "$0" 2>/dev/null; } | awk '{print $1}' > "$STATE_DIR/run-supervisor.sha256" || true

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
    # iproute2/nftables SENGAJA tidak disyaratkan: semua container project
    # memakai network host (bridge tidak dipakai; di gVisor memang tidak
    # jalan) dan ip/nft tidak dipanggil jalur publish mana pun. Memaksanya
    # terpasang berarti apt-get update+install di SETIAP cold start —
    # layer image publish selalu segar — dan itulah biang publish
    # berasa sampai 4 menit. Bila project kelak butuh ip/nft, pasang
    # on-demand di project itu sendiri, bukan di gerbang boot.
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
        ' >>"$STATE_DIR/dockerd.log" 2>&1 9>&- &
        DOCKER_PID=$!
    else
        log "menyalakan dockerd normal (data-root $DOCKER_DATA)"
        dockerd --data-root="$DOCKER_DATA" --host="unix://$DOCKER_SOCK" >>"$STATE_DIR/dockerd.log" 2>&1 9>&- &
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
        system service --time=0 "unix://$PODMAN_SOCK" >>"$STATE_DIR/podman-service.log" 2>&1 9>&- &
    PODMAN_PID=$!
    if wait_socket "$PODMAN_SOCK" 20 "$PODMAN_PID"; then
        log "podman service siap di $PODMAN_SOCK (pid $PODMAN_PID)"
        return 0
    fi
    log "podman service belum siap; supervisor akan mencoba lagi"
    return 1
}

# --- 6) Container project: subfolder 00-container (OpenCode tetap native) -----
RUN_FLAGS=(--network host)
# Satu image bersama untuk semua container project (dibangun supervisor
# dari Containerfile.shared setelah publish, bukan dari docker build).
SHARED_IMG="localhost/ss-projects:latest"
SHARED_CTX_HASH=""
PROJECT_CMD=()
declare -A PROJECT_ROUTES=() PROJECT_PORTS=() DESIRED_CONTAINERS=() SKIP_LOGGED=() APPLIED_SPECS=()
container_running() {
    [ "$("$PODMANW" inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]
}
container_exists() {
    "$PODMANW" inspect "$1" >/dev/null 2>&1
}
build_image_if_missing() { # tag context containerfile [force]
    local tag="$1" ctx="$2" cf="$3" force="${4:-0}" iso="" now last stamp
    if [ "$force" != "1" ] && "$PODMANW" image exists "$tag" 2>/dev/null; then return 0; fi
    # Guardrail OOM + anti-spam: build paling sering satu kali per 5 menit
    # per image (stamp terpisah per tag, agar build pertama beberapa
    # container di boot yang sama tidak saling mengunci); build ditolak
    # bila MemAvailable di bawah ambang (tidak menghabiskan jatah throttle).
    stamp="$STATE_DIR/last-build-attempt-$(printf '%s' "$tag" | tr '/:' '--')"
    last="$(cat "$stamp" 2>/dev/null || echo 0)"
    now="$(date +%s)"
    [ $((now - last)) -lt 300 ] && { log "build $tag dilewati (percobaan <5 menit lalu)"; return 1; }
    if ! mem_ok; then log "build $tag DITOLAK: MemAvailable $(mem_available_mb) MB < $MIN_MEM_MB MB"; return 1; fi
    printf '%s' "$now" > "$stamp" 2>/dev/null || true
    [ -f "$STATE_DIR/cgroups-disabled" ] && iso="--isolation chroot"
    log "build image $tag dari $ctx"
    # shellcheck disable=SC2086 -- $iso sengaja dipecah kata
    "$PODMANW" build $iso -f "$cf" -t "$tag" "$ctx" >>"$STATE_DIR/build.log" 2>&1 \
        || { log "build $tag GAGAL, lihat $STATE_DIR/build.log"; return 1; }
    log "image $tag siap"
}

read_project_meta() { # dir; mengisi META_PORT/META_ROUTE/META_ROUTE_PATH/META_ENABLE/META_NEED_TOKEN/META_COMMAND
    META_PORT=""; META_ROUTE=0; META_ROUTE_PATH=""; META_ENABLE=1; META_NEED_TOKEN=0; META_COMMAND=""
    [ -f "$1/project.env" ] || return 0
    local _k="" _v=""
    while IFS='=' read -r _k _v || [ -n "${_k:-}" ]; do
        _k="$(printf '%s' "${_k:-}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
        _v="$(printf '%s' "${_v:-}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
        case "$_k" in
            PORT) case "$_v" in ''|*[!0-9]*) ;; *) META_PORT="$_v";; esac;;
            ROUTE) [ "$_v" = "1" ] && META_ROUTE=1;;
            ROUTE_PATH)
                case "$_v" in
                    /*) case "$_v" in *'"'*|*" "*|*'\'*) ;; *) META_ROUTE_PATH="$_v";; esac;;
                esac;;
            ENABLE) [ "$_v" = "0" ] && META_ENABLE=0;;
            NEED_TOKEN) [ "$_v" = "1" ] && META_NEED_TOKEN=1;;
            COMMAND) META_COMMAND="$(printf '%s' "$_v" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')";;
        esac
        _k=""; _v=""
    done < "$1/project.env"
}

# Hash seluruh folder 00-container untuk image bersama: perubahan kode/
# config proyek mana pun (termasuk Containerfile.shared) mengubah hash
# ini dan memicu satu kali rebuild image bersama oleh supervisor.
# Semua pola exclude di-anchor ke $dir: pola bebas seperti '*/opencode/*'
# akan ikut cocok dengan segmen path induk repo (mis. /tmp/opencode/...)
# dan mengosongkan hash.
shared_context_hash() {
    local dir="$REPO_DIR/projects/00-container"
    find "$dir" -type f \
        -not -path "$dir/.git/*" \
        -not -path "$dir/gateway/opencode/*" \
        -not -path "$dir/__pycache__/*" -not -path "$dir/*/__pycache__/*" \
        -not -path "$dir/.cache/*" -not -path "$dir/*/.cache/*" \
        -not -path "$dir/run/*" -not -path "$dir/bin/*" \
        -not -path "$dir/data/*" -not -path "$dir/*/data/*" \
        -not -path "$dir/xray/xray" \
        -not -name '*.log' -not -name '*.pyc' -not -name '*.sock' \
        -size -10M -print0 2>/dev/null \
    | LC_ALL=C sort -z \
    | while IFS= read -r -d '' _f; do
          printf '%s=' "${_f#$dir/}"
          sha256sum "$_f" 2>/dev/null
      done | sha256sum | awk '{print $1}'
}

# Command container per proyek di dalam image bersama (path di image:
# /app/projects/00-container/<nama>/..., cerminan layout repo).
# Urutan: bawaan yang dikenal persis -> COMMAND= di project.env ->
# run.sh -> main.py/app.py/entry.py -> *.py pertama -> main.js/app.js/
# index.js/server.js. Mengisi array global PROJECT_CMD.
resolve_project_command() { # dir name port
    local dir="$1" name="$2" port="$3" f
    PROJECT_CMD=()
    case "$name" in
        front-proxy) PROJECT_CMD=(python3 "/app/projects/00-container/front-proxy/front-proxy.py"); return 0;;
        gateway)     PROJECT_CMD=(python3 "/app/projects/00-container/gateway/main.py"); return 0;;
        pingy)       PROJECT_CMD=(node "/app/projects/00-container/pingy/pingy.js" --serve --listen "0.0.0.0:$port"); return 0;;
        xray)        PROJECT_CMD=(sh "/app/projects/00-container/xray/run.sh"); return 0;;
    esac
    if [ -n "${META_COMMAND:-}" ]; then
        # Kata-pecahan sederhana (tanpa quoting); project.env berasal dari
        # repo sendiri yang di-deploy supervisor ini.
        # shellcheck disable=SC2206
        PROJECT_CMD=($META_COMMAND)
        [ "${#PROJECT_CMD[@]}" -gt 0 ] && return 0
        return 1
    fi
    if [ -f "$dir/run.sh" ]; then PROJECT_CMD=(sh "/app/projects/00-container/$name/run.sh"); return 0; fi
    for f in main.py app.py entry.py; do
        [ -f "$dir/$f" ] && { PROJECT_CMD=(python3 "/app/projects/00-container/$name/$f"); return 0; }
    done
    for f in "$dir"/*.py; do
        [ -f "$f" ] && { PROJECT_CMD=(python3 "/app/projects/00-container/$name/$(basename "$f")"); return 0; }
    done
    for f in main.js app.js index.js server.js; do
        [ -f "$dir/$f" ] && { PROJECT_CMD=(node "/app/projects/00-container/$name/$f"); return 0; }
    done
    log "project $name: tidak ada command yang bisa diturunkan (tambah COMMAND= di project.env)"
    return 1
}

# Hentikan front-proxy native sementara (dijalankan entrypoint dari image
# utama) supaya ss-front-proxy container bisa mengambil alih port publish.
# Hanya proses yang cmdline-nya cocok front-proxy.py yang disentuh.
stop_native_front_proxy() {
    local pf="$STATE_DIR/native-front-proxy.pid" pid="" i=0
    [ -f "$pf" ] || return 0
    pid="$(awk 'NR==1{print $1}' "$pf" 2>/dev/null)"
    case "$pid" in ''|*[!0-9]*) rm -f "$pf" 2>/dev/null || true; return 0;; esac
    if kill -0 "$pid" 2>/dev/null && grep -aq "front-proxy.py" "/proc/$pid/cmdline" 2>/dev/null; then
        log "menghentikan front-proxy native sementara (pid $pid) — diambil alih ss-front-proxy"
        kill "$pid" 2>/dev/null || true
        while [ $i -lt 10 ] && kill -0 "$pid" 2>/dev/null; do sleep 1; i=$((i+1)); done
        kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$pf" 2>/dev/null || true
}

# Bangun image bersama sekali bila hash konteks berubah. Urutan di
# build_image_if_missing: throttle per-image + guardrail memori; hash
# hanya dicatat setelah build berhasil, jadi build gagal = container
# lama (dan front-proxy native) tetap melayani.
build_shared_image() {
    local cf="$REPO_DIR/projects/00-container/Containerfile.shared" stored_hash=""
    [ -f "$cf" ] || { log "Containerfile.shared tidak ada — image bersama tidak dibangun"; return 1; }
    stored_hash="$(cat "$STATE_DIR/shared-image.hash" 2>/dev/null)"
    if [ "$stored_hash" = "$SHARED_CTX_HASH" ] && "$PODMANW" image exists "$SHARED_IMG" 2>/dev/null; then
        return 0
    fi
    # Jalur cepat: image bersama sudah di-bake ke image utama saat Docker
    # build (stage ss-shared di Dockerfile -> /app/ss-shared.tar.gz).
    # Import lokal ini jauh lebih cepat daripada pull base image + apk add
    # + build di dalam Podman/gVisor (yang selama ini bikin rute 502 lama),
    # dan tidak butuh jaringan. Hanya dipakai bila hash konteks cocok
    # dengan yang dicatat Dockerfile saat bake; selain itu fallback build.
    if [ "${SS_SHARED_FAST_IMPORT:-1}" = "1" ] && [ -s "${SS_SHARED_TARBALL:-/app/ss-shared.tar.gz}" ] \
        && [ -f "${SS_SHARED_TARBALL:-/app/ss-shared.tar.gz}.ctxhash" ] \
        && [ "$(cat "${SS_SHARED_TARBALL:-/app/ss-shared.tar.gz}.ctxhash" 2>/dev/null)" = "$SHARED_CTX_HASH" ]; then
        log "mengimport image bersama baked dari ${SS_SHARED_TARBALL:-/app/ss-shared.tar.gz} (jalur cepat, tanpa build)"
        if "$PODMANW" import "${SS_SHARED_TARBALL:-/app/ss-shared.tar.gz}" "$SHARED_IMG" >>"$STATE_DIR/build.log" 2>&1; then
            printf '%s\n' "$SHARED_CTX_HASH" > "$STATE_DIR/shared-image.hash" 2>/dev/null || true
            log "image bersama $SHARED_IMG siap via import baked (konteks ${SHARED_CTX_HASH})"
            return 0
        fi
        log "import baked GAGAL, lanjut ke build Podman biasa"
    fi
    build_image_if_missing "$SHARED_IMG" "$REPO_DIR/projects/00-container" "$cf" 1 || return 1
    printf '%s\n' "$SHARED_CTX_HASH" > "$STATE_DIR/shared-image.hash" 2>/dev/null || true
    log "image bersama $SHARED_IMG siap (konteks ${SHARED_CTX_HASH})"
}

is_reserved_route() { # path; 0 bila path terlarang untuk route project
    case "$1" in
        /oc|/oc/*|/api|/api/*|/repo|/repo/*|/files|/files/*|/exec|/run|/info|/tools|/health|/healthz|/login|/logout) return 0;;
    esac
    return 1
}

register_route() { # route_path port
    local rp="$1" pt="$2"
    if [ -n "${PROJECT_ROUTES[$rp]:-}" ] && [ "${PROJECT_ROUTES[$rp]}" != "$pt" ]; then
        log "peringatan: route $rp bentrok, menimpa port ${PROJECT_ROUTES[$rp]} -> $pt"
    fi
    PROJECT_ROUTES["$rp"]="$pt"
}

ensure_one_project_container() { # dir shared_ok
    local dir="$1" shared_ok="${2:-0}" name cname img port upper portenv envport tokenenv tokenval tokenhash route_path specfile spec stored ctxhash extras running route_eligible=0
    name="$(basename "$dir")"
    case "$name" in
        ''|*[!a-z0-9_-]*) log "nama project tidak valid, dilewati: $name"; return 0;;
    esac
    read_project_meta "$dir"
    if [ "$META_ENABLE" != "1" ]; then unset DESIRED_CONTAINERS[$name]; return 0; fi
    if [ "$name" = "pingy" ] && [ "$ENABLE_PINGY" != "1" ]; then unset DESIRED_CONTAINERS[$name]; return 0; fi
    # Desired sejak awal: kegagalan resolve port/config rusak TIDAK boleh
    # membuat container yang sedang sehat dianggap yatim lalu dihapus.
    DESIRED_CONTAINERS["$name"]=1
    upper="$(printf '%s' "$name" | tr 'a-z-' 'A-Z_')"
    port="${upper}_PORT"; envport="${!port:-}"
    case "$envport" in ''|*[!0-9]*) envport="";; esac
    if [ -z "$envport" ] && [ "$name" = "front-proxy" ]; then
        # Port publish platform (PORT) didahulukan di atas project.env.
        case "${PORT:-}" in ''|*[!0-9]*) ;; *) envport="$PORT";; esac
    fi
    port="${envport:-$META_PORT}"
    if [ -z "$port" ]; then
        case "$name" in
            gateway) port=5055;;
            xray) port=443;;
            pingy) port=5056;;
            front-proxy) port=8000;;
            *) log "project $name tidak punya PORT (env ${upper}_PORT / project.env PORT), dilewati — container lama (bila ada) dibiarkan"; return 0;;
        esac
    fi
    if [ -n "${PROJECT_PORTS[$port]:-}" ] && [ "${PROJECT_PORTS[$port]}" != "$name" ]; then
        log "peringatan: port $port sudah dipakai project ${PROJECT_PORTS[$port]} — route $name tidak didaftarkan"
    else
        PROJECT_PORTS["$port"]="$name"
        if [ "$META_ROUTE" = "1" ]; then
            route_path="${META_ROUTE_PATH:-/$name}"
            while [ "${#route_path}" -gt 1 ] && [ "${route_path: -1}" = "/" ]; do route_path="${route_path%/}"; done
            if is_reserved_route "$route_path"; then
                log "peringatan: route $route_path adalah path terlarang (system/gateway), tidak didaftarkan"
            else
                route_eligible=1
            fi
        fi
    fi
    cname="ss-${name}"; img="$SHARED_IMG"
    [ -x "$PODMANW" ] || return 0
    # Token hanya untuk project yang memang butuh (pingy bawaan, atau NEED_TOKEN=1):
    # jangan sebar SERVER_TOKEN ke semua container project.
    tokenenv="${upper}_TOKEN"; tokenval=""
    if [ "$name" = "pingy" ] || [ "$META_NEED_TOKEN" = "1" ]; then
        tokenval="${!tokenenv:-${SERVER_TOKEN:-}}"
    fi
    local -a runargs=("${RUN_FLAGS[@]}" -e "PORT=$port" -e "${upper}_PORT=$port")
    if [ "$name" = "pingy" ] || [ "$META_NEED_TOKEN" = "1" ]; then
        runargs+=(-e "${tokenenv}=${tokenval}")
    fi
    extras=""
    case "$name" in
        gateway) extras="OPENCODE_UPSTREAM=http://127.0.0.1:4096 GATEWAY_SKIP_OPENCODE_DOWNLOAD=1"; runargs+=(-e OPENCODE_UPSTREAM=http://127.0.0.1:4096 -e GATEWAY_SKIP_OPENCODE_DOWNLOAD=1);;
        xray)
            mkdir -p /data/xray /data/toolchains/xray 2>/dev/null || true
            extras="XRAY_DATA_DIR=/data/xray TOOLCHAIN_DIR=/data/toolchains"
            runargs+=(-e XRAY_DATA_DIR=/data/xray -e TOOLCHAIN_DIR=/data/toolchains \
                      -v /data/xray:/data/xray -v /data/toolchains/xray:/data/toolchains/xray);;
        front-proxy)
            local _xp="${XRAY_PORT:-}"
            if [ -z "$_xp" ] && [ -f "$REPO_DIR/projects/00-container/xray/project.env" ]; then
                _xp="$(sed -n 's/^PORT=//p' "$REPO_DIR/projects/00-container/xray/project.env" | head -1 | tr -d '[:space:]')"
                case "$_xp" in ''|*[!0-9]*) _xp="";; esac
            fi
            [ -n "$_xp" ] || _xp=443
            extras="FRONT_PORT=$port GATEWAY_PORT=${GATEWAY_PORT:-5055} SYSTEM_PORT=${SYSTEM_PORT:-8001} ROUTES_FILE=$STATE_DIR/routes/routes.json XRAY_PORT=$_xp"
            runargs+=(-e FRONT_PORT="$port" -e GATEWAY_PORT="${GATEWAY_PORT:-5055}" \
                      -e SYSTEM_PORT="${SYSTEM_PORT:-8001}" -e ROUTES_FILE="$STATE_DIR/routes/routes.json" \
                      -e XRAY_PORT="$_xp" \
                      -v "$STATE_DIR/routes:$STATE_DIR/routes:ro");;
    esac
    tokenhash=""; [ -n "$tokenval" ] && tokenhash="$(printf '%s' "$tokenval" | sha256sum | awk '{print $1}')"
    # Command di image bersama; perubahan command ikut mengubah spec.
    resolve_project_command "$dir" "$name" "$port" || return 1
    # Konteks image bersama (seluruh 00-container), bukan per-proyek:
    # satu rebuild image bersama = semua container di-recreate.
    ctxhash="$SHARED_CTX_HASH"
    spec="$(printf '%s|%s|%s|%s|%s|%s' "$name" "$port" "$tokenhash" "$ctxhash" "$extras" "${PROJECT_CMD[*]}" | sha256sum | awk '{print $1}')"
    specfile="$STATE_DIR/project-${name}.spec"
    stored="${APPLIED_SPECS[$name]:-}"
    if [ -z "$stored" ] && [ -f "$specfile" ]; then stored="$(cat "$specfile" 2>/dev/null)"; fi
    running=0; container_running "$cname" && running=1
    if [ "$running" = "1" ] && [ "$stored" = "$spec" ]; then
        [ "$route_eligible" = "1" ] && register_route "$route_path" "$port"
        return 0
    fi
    # Image bersama dibangun supervisor SEKALI di ensure_project_containers
    # sebelum loop proyek (bukan per-proyek di sini). Bila belum siap
    # (build pertama/gagal/throttle), container lama dari image sebelumnya
    # tetap melayani — dan untuk front-proxy, proses native sementara dari
    # image utama tetap melayani port publish.
    if [ "$shared_ok" != "1" ]; then
        if [ "$route_eligible" = "1" ] && container_running "$cname"; then register_route "$route_path" "$port"; fi
        return 1
    fi
    if [ "$running" = "1" ] && [ -n "$stored" ]; then
        log "spec $name berubah — recreate container"
    fi
    if container_exists "$cname"; then
        "$PODMANW" rm -f "$cname" >/dev/null 2>&1 || true
    fi
    # ss-front-proxy mengambil alih port publish dari front-proxy native
    # sementara (pidfile entrypoint): hentikan dulu, baru cek port bebas.
    if [ "$name" = "front-proxy" ]; then stop_native_front_proxy; fi
    if port_listening "$port"; then
        if [ "${SKIP_LOGGED[$name]:-0}" != "1" ]; then
            log "container $name dilewati: port $port sudah dipakai proses native (transisi)"
            SKIP_LOGGED[$name]=1
        fi
        [ "$route_eligible" = "1" ] && register_route "$route_path" "$port"
        return 0
    fi
    SKIP_LOGGED["$name"]=0
    log "menjalankan container $name (port $port) dari image bersama"
    "$PODMANW" run -d --name "$cname" "${runargs[@]}" \
        "$img" "${PROJECT_CMD[@]}" >>"$STATE_DIR/container.log" 2>&1 \
        || { log "gagal menjalankan $cname, lihat $STATE_DIR/container.log"; return 1; }
    APPLIED_SPECS["$name"]="$spec"
    printf '%s\n' "$spec" > "$specfile" 2>/dev/null || log "peringatan: gagal menulis spec $name ke $specfile (spec diingat di memori proses ini)"
    [ "$route_eligible" = "1" ] && register_route "$route_path" "$port"
    log "container $cname berjalan"
}

write_routes_file() { # routes.json dibaca front-proxy; ditulis hanya bila berubah
    local file="$STATE_DIR/routes/routes.json" tmp="$STATE_DIR/routes/.routes.json.tmp" json="{" first=1 rp
    mkdir -p "$STATE_DIR/routes" 2>/dev/null || true
    for rp in "${!PROJECT_ROUTES[@]}"; do
        [ "$first" = "1" ] || json+=","
        first=0
        json+="\"$rp\":${PROJECT_ROUTES[$rp]}"
    done
    json+="}"
    if [ ! -f "$file" ] || [ "$(cat "$file" 2>/dev/null)" != "$json" ]; then
        printf '%s\n' "$json" > "$tmp" 2>/dev/null && mv "$tmp" "$file" 2>/dev/null || true
    fi
}

ensure_project_containers() {
    [ "$ENABLE_PROJECT_CONTAINERS" = "1" ] || return 0
    PROJECT_ROUTES=(); PROJECT_PORTS=(); DESIRED_CONTAINERS=()
    local d existing proj _bn shared_ok=1
    # Satu image bersama untuk semua proyek: bangun sekali di sini
    # (hanya bila hash konteks berubah), bukan satu build per proyek.
    # Selama build pertama, port publish tetap dilayani front-proxy
    # native sementara dari image utama.
    SHARED_CTX_HASH="$(shared_context_hash)"
    if [ -x "$PODMANW" ]; then
        build_shared_image || shared_ok=0
    else
        shared_ok=0
    fi
    for d in "$REPO_DIR/projects/00-container"/*/; do
        [ -d "$d" ] || continue
        # Folder yang ada (walau kodenya sesaat hilang di tengah sync)
        # dianggap masih diinginkan agar containernya tidak dihapus
        # rekonsiliasi; disable eksplisit dicabut lagi di ensure_one.
        # Penanda proyek sekarang foldernya saja (+ project.env opsional):
        # command diturunkan di ensure_one, bukan Containerfile per proyek.
        _bn="$(basename "$d")"
        case "$_bn" in ''|*[!a-z0-9_-]*) ;; *) DESIRED_CONTAINERS["$_bn"]=1;; esac
        ensure_one_project_container "${d%/}" "$shared_ok" || true
    done
    # Rekonsiliasi: container ss-* yang projectnya sudah tidak diinginkan
    # (dihapus dari repo, ENABLE=0, atau toggle dimatikan) dihentikan+di rm,
    # agar tidak yatim tetap bind port.
    if [ -x "$PODMANW" ]; then
        while IFS= read -r existing; do
            case "$existing" in ss-*) ;; *) continue;; esac
            proj="${existing#ss-}"
            if [ -z "${DESIRED_CONTAINERS[$proj]:-}" ]; then
                log "menghapus container yatim $existing (project sudah tidak diinginkan)"
                "$PODMANW" rm -f "$existing" >/dev/null 2>&1 || true
                rm -f "$STATE_DIR/project-${proj}.spec" 2>/dev/null || true
            fi
        done < <("$PODMANW" ps -a --format '{{.Names}}' 2>/dev/null)
    fi
    write_routes_file
}

stop_children() {
    if [ -x "$PODMANW" ]; then
        local _d _n _c
        for _d in "$REPO_DIR/projects/00-container"/*/; do
            [ -d "$_d" ] || continue
            _n="$(basename "$_d")"
            case "$_n" in ''|*[!a-z0-9_-]*) continue;; esac
            "$PODMANW" rm -f "ss-${_n}" >/dev/null 2>&1 || true
        done
        # Sapu bersih semua container ss-* yang tersisa (termasuk project
        # yang foldernya sudah dihapus), lalu nama legacy sebagai jaring.
        "$PODMANW" ps -a --format '{{.Names}}' 2>/dev/null | while IFS= read -r _c; do
            case "$_c" in ss-*) "$PODMANW" rm -f "$_c" >/dev/null 2>&1 || true;; esac
        done
        "$PODMANW" rm -f ss-gateway ss-xray ss-pingy ss-front-proxy >/dev/null 2>&1 || true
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
