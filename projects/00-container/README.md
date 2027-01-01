# 00-container — Supervisor Podman: system-server Hanya Menjalankan Ini

Rencana arsitektur repo: **system-server tidak lagi menjalankan project
secara native satu per satu.** Ia hanya menyalakan supervisor
`projects/00-container` (lewat *auto-run* yang sekarang khusus folder ini),
dan supervisor itulah yang menjalankan project-project sebagai
**container di dalam Podman**.

```
projects/00-container/
├── run.sh                 # supervisor: podman service + container project
├── Containerfile.shared   # SATU image bersama semua proyek (dibangun supervisor)
├── .containerignore       # binary OpenCode/xray & artefak runtime tidak ikut image
├── README.md
├── gateway/               # -> container ss-gateway (proxy /oc :5055)
│   ├── main.py            #   kode proxy yang sama dengan versi native dulu
│   ├── .gitignore
│   └── opencode/opencode  # binary OpenCode (tidak di-commit, tidak dikontainerkan)
├── xray/                  # -> container ss-xray (VLESS+REALITY :443)
│   ├── run.sh             #   entrypoint container (logika lama, utuh)
│   ├── config.example.json
│   └── .gitignore
├── pingy/                 # -> container ss-pingy (Pingy Lite report :5056)
│   ├── pingy.js           #   server satu file, tanpa dependensi npm
│   ├── project.env        #   ROUTE=1 (route /pingy/ di front-proxy)
│   ├── README.md
│   └── .gitignore
└── front-proxy/           # -> container ss-front-proxy (port publish :8000/PORT)
    ├── front-proxy.py     #   proxy satu port publish (juga baked native sementara di image utama)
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

| Nama | Command di image bersama | Port | Volume |
|---|---|---|---|
| `ss-gateway` | `python3 …/gateway/main.py` | 5055 (host) | — |
| `ss-xray` | `sh …/xray/run.sh` | 443 (host) | `/data/xray`, `/data/toolchains/xray` |
| `ss-pingy` | `node …/pingy/pingy.js --serve --listen 0.0.0.0:<port>` | 5056 (host) | — |
| `ss-front-proxy` | `python3 …/front-proxy/front-proxy.py` | 8000/`PORT` (publish) | `/data/container-runtime/routes` (ro, routes.json) |

Semuanya jalan dari **satu image bersama** `localhost/ss-projects:latest`
(`Containerfile.shared` di folder ini: `python:3.12-alpine` + bash/curl/
ca-certificates/nodejs via apk, seluruh folder 00-container di-COPY).
Image itu **tidak** dibuat saat docker build image utama — ia dibangun
supervisor sendiri setelah publish, sekali, dari repo hasil sync; build
utama hanya membawa OpenCode native (+ front-proxy.py native sementara,
lihat bawah). Semuanya `--network host` (+ `--cgroups=disabled` hanya bila
terdeteksi gVisor), jadi port & alamat yang terlihat dari luar identik
dengan proses native sebelumnya. Supervisor memeriksa container tiap 5
detik: yang belum jalan dinyalakan lagi; perubahan kode proyek mana pun
mengubah hash konteks image bersama → image di-rebuild sekali dan
container yang spec-nya berubah di-recreate.
Log container: `podmanw logs ss-gateway|ss-xray|ss-pingy|ss-front-proxy` (helper di
`/data/container-runtime/bin/podmanw`). Berhenti permanen:
`/repo/stop projects/00-container` menghentikan supervisor **beserta**
container-containernya; atau set `ENABLE_PROJECT_CONTAINERS=0`.

### Project baru di dalam 00-container (tanpa republish)

Supervisor mengenali project secara generik: setiap subfolder langsung di
`projects/00-container/` menjadi kandidat container `ss-<nama-folder>`
foldernya masuk image bersama otomatis. Syaratnya cuma itu — project
**harus** di dalam `00-container`. Command container diturunkan dari
foldernya: bawaan untuk front-proxy/gateway/pingy/xray, lalu `COMMAND=`
di `project.env`, lalu `run.sh`, lalu `main.py`/`app.py`/`entry.py`, lalu
file `*.py` pertama, lalu `main.js`/`app.js`/`index.js`/`server.js`;
tanpa command yang bisa diturunkan project dilewati. Port dibaca dari
env `<NAMA>_PORT`, lalu `project.env` (`PORT=`), lalu default bawaan
untuk gateway/xray/pingy/front-proxy; tanpa port yang jelas project
dilewati. `project.env` opsional bisa berisi `PORT=`, `ROUTE=1` (buka
lewat front-proxy di `/<nama>/`, atau `ROUTE_PATH=/lain`), `ENABLE=0`
untuk menonaktifkan satu project, `NEED_TOKEN=1` (bila project memang
butuh tokennya sendiri), dan `COMMAND=` (command persis di dalam image
bersama, misalnya `COMMAND=python3 /app/projects/00-container/appku/main.py --port 7000`).
Env yang diteruskan ke
container: `PORT` dan `<NAMA>_PORT` selalu; `<NAMA>_TOKEN`
(fallback `SERVER_TOKEN`) **hanya** untuk pingy atau project dengan
`NEED_TOKEN=1` — token master tidak disebar ke semua container. Daftar
route HTTP ditulis supervisor ke
`/data/container-runtime/routes/routes.json` dan dibaca front-proxy apa
adanya — menambah project tidak perlu mengubah front-proxy maupun `run.sh`.

Alurnya setelah image pertama ter-publish: push folder project baru ke
repo → auto-sync (maks. `AUTO_SYNC_INTERVAL`, atau tombol **Sync +
Jalankan** di homepage) → supervisor yang sedang jalan menemukannya pada
pemeriksaan 5 detikannya, me-rebuild image bersama sekali (hash konteks
berubah), lalu menjalankan containernya dari image itu.
Bila `run.sh` supervisor sendiri yang berubah, `supervisor.sh` me-restart
supervisor otomatis pada auto-run berikutnya (hash file dibandingkan).
Perubahan **kode/config** project yang sudah jalan terdeteksi dari hash
spec+konteks image bersama: container di-recreate dan image bersama
di-rebuild otomatis (konsekuensi satu image bersama: recreate ikut
menyentuh container lain sebentar — build gagal/throttle tidak menyentuh
container lama sama sekali, versi lama tetap melayani).
Project yang dinonaktifkan (`ENABLE=0`, toggle dimatikan) atau dihapus
dari repo containernya dihentikan+di-`rm` oleh rekonsiliasi supervisor.
Perubahan file image (`/app/...`, `entrypoint.sh`, `Dockerfile`) tetap
butuh rebuild image system-server.

### Transisi: front-proxy native sementara, lalu container mengambil alih

Port publish **tidak pernah menunggu build**: begitu container utama
start, `front-proxy.py` dari image utama dijalankan entrypoint sebagai
proses native sementara (`ENABLE_FRONT_PROXY_NATIVE=1`, pid di
`/data/container-runtime/native-front-proxy.pid`) dan langsung melayani
port publish — rute `/pingy/` dsb. menyusul begitu container proyeknya
naik, sisanya (login/dashboard/API internal) begitu supervisor.sh hidup.
Setelah supervisor selesai membangun image bersama, `ss-front-proxy`
dijalankan dan supervisor menghentikan proses native itu (hanya bila
cmdline-nya cocok `front-proxy.py`), lalu container mengambil alih port
yang sama. Matikan fase native dengan `ENABLE_FRONT_PROXY_NATIVE=0`
(port publish menunggu container seperti model lama).

Transisi lain tetap aman: bila port proyek (5055/443/…) sudah dipakai
proses native lama, container terkait **dilewati** (log “transisi”)
tanpa menyentuh proses yang sedang berjalan.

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
  (internal :8001) dan OpenCode native tetap naik seperti biasa. Port
  publish pertama-tama dilayani front-proxy native sementara dari image
  utama (naik dalam hitungan detik, sebelum build image bersama apa pun);
  setelah ss-front-proxy container mengambil alih, port publish ikut
  mati/hidup bersama Podman + supervisor — konsekuensi yang disengaja
  dari model “supervisor adalah VPS yang menjalankan container project”.
  Bila supervisor Podman mati total, entrypoint menyalakannya lagi lewat
  watchdog (ss-front-proxy lalu naik lagi dari image bersama yang sudah
  ada, tanpa build ulang).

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
| `ENABLE_FRONT_PROXY_NATIVE` | `1` | front-proxy native sementara dari image utama melayani port publish langsung setelah publish (diambil alih ss-front-proxy setelah image bersama siap) |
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
