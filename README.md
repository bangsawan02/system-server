# System Server — container maksimal untuk kontrol & eksekusi

Project terpisah yang menjalankan **system server** (Python, tanpa dependensi pip untuk servernya sendiri) di dalam Docker. Container-nya dibuat semaksimal mungkin: privileged, semua capability, jaringan/tools lengkap, plus Docker CLI + daemon di dalamnya.

> ⚠️ **Keamanan dulu:** server ini bisa menjalankan shell/file apa pun di dalam container (setara root). Dengan `privileged: true` itu setara root di host. Pakai hanya di mesin yang kamu kontrol, token kuat, dan **jangan expose ke internet polos** — taruh di balik firewall + reverse proxy HTTPS, atau bind ke localhost/VPN saja.

## Isi project

```
system-server/
├── Dockerfile               # image maksimal: Python3, Node 22, Go, Java, gcc, ffmpeg, docker, chromium (opsional), dll.
├── docker-compose.yml       # jalan maksimal: privileged, cap ALL, tanpa batas resource
├── docker-compose.host.yml  # override opsional: network_mode host
├── entrypoint.sh            # generate token, nyalakan sshd/dockerd (opsional), lalu server
├── server/
│   ├── system_server.py     # kode server (stdlib saja)
│   └── requirements.txt     # paket Python untuk kode yang KAMU jalankan via /run
├── scripts/
│   ├── build-and-run.sh     # build + up + siapkan .env
│   ├── run-local.sh         # jalan tanpa Docker (python3 saja)
│   ├── demo-upstream.sh     # buat repo demo lokal untuk tes repo-sync
│   └── test_smoke.py        # smoke test (stdlib saja)
├── .env.example             # contoh konfigurasi
├── workspace-data/          # -> /workspace di container (hasil kerja file API)
└── data/                    # -> /data di container (token, ssh host key, authorized_keys)
```

## Cara jalan (Docker Compose — cara utama)

```bash
cd system-server
cp .env.example .env
# ganti SERVER_TOKEN dengan token kuat:  openssl rand -hex 32
nano .env

./scripts/build-and-run.sh    # build + docker compose up -d
docker compose logs -f        # lihat log (Ctrl-C untuk keluar)
```

Atau manual: `docker compose up -d --build`.

**Token:** kalau `SERVER_TOKEN` dikosongkan di `.env`, token dibuat otomatis dan tersimpan di `data/server-token` (di host):

```bash
docker compose exec system-server cat /data/server-token
# atau langsung baca file host-nya: data/server-token
```

Server jalan di `http://localhost:8000/` — buka di browser, ada form token + tombol Info / Jalankan Command / Jalankan Python.

### Cara jalan tanpa Compose (plain `docker run`, maximal)

```bash
docker build -t system-server .
docker run -d --name system-server \
  --privileged --cap-add=ALL \
  --security-opt apparmor=unconfined --security-opt seccomp=unconfined \
  --network host \
  -v "$PWD/workspace-data:/workspace" \
  -v "$PWD/data:/data" \
  -e SERVER_TOKEN="$(openssl rand -hex 32)" \
  system-server
```

### Mode network host (override)

```bash
docker compose -f docker-compose.yml -f docker-compose.host.yml up -d --build
```

Dengan mode ini port langsung bind ke host (API di port `PORT`, SSHD di port 22 host — bisa bentrok dengan SSH host).

### Jalan tanpa Docker (coba cepat / debug)

```bash
./scripts/run-local.sh   # butuh python3; token otomatis di data/server-token
```

> Di luar Docker server ini berjalan sebagai user-mu tanpa isolasi. Jangan pakai `ALLOW_NO_AUTH=1` di mesin yang terekspos jaringan.

## System server ini bisa ngapain aja?

Semua endpoint selain `/healthz` dan halaman utama butuh header:

```
Authorization: Bearer <SERVER_TOKEN>
```

(bisa juga `X-Access-Token: <token>` atau query `?access_token=<token>` untuk download dari browser).

| Kemampuan | Endpoint |
|---|---|
| Health check | `GET /healthz` (tanpa token) |
| Info sistem (CPU/RAM/disk/uptime/proses/tools terinstall) | `GET /info`, `GET /tools` |
| **Jalankan shell command** (string bash, atau array argv) | `POST /exec` `{command, cwd?, env?, timeout?}` |
| **Jalankan kode** Python / Bash / Node | `POST /run` `{language, code, cwd?, env?, timeout?, args?}` |
| **Terminal PTY persisten** (sesi bisa ditinggal & dibaca lagi) | `POST /terminal/sessions`, `POST /terminal/sessions/{id}/write`, `GET /terminal/sessions/{id}/read?offset=`, `DELETE /terminal/sessions/{id}` |
| File manager: list/stat/baca | `GET /files/list?path=`, `GET /files/stat?path=`, `GET /files/read?path=&encoding=text\|base64` |
| File manager: tulis/upload/download | `POST /files/write`, `POST /files/upload?path=` (raw body), `GET /files/download?path=` |
| File manager: mkdir/delete/rename/copy/chmod | `POST /files/mkdir\|delete\|rename\|copy\|chmod` |
| Download URL ke file (dengan SHA-256) | `POST /download` `{url, dest?}` |
| Git clone / pull otomatis bila sudah ada | `POST /git/clone` `{repo, dest?, branch?, depth?}` |
| Zip / unzip (aman dari zip-slip) | `POST /archive/zip`, `POST /archive/unzip` |
| Daftar proses & kill proses | `GET /processes`, `POST /processes/kill` |
| Install paket | `POST /packages/pip` `{packages:[...]}`, `POST /packages/apt` `{packages:[...]}` (bisa dimatikan) |
| **Sync repo ini & jalanin semua folder project** | `POST /repo/sync`, `GET /repo/projects`, `POST /repo/run`, `GET /repo/logs`, `GET /repo/processes`, `POST /repo/stop` (detail di bawah) |
| Halaman dashboard browser | `GET /` (Accept: text/html) |

Di dalam container juga tersedia (karena image-nya maksimal): `python3` (+fastapi/flask/requests/pandas/… dari `requirements.txt`), Node 22 + npm, Go, Java+Maven, gcc/g++/cmake, `git`, `ffmpeg`, `sqlite3`, jaringan tools (`curl`, `nmap`, `tcpdump`, `socat`, `strace`, `gdb`, `tmux`, `htop`), `openssh-server`, Docker CLI + daemon + Compose.

## Contoh pakai (curl)

```bash
TOKEN=token-kamu
BASE=http://localhost:8000

# health + info
curl -s $BASE/healthz
curl -s -H "Authorization: Bearer $TOKEN" $BASE/info

# jalankan shell
curl -s -X POST $BASE/exec -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"command":"echo halo; uname -a; df -h /workspace"}'

# jalankan kode python
curl -s -X POST $BASE/run -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"language":"python","code":"print(21*2)"}'

# tulis & baca file (relatif terhadap /workspace)
curl -s -X POST $BASE/files/write -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"path":"catatan/hello.txt","content":"halo dunia\n"}'
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/files/read?path=catatan/hello.txt"

# upload binary mentah
curl -s -X POST "$BASE/files/upload?path=catatan/data.bin" \
  -H "Authorization: Bearer $TOKEN" --data-binary @file.bin

# download dari URL & git clone
curl -s -X POST $BASE/download -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/file.zip","dest":"unduhan/file.zip"}'
curl -s -X POST $BASE/git/clone -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"repo":"https://github.com/user/repo.git","depth":1}'

# install paket
curl -s -X POST $BASE/packages/pip -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"packages":["requests","rich"]}'

# terminal persisten
SID=$(curl -s -X POST $BASE/terminal/sessions -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
curl -s -X POST $BASE/terminal/sessions/$SID/write -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"input":"echo dari terminal\n"}'
sleep 1
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/terminal/sessions/$SID/read?offset=0"
curl -s -X DELETE $BASE/terminal/sessions/$SID -H "Authorization: Bearer $TOKEN"
```

## Repo sync & menjalankan semua project di repo

System server bisa men-sync **repo ini sendiri** (`SYSTEM_REPO_URL`, default
`https://github.com/bangsawan02/system-server.git`) ke `SYSTEM_REPO_DIR`
(default `/workspace/system-server-repo`), lalu **menjalankan semua folder
project** di dalamnya. Sync terjadi saat start (`SYNC_REPO_ON_START=1`),
bisa dipicu manual, dan bisa berkala (`REPO_SYNC_INTERVAL_SECONDS`).

Folder apa pun di repo otomatis dikenali sebagai project bila punya penanda:

| Jenis folder | Penanda | Perintah jalan default |
|---|---|---|
| Python | `requirements.txt` / `pyproject.toml` / `*.py` | `pip install -r requirements.txt` (bila ada) lalu `python3 <entry>` — entry dicari dari `main.py`, `app.py`, `server.py`, `run.py`, dst. (termasuk di `server/`, `src/`, `app/`) |
| Node | `package.json` | `npm/pnpm/yarn install` (sesuai lockfile) lalu `npm start` bila ada script `start`, selain itu `node <main/server.js/index.js>` |
| Shell / SSH | `*.sh` (`run.sh`, `start.sh`, `entrypoint.sh`, …) | `bash <script>` |
| Docker | `Dockerfile` / `docker-compose.yml` | `docker compose up -d`, atau `docker build` + `docker run -d` |
| Go / Rust | `go.mod` / `Cargo.toml` | `go run .` / `cargo run` |

Struktur yang disarankan (folder **`projects/`** — kedalaman 1–2 folder dari root repo ikut dipindai):

```
system-server/
├── server/              # system server itu sendiri -> python: server/system_server.py
├── projects/
│   ├── gateway/         # mis. node/python gateway   -> POST /repo/run {"project":"projects/gateway"}
│   ├── ssh/             # mis. script ssh/dropbear  -> POST /repo/run {"project":"ssh"}
│   └── bot/             # mis. python bot            -> POST /repo/run {"project":"bot"}
└── Dockerfile           # -> docker: docker compose up -d
```

```bash
TOKEN=token-kamu; BASE=http://localhost:8000
AUTH=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')

# sync + lihat project yang dikenali
curl -s -X POST $BASE/repo/sync   "${AUTH[@]}" -d '{}'
curl -s -H "Authorization: Bearer $TOKEN" $BASE/repo/projects
curl -s -H "Authorization: Bearer $TOKEN" $BASE/repo/status

# jalankan foreground (script selesai / CLI) — output langsung kembali
curl -s -X POST $BASE/repo/run "${AUTH[@]}" -d '{"project":"projects/bot","mode":"foreground"}'

# jalankan background (server/gateway yang jalan terus) — dapat pid + file log
curl -s -X POST $BASE/repo/run "${AUTH[@]}" -d '{"project":"projects/gateway"}'
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/repo/logs?project=projects/gateway&lines=50"
curl -s -H "Authorization: Bearer $TOKEN" $BASE/repo/processes
curl -s -X POST $BASE/repo/stop "${AUTH[@]}" -d '{"project":"projects/gateway"}'

# paksa perintah sendiri / matikan auto-install dependensi
curl -s -X POST $BASE/repo/run "${AUTH[@]}" -d '{"project":"projects/ssh","command":"bash run.sh","mode":"foreground","install_deps":false}'
```

Catatan:

- `mode: "auto"` (default): project node/python/go/rust jalan **background** (log di `<repo>/.system-server/logs/<project>.log`), sisanya foreground.
- Sync manual normal memakai `git pull --ff-only`. Bila ada perubahan lokal yang menghalangi, kirim `{"force": true}` untuk `git reset --hard` + `git clean` (untracked files terhapus kecuali `.system-server/`).
- Repo privat: taruh kredensial di URL env (`SYSTEM_REPO_URL=https://x-access-token:<token>@github.com/...`), jangan commit URL berisi token ke repo publik. Token otomatis disamarkan (`***`) di log/respons status.
- Tes repo-sync tanpa internet: `./scripts/demo-upstream.sh` membuat repo demo lokal (gateway/bot/ssh/node-gateway/sleeper), lalu jalankan server dengan `SYSTEM_REPO_URL=file:///tmp/system-server-demo-upstream` dan smoke test dengan `RUN_REPO_TESTS=1`.

## SSH di dalam container

- Default nyala (`START_SSHD=1`), mapping `SSH_PORT:22` (default host `2222`).
- Password root = `SERVER_TOKEN`. Login: `ssh -p 2222 root@localhost`
- SSH key: taruh public key di `data/authorized_keys` sebelum container start (atau copy lalu restart sshd).
- Host key persisten di `data/ssh/`. Matikan SSH dengan `START_SSHD=0` di `.env`.

## Docker di dalam container (Docker-in-Docker)

Dua cara:

1. **Pakai Docker host** — aktifkan baris mount socket di `docker-compose.yml`:
   `- /var/run/docker.sock:/var/run/docker.sock` (client di container bisa mengontrol container host lain).
2. **Docker-in-Docker sendiri** — set `START_DOCKERD=1` di `.env` (butuh `privileged`). Daemon jalan dengan storage `vfs`, log di `data/dockerd.log`.

## Smoke test

```bash
BASE_URL=http://localhost:8000 TOKEN=<token-kamu> python3 scripts/test_smoke.py
```

Menguji health, auth, `/exec`, `/run`, file write/read/list/upload, zip/unzip, terminal PTY, dan `/processes`.

## Konfigurasi penting (.env)

| Variable | Default | Fungsi |
|---|---|---|
| `SERVER_TOKEN` | (kosong = dibuat ke `data/server-token`) | Token API & password SSH root |
| `HOST_PORT` / `SSH_PORT` | `8000` / `2222` | Port di host |
| `START_SSHD` | `1` | Nyalakan SSH server |
| `START_DOCKERD` | `0` | Nyalakan dockerd di dalam container (DinD) |
| `ALLOW_PACKAGE_INSTALL` | `1` | Endpoint `/packages/pip` & `/packages/apt` |
| `ALLOW_NO_AUTH` | `0` | **Tanpa token sama sekali — berbahaya** |
| `ALLOWED_ROOTS` | kosong = `/` | Batasi path file API, mis. `/workspace,/data` |
| `MAX_BODY_MB` / `MAX_FILE_READ_MB` | `64` / `32` | Batas ukuran request & baca file |
| `EXEC_TIMEOUT_SECONDS` / `EXEC_TIMEOUT_MAX_SECONDS` | `120` / `3600` | Timeout eksekusi |
| `INSTALL_GO`, `INSTALL_JAVA`, `INSTALL_RUST`, `INSTALL_BROWSER`, `INSTALL_PYTHON_PACKAGES` | `1,1,0,0,1` | Pilihan isi image saat build |
| `SYSTEM_REPO_URL` | `https://github.com/bangsawan02/system-server.git` | Repo yang di-sync server (kosong = sync mati) |
| `SYSTEM_REPO_BRANCH` / `SYSTEM_REPO_DIR` | `main` / `/workspace/system-server-repo` | Branch & folder clone di container |
| `SYNC_REPO_ON_START` / `REPO_SYNC_INTERVAL_SECONDS` | `1` / `0` | Sync saat start / sync berkala (detik, 0 = mati) |
| `REPO_INSTALL_DEPS` | `1` | `/repo/run`: auto `npm install` / `pip install` dulu |

## Troubleshooting

- **401 Unauthorized:** token salah/kosong. Cek `data/server-token` atau nilai `SERVER_TOKEN` di `.env`, lalu restart: `docker compose up -d`.
- **Container tidak sehat:** `docker compose ps` + `docker compose logs -f system-server`.
- **Port sudah dipakai:** ganti `HOST_PORT`/`SSH_PORT` di `.env`.
- **DinD gagal start:** pastikan container benar-benar privileged dan cek `data/dockerd.log`.
- **`/repo/sync` gagal:** cek `SYSTEM_REPO_URL`/`SYSTEM_REPO_BRANCH`, dan `GET /repo/status`. Bila gagal karena perubahan lokal, pakai `{"force": true}` (reset hard) atau bersihkan manual di `SYSTEM_REPO_DIR`. Repo privat butuh token di URL env.
- **`/repo/run` bilang project tidak ditemukan:** `GET /repo/projects` untuk daftar yang dikenali — folder harus punya penanda runnable (`package.json`, `*.py`/`requirements.txt`, `*.sh`, `Dockerfile`/`docker-compose.yml`, `go.mod`, `Cargo.toml`) maksimal 2 level dari root repo, dan di luar folder yang diskip (`.git`, `node_modules`, dll).
- **Runtime belum ada (mis. project Node.js tapi container belum punya Node):** dengan `RUNTIME_AUTO_INSTALL=1` (default), server otomatis mendownload dan menginstal runtime yang dibutuhkan saat `POST /repo/run` dipanggil — Node.js dari nodejs.org, Go dari go.dev, Rust dari rustup.rs, pip via `ensurepip`. Hasilnya di-cache di `TOOLCHAIN_DIR` (default `/data/toolchains`) yang dipasang sebagai volume, sehingga project berikutnya yang butuh runtime yang sama tidak perlu download ulang. Versi default diatur lewat `NODE_VERSION` dan `GO_VERSION`; versi spesifik bisa ditentukan lewat `.nvmrc`, `package.json` (field `engines.node`), atau `go.mod`.
