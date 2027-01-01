# System Server — Container Maksimal (Shell-Only)

Project terpisah yang menjalankan **system server** ditulis dalam **shell murni**
(tanpa Python sebagai inti). Dockerfile ramping hanya memasang Python 3
dasar dan Podman; Node.js, pip/venv, dan deps aux dipasang/diunduh
supervisor on-demand setelah publish. Binary OpenCode **diunduh
saat docker build** ke `/usr/local/bin/opencode` (versi dari build arg
`OPENCODE_VERSION`, default `v2.5.1`) sehingga setelah publish container
langsung siap — entrypoint menjalankannya dari sana, dan gateway memasangnya
di rute `/oc` pada port `5055`. Go serta versi
Node.js khusus tetap di-unduh & di-instal otomatis saat dibutuhkan, lalu
di-cache di `/data/toolchains` (volume `/data`).

> ⚠️ **Keamanan dulu:** server ini bisa menjalankan shell/file apa pun di dalam
# container (setara root). Dengan `privileged: true` itu setara root di host.
# Pakai hanya di mesin yang kamu kontrol, token kuat, dan **jangan expose ke internet polos** — taruh di balik firewall + reverse proxy HTTPS, atau bind ke localhost/VPN saja.

## Isi project

```
system-server/
├── Dockerfile               # image ramping: bash, git, curl, ssh, Python dasar, Podman, OpenCode (Node/pip/venv on-demand)
├── docker-compose.yml       # jalan maksimal: privileged, cap ALL, runtime on-demand
├── docker-compose.host.yml  # override opsional: network_mode host
├── entrypoint.sh            # generate token, nyalakan sshd (opsional), lalu supervisor.sh via socat
├── supervisor.sh            # KODE SERVER (shell murni, satu proses per koneksi HTTP via socat; mode --auto-run-projects)
├── .env.example             # contoh konfigurasi
├── .dockerignore
├── .gitignore
├── LICENSE
├── data/                    # -> /data di container (token, ssh host key, toolchain cache)
└── workspace-data/          # -> /workspace di container (hasil kerja file API)
```

## Cara jalan (Docker Compose — cara utama)

```bash
cd system-server
cp .env.example .env
# ganti SERVER_TOKEN dengan token kuat:  openssl rand -hex 32
nano .env

docker compose up -d --build
docker compose logs -f        # lihat log (Ctrl-C untuk keluar)
```

**Token:** kalau `SERVER_TOKEN` dikosongkan di `.env`, token dibuat otomatis dan
tersimpan di `data/server-token` (di host):

```bash
docker compose exec system-server cat /data/server-token
# atau langsung baca file host-nya: data/server-token
```

Server jalan di `http://localhost:8000/`. Login gate hanya di rute `/`
(dashboard): tanpa sesi/token, `/` diarahkan ke `/login` dan password-nya
`SERVER_TOKEN`. Route API lain (`/info`, `/exec`, `/files/*`, `/repo/*`, dst.)
bebas diakses tanpa token secara default — set `AUTH_SCOPE=all` di `.env` bila
ingin semua endpoint kembali mewajibkan header `Authorization: Bearer <SERVER_TOKEN>`.
OpenCode tersedia di `http://localhost:4096/`; binary resmi menyajikan UI dari
root, bukan subpath `/oc`. Login dengan username
`opencode` dan password yang sama dengan `SERVER_TOKEN` (atau isi
`data/server-token` bila token dibuat otomatis). Gateway project yang listen
`0.0.0.0:5055` tetap dapat diakses dari host pada `http://localhost:5055`.
Port OpenCode (4096) dan gateway (5055) selalu di-bind ke loopback, begitu juga
API/SSH secara default (atur lewat `BIND_ADDRESS` di `.env`); gunakan reverse
proxy untuk akses melalui domain.

Binary OpenCode diunduh **saat docker build** oleh `Dockerfile` utama ke
`/usr/local/bin/opencode` (arsitektur mengikuti `TARGETARCH`/`uname -m`,
versi dari build arg `OPENCODE_VERSION`, default `v2.5.1`; `OPENCODE_SHA256`
bisa diisi untuk pin sha256 tarball). Jadi setelah publish, container pertama
jalan langsung bisa menyalakan OpenCode tanpa unduhan runtime dan tanpa
binary manual di volume. Entrypoint memprioritaskan: `OPENCODE_BIN` eksplisit
di `.env` → binary baked di image → path lama di repo hasil sync. Path lama
(`.../projects/00-container/gateway/opencode/opencode`, dikecualikan dari
`git clean` saat sync paksa dan tidak di-commit) kini hanya fallback/custom
override; bila ketiganya tidak ada, entrypoint jatuh ke unduhan runtime via
`gateway/main.py --download-opencode`. Konfigurasi dan data OpenCode tetap
disimpan di `data/opencode` agar tetap ada setelah container dibuat ulang.

Project gateway eksternal itu (`projects/00-container/gateway/main.py`, stdlib saja) juga
yang memasang OpenCode di rute **`/oc`** pada port `5055`: ia men-strip prefix
`/oc` lalu meneruskan request ke upstream `:4096`, termasuk path absolut
bawaan UI (`/_assets/*`, `/api/*`, stream event, WebSocket). Jadi OpenCode
bisa dibuka dari satu pintu gateway di `http://localhost:5055/oc/` maupun
langsung di `http://localhost:4096/`.

## System server ini bisa ngapain aja?

| Kemampuan | Endpoint |
|---|---|
| Health check | `GET /healthz` (tanpa token) |
| Info sistem & runtime terinstall | `GET /info`, `GET /tools` |
| **Jalankan shell command** | `POST /exec` `{command, cwd?, timeout?}` |
| **Jalankan kode** (auto-install runtime bila belum ada) | `POST /run` `{language: python|node|bash|sh, code, cwd?, timeout?}` |
| File manager: list/read | `GET /files/list?path=`, `GET /files/read?path=&encoding=text\|base64` |
| File manager: tulis/upload | `POST /files/write`, `POST /files/upload?path=` (raw body) |
| File manager: mkdir/delete | `POST /files/mkdir`, `POST /files/delete` |
| **Sync repo & jalankan semua folder project** | `POST /repo/sync`, `GET /repo/projects`, `POST /repo/run`, `GET /repo/logs`, `POST /repo/stop` |
| Dashboard browser | `GET /` (login gate `/login`, info sistem, tombol Sync + Jalankan) |

Di dalam container tersedia bawaan: `bash`, `curl`, `git`, `ssh`, `socat`,
`jq`, `tar`, Python 3 dasar, Podman, dan binary OpenCode. Node.js dan
pip/venv Python dipasang supervisor on-demand; `iproute2`/`nftables`
sengaja tidak dipasang (semua container project host-network, tidak ada
jalur boot yang membutuhkannya — memasangnya tiap cold start adalah
penyebab publish terasa sampai 4 menit). Build ulang Docker memakai
cache-mount BuildKit (arsip apt + tarball OpenCode) agar unduhan tidak
diulang selama cache builder masih ada. Build utama hanya membawa
OpenCode native (+ `front-proxy.py` sebagai proxy native sementara port
publish); proyek Podman tidak di-build saat docker build — setelah
publish, supervisor 00-container membangun **satu** image bersama
(`projects/00-container/Containerfile.shared`, base alpine) dari repo
hasil sync dan menjalankan semua proyek darinya, dengan ss-front-proxy
mengambil alih port publish dari proses native sementara.
Service Podman dihidupkan
project `projects/00-container` (socket Unix lokal saja); Docker daemon
tidak dipasang karena tidak bisa jalan normal di kernel gVisor. Compiler, Go, serta toolchain
lain tidak dipasang saat build image; pasang hanya bila project membutuhkannya.

## Auto-install runtime (on-demand)

Hanya Python 3 dasar yang baked di image. Saat kamu panggil
`POST /run` atau `POST /repo/run`, supervisor otomatis mengunduh &
memasang runtime yang dibutuhkan bila konfigurasi mengizinkan:

| Runtime | Sumber unduhan | Cache di |
|---|---|---|
| Python (+venv/pip) | `apt-get install python3 python3-pip python3-venv` | sistem (apt, layer container) |
| Node.js | `nodejs.org` (tarball resmi) | `/data/toolchains/node/<ver>/` |
| Go | `go.dev` (tarball resmi) | `/data/toolchains/go/<ver>/` |

Versi default diatur lewat `NODE_VERSION` (default `22`) dan `GO_VERSION`
(default `1.23`) di `.env`. Versi spesifik bisa ditentukan lewat `.nvmrc`,
`package.json` (field `engines.node`), atau `go.mod` — *(deteksi versi spesifik
dalam pengembangan lanjut)*.

Contoh: project Node.js tapi container belum punya Node:

```bash
curl -s -X POST $BASE/run -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"language":"node","code":"console.log(process.version)"}'
# -> Node.js di-download pertama kali, lalu kode dijalankan
```

## Repo sync & menjalankan semua project di repo

System server otomatis men-sync repo
`https://github.com/bangsawan02/system-server.git` branch `main` ke
`/workspace/system-server-repo` setiap container start, lalu bisa menjalankan
project di dalamnya. Default URL/branch ada di `repo-sync.sh` dan bisa
di-override lewat `.env` (`SYSTEM_REPO_URL`, `SYSTEM_REPO_BRANCH`,
`SYSTEM_REPO_DIR`). Untuk menjalankan kode dari checkout lokal, mount repo ini
(docker-compose sudah memetakan `./:/src:ro`) lalu set
`SYSTEM_REPO_URL=file:///src` — berguna saat tidak ada akses push ke GitHub.
Untuk repo privat, isi `GH_TOKEN` di `.env`; token hanya digunakan untuk
autentikasi GitHub dan tidak disimpan di URL remote.

Setelah sync berhasil, saat container start system-server otomatis menjalankan
project yang didukung di subfolder repo (maksimal dua tingkat, misalnya
`projects/00-container/gateway`). Root repo tidak dijalankan. Jika sync gagal, auto-start
dilewati agar tidak menjalankan versi project yang sudah usang. Project yang
ditambahkan ketika container sedang berjalan dapat dijalankan dengan
`POST /repo/sync`, lalu `POST /repo/run`.

Folder project dikenali dari penanda berikut:

| Jenis folder | Penanda | Perintah jalan default |
|---|---|---|
| Python | `requirements.txt` / `pyproject.toml` / `*.py` | install `requirements.txt` (atau project `pyproject.toml`) ke `.venv`, lalu jalankan entry Python |
| Node | `package.json` | `npm install` + `npm start` (fallback tanpa script start: `node <entry>`) |
| Shell / SSH | `*.sh` | `bash <entry dikenal / satu-satunya .sh>` |
| Go | `go.mod` | `go run .` |
| Docker | `docker-compose*.yml` / `.yaml` | `docker compose up -d` (butuh daemon Docker; image ini hanya Podman — lihat `projects/00-container`) |

```bash
TOKEN=token-kamu; BASE=http://localhost:8000
AUTH=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')

# sync + lihat project
curl -s -X POST $BASE/repo/sync   "${AUTH[@]}" -d '{}'
curl -s -H "Authorization: Bearer $TOKEN" $BASE/repo/projects

# jalankan project manual (project yang sama juga otomatis jalan saat startup)
curl -s -X POST $BASE/repo/run "${AUTH[@]}" -d '{"project":"projects/00-container/gateway"}'
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/repo/logs?project=projects/00-container/gateway"
curl -s -X POST $BASE/repo/stop "${AUTH[@]}" -d '{"project":"projects/00-container/gateway"}'

# paksa perintah sendiri
curl -s -X POST $BASE/repo/run "${AUTH[@]}" -d '{"project":"projects/ssh","command":"bash run.sh","mode":"foreground"}'
```

Contoh struktur yang didukung:

```
system-server/
├── projects/
│   ├── gateway/   # node/python gateway
│   ├── ssh/       # script ssh/dropbear
│   └── bot/       # python bot
└── Dockerfile     # -> docker: docker compose up -d
```

## SSH di dalam container

- Default nyala (`START_SSHD=1`), mapping `SSH_PORT:22` (default host `2222`).
- Password root = `SERVER_TOKEN`. Login: `ssh -p 2222 root@localhost`
- SSH key: taruh public key di `data/authorized_keys` sebelum container start.
- Matikan SSH dengan `START_SSHD=0` di `.env`.

## Docker host dari dalam container

**Pakai Docker host** — aktifkan mount socket di `docker-compose.yml`:
`- /var/run/docker.sock:/var/run/docker.sock`

## Konfigurasi penting (.env)

| Variable | Default | Fungsi |
|---|---|---|
| `SERVER_TOKEN` | (kosong = dibuat ke `data/server-token`) | Token API & password SSH root |
| `HOST_PORT` / `SSH_PORT` | `8000` / `2222` | Port di host |
| `BIND_ADDRESS` | `127.0.0.1` | Interface host untuk port API & SSH |
| `START_SSHD` | `1` | Nyalakan SSH server |
| `ALLOW_NO_AUTH` | `0` | **Tanpa token sama sekali — berbahaya** |
| `ALLOWED_ROOTS` | kosong = `/` | Batasi path file API |
| `MAX_BODY_MB` | `64` | Batas ukuran request |
| `RUNTIME_AUTO_INSTALL` | `1` | Auto-install runtime on-demand |
| `TOOLCHAIN_DIR` | `/data/toolchains` | Cache runtime yang diunduh |
| `NODE_VERSION` / `GO_VERSION` | `22` / `1.23` | Versi default runtime |
| `GH_TOKEN` | (kosong) | Token GitHub opsional untuk repo privat; jangan publish token |
| `AUTO_SYNC_ENABLED` | `1` | Nyalakan loop sinkronisasi otomatis saat container hidup |
| `AUTO_SYNC_INTERVAL` | `300` | Interval cek commit baru, dalam detik |
| `EXTRA_PORTS` | (kosong) | Port tambahan di dalam container, comma-separated (contoh `443,8080,1080`) |
| `OPENCODE_VERSION` | `v2.5.1` | Versi binary OpenCode yang diunduh **saat docker build** ke `/usr/local/bin/opencode` (ganti = rebuild) |
| `OPENCODE_SHA256` | (kosong) | Pin sha256 tarball rilis OpenCode (kosong = tanpa verifikasi saat build) |
| `OPENCODE_BIN` | (kosong) | Override path binary OpenCode (default kosong = binary baked di image) |
| `ENABLE_PINGY` | `1` | Jalankan Pingy Lite sebagai container `ss-pingy` di 00-container |
| `PINGY_PORT` | `5056` | Port container `ss-pingy` (juga route `/pingy/` di front-proxy) |
| `PINGY_TOKEN` | (kosong) | Token API Pingy (kosong = teruskan `SERVER_TOKEN`) |
| `FRONT_PROXY_PORT` | (kosong) | Port publish container `ss-front-proxy` (kosong = ikuti env `PORT` platform, lalu 8000) |

## Troubleshooting

- **401 Unauthorized:** token salah/kosong. Cek `data/server-token`.
- **Container tidak sehat:** `docker compose ps` + `docker compose logs -f system-server`.
- **Port sudah dipakai:** ganti `HOST_PORT`/`SSH_PORT` di `.env`.
- **Runtime tidak ter-install:** cek `RUNTIME_AUTO_INSTALL=1` dan log server. Server butuh akses internet untuk mengunduh Node.js/Go.
- **Repo sync gagal:** cek koneksi GitHub dan log container; untuk repo privat pastikan `GH_TOKEN` valid.
- **Proyek baru tidak muncul:** pastikan `AUTO_SYNC_ENABLED=1`, atau panggil manual `POST /repo/sync` lalu `POST /repo/run`. Loop otomatis hanya mendeteksi perubahan `head` GitHub; proyek yang sudah berjalan tidak diulang.
- **Port tambahan (Xray, dll):** isi `EXTRA_PORTS="443,8080,1080"` di `.env`. Container akan menyalakan `socat` untuk setiap port. Untuk akses dari host lewat bridge network, tambahkan mapping satu kali di `docker-compose.override.yml` (atau pakai `docker-compose.host.yml` untuk `network_mode: host`), contoh:
  ```yaml
  ports:
    - "127.0.0.1:443:443"
    - "127.0.0.1:8080:8080"
  ```
  Setelah itu project proxy tinggal diletakkan di `projects/00-container/xray/` dengan `run.sh` yang jalankan Xray, lalu `POST /repo/run {"project":"projects/00-container/xray","mode":"background"}`. Bila memakai `docker-compose.host.yml` (`network_mode: host`), mapping `ports:` tidak diperlukan sama sekali: bind `0.0.0.0` aplikasi (mis. Xray di 443) langsung menjadi port host — lihat catatan di file override itu dan `projects/00-container/xray/README.md`.
