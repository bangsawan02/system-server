# 00-container — Supervisor Podman: system-server Hanya Menjalankan Ini

Rencana arsitektur repo: **system-server tidak lagi menjalankan project
secara native satu per satu.** Ia hanya menyalakan supervisor
`projects/00-container` (lewat *auto-run* yang sekarang khusus folder ini),
dan supervisor itulah yang menjalankan project-project sebagai
**container di dalam Podman**.

```
projects/00-container/
├── run.sh                 # supervisor: podman service + container project
├── README.md
├── gateway/               # -> container ss-gateway (proxy /oc :5055)
│   ├── main.py            #   kode proxy yang sama dengan versi native dulu
│   ├── Containerfile
│   ├── .containerignore   # binary OpenCode tidak ikut context build
│   ├── .gitignore
│   └── opencode/opencode  # binary OpenCode (tidak di-commit, tidak dikontainerkan)
├── xray/                  # -> container ss-xray (VLESS+REALITY :443)
│   ├── run.sh             #   entrypoint container (logika lama, utuh)
│   ├── Containerfile
│   ├── config.example.json
│   └── .gitignore
├── pingy/                 # -> container ss-pingy (Pingy Lite report :5056)
│   ├── pingy.js           #   server satu file, tanpa dependensi npm
│   ├── Containerfile
│   ├── project.env        #   ROUTE=1 (route /pingy/ di front-proxy)
│   ├── README.md
│   ├── .containerignore
│   └── .gitignore
└── front-proxy/           # -> container ss-front-proxy (port publish :8000/PORT)
    ├── front-proxy.py     #   proxy satu port publish (dulu proses native entrypoint)
    ├── Containerfile
    └── project.env        #   PORT=8000 (fallback; PORT platform didahulukan)
```

## OpenCode SENGAJA Tetap di Luar Podman

Server OpenCode (`opencode serve :4096`) **tidak** dikontainerkan. Ia
tetap dijalankan native oleh entrypoint — utamanya dari binary baked di
image system-server (`/usr/local/bin/opencode`, diunduh `Dockerfile` utama
saat build), dengan fallback path lama
`projects/00-container/gateway/opencode/opencode` (diunduh `main.py
--download-opencode` bila belum ada), supaya tidak berpengaruh apa pun
ke sesi/agent yang dilayaninya. Container gateway hanya meneruskan
request kepadanya lewat network host (`127.0.0.1:4096`), persis seperti
proxy native sebelumnya.

## Container yang Dikelola Supervisor

| Nama | Image (dibangun sekali) | Port | Volume |
|---|---|---|---|
| `ss-gateway` | `localhost/ss-gateway` dari `gateway/Containerfile` (`python:3.12-alpine` + `main.py`) | 5055 (host) | — |
| `ss-xray` | `localhost/ss-xray` dari `xray/Containerfile` (`python:3.12-alpine` + `run.sh`, tanpa layer apt; unduhan via curl/python3) | 443 (host) | `/data/xray`, `/data/toolchains/xray` |
| `ss-pingy` | `localhost/ss-pingy` dari `pingy/Containerfile` (`node:22-alpine` + `pingy.js`) | 5056 (host) | — |
| `ss-front-proxy` | `localhost/ss-front-proxy` dari `front-proxy/Containerfile` (`python:3.12-alpine` + `front-proxy.py`) | 8000/`PORT` (publish) | `/data/container-runtime/routes` (ro, routes.json) |

Semuanya `--network host` (+ `--cgroups=disabled` hanya bila terdeteksi
gVisor), jadi port & alamat yang terlihat dari luar identik dengan
proses native sebelumnya. Supervisor memeriksa container tiap 5 detik:
yang belum jalan dinyalakan lagi; container yang spec/kode build-nya berubah di-recreate dan image-nya di-rebuild otomatis.
Log container: `podmanw logs ss-gateway|ss-xray|ss-pingy|ss-front-proxy` (helper di
`/data/container-runtime/bin/podmanw`). Berhenti permanen:
`/repo/stop projects/00-container` menghentikan supervisor **beserta**
container-containernya; atau set `ENABLE_PROJECT_CONTAINERS=0`.

### Project baru di dalam 00-container (tanpa republish)

Supervisor mengenali project secara generik: setiap subfolder langsung di
`projects/00-container/` yang berisi `Containerfile` menjadi container
`ss-<nama-folder>`. Syaratnya cuma itu — project **harus** di dalam
`00-container`. Port dibaca dari env `<NAMA>_PORT`, lalu `project.env`
(`PORT=`), lalu default bawaan untuk gateway/xray/pingy; tanpa port yang
jelas project dilewati. `project.env` opsional bisa berisi `PORT=`,
`ROUTE=1` (buka lewat front-proxy di `/<nama>/`, atau `ROUTE_PATH=/lain`),
`ENABLE=0` untuk menonaktifkan satu project, dan `NEED_TOKEN=1`
(bila project memang butuh tokennya sendiri). Env yang diteruskan ke
container: `PORT` dan `<NAMA>_PORT` selalu; `<NAMA>_TOKEN`
(fallback `SERVER_TOKEN`) **hanya** untuk pingy atau project dengan
`NEED_TOKEN=1` — token master tidak disebar ke semua container. Daftar
route HTTP ditulis supervisor ke
`/data/container-runtime/routes/routes.json` dan dibaca front-proxy apa
adanya — menambah project tidak perlu mengubah front-proxy maupun `run.sh`.

Alurnya setelah image pertama ter-publish: push folder project baru ke
repo → auto-sync (maks. `AUTO_SYNC_INTERVAL`, atau tombol **Sync +
Jalankan** di homepage) → supervisor yang sedang jalan menemukannya pada
pemeriksaan 5 detikannya, build image-nya sekali, lalu menjalankannya.
Bila `run.sh` supervisor sendiri yang berubah, `supervisor.sh` me-restart
supervisor otomatis pada auto-run berikutnya (hash file dibandingkan).
Perubahan **kode/config** project yang sudah jalan terdeteksi dari hash
spec+konteks build: container di-recreate dan image di-rebuild otomatis.
Project yang dinonaktifkan (`ENABLE=0`, toggle dimatikan) atau dihapus
dari repo containernya dihentikan+di-`rm` oleh rekonsiliasi supervisor.
Perubahan file image (`/app/...`, `entrypoint.sh`, `Dockerfile`) tetap
butuh rebuild image system-server.

### Transisi: native yang masih jalan tidak diutak-atik

Bila port 5055/443 sudah dipakai proses native lama, container terkait
**dilewati** (log berisi “transisi”). Ini membuat migrasi bertahap aman:
sesi yang sedang berjalan tidak pernah diputus untuk pindah runtime.
Setelah image di-rebuild, *auto-run* hanya menyalakan supervisor ini
(native gateway/xray tidak lagi dimulai), port-port itu bebas, dan
container-container itulah yang mengambil alih. Perilaku lama bisa
dipulihkan dengan `AUTO_RUN_ALL_PROJECTS=1` di env image/entrypoint.

## Runtime & State (pola sama seperti sebelumnya)

- Podman + pendukungnya sudah baked di image; `run.sh` hanya
  `apt-get install` bila ternyata belum ada (idempotent), dan
  `iptables-legacy` di-shim di depan PATH anak-anaknya.
- Storage driver dipilih sekali lewat uji mount overlay dan disimpan di
  `/data/container-runtime/storage-driver` (`vfs` di gVisor; jangan
  diganti diam-diam — storage lama tak terbaca driver lain).
- Storage podman persisten di `/data/containers/storage`; helper
  (`podmanw`, `env.sh`) ditulis ulang setiap boot ke
  `/data/container-runtime/`.
- Kegagalan runtime bersifat non-fatal bagi proses native: supervisor.sh
  (internal :8001) dan OpenCode native tetap naik seperti biasa. Front-proxy
  kini container di supervisor ini, jadi port publish ikut mati/hidup
  bersama Podman + supervisor — konsekuensi yang disengaja dari model
  “supervisor adalah VPS yang menjalankan container project”.

## Jalur Dockerd Eksperimen (default mati)

`ENABLE_DOCKERD=1` menjalankan dockerd “paksa naik” (mount-namespace
cgroup di gVisor; normal di host asli) pada `unix:///run/docker.sock`.
Di gVisor daemon bisa naik dan `docker pull` berhasil, tetapi
`docker run` gagal di mount cgroup runc — karena itu jalur ini hanya
eksperimen dan Docker tidak dipasang di image.

## Env Override

| Env | Default | Fungsi |
|---|---|---|
| `ENABLE_PODMAN` | `1` | podman service (API socket lokal) |
| `ENABLE_PROJECT_CONTAINERS` | `1` | container `ss-gateway`/`ss-xray`/`ss-pingy` |
| `ENABLE_PINGY` | `1` | container `ss-pingy` |
| `PINGY_PORT` | `5056` | port `ss-pingy` |
| `PINGY_TOKEN` | (kosong) | token API `ss-pingy` (kosong = teruskan `SERVER_TOKEN`) |
| `ENABLE_DOCKERD` | `0` | dockerd eksperimen “paksa naik” |
| `PODMAN_STORAGE_DIR` | `/data/containers/storage` | storage podman |
| `DOCKER_STORAGE_DIR` | `/data/docker` | data-root dockerd eksperimen |
| `CONTAINER_STATE_DIR` | `/data/container-runtime` | state, helper, lock, log build |
| `MIN_MEM_MB` | `1024` | guardrail OOM: build ditolak bila MemAvailable di bawah ini |

## Batasan yang masih berlaku di gVisor

Overlay native & FUSE tidak bisa di-mount (pakai `vfs`), nftables tidak
didukung (shim legacy), bridge networking container gagal di hairpin
mode (karena itu semua container di sini memakai network host),
`--network none` gagal (`ping_group_range` tidak ada), dan
`--cgroups=disabled` berarti **limit memori per-container tidak
ditegakkan** — guardrail OOM dijaga di aplikasi: satu build dalam satu
waktu (build hanya dari supervisor), cek `MemAvailable` sebelum build
(`MIN_MEM_MB`), timeout di proses yang menunggu.

## Socket adalah root-equivalent

Socket podman memberi kontrol penuh setara `/exec` system-server.
Jangan publish API-nya (mis. TCP 2375) ke luar container; biarkan Unix
socket lokal saja. Di deployment compose, socket ini tidak perlu
di-`ports:`-kan.
