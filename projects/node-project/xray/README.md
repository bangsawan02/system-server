# Xray — VLESS + REALITY + Vision

Project proxy yang dijalankan supervisor node-project sebagai proses native
(`run.sh` dijalankan langsung oleh `manager.js`):

```
projects/node-project/xray/
├── run.sh              # entrypoint: cari/unduh binary, generate config, exec xray
├── config.example.json # contoh config (run.sh membuat aslinya otomatis)
├── README.md
└── .gitignore          # binary lokal, config, data runtime tidak ikut git
```

Default: **VLESS + REALITY + Vision** (`xtls-rprx-vision`) di
`0.0.0.0:443`, target/SNI `www.microsoft.com`. UUID dan pasangan key
REALITY dibuat otomatis pada run pertama.

## Rahasia tersimpan di luar folder project

Config asli (berisi private key) dan link klien disimpan di
`${XRAY_DATA_DIR:-/data/xray}/` — volume persisten `./data` di host —
bukan di folder ini, supaya tidak ikut repo/`git clean` saat sync:

```
{XRAY_DATA_DIR:-/data/xray}/
├── config.json   # 600 — berisi UUID + private key REALITY
├── uuid          # 600 — UUID klien persisten (dari env UUID/XRAY_UUID atau auto-generate)
├── client.txt    # 600 — URI vless://... siap impor ke klien (ganti <SERVER_IP_OR_DOMAIN>)
└── logs/
```

Binary dicari berurutan: `$XRAY_BIN` → `./xray/xray` → `/usr/local/bin/xray`
→ PATH → unduhan resmi XTLS/Xray-core ke
`${TOOLCHAIN_DIR:-/data/toolchains}/xray/<tag>/xray` (checksum SHA-256
dari `.dgst` resmi diverifikasi).

## Halaman `/xray` (URL VLESS lengkap)

Lewat port publish, `GET /xray` dan `GET /xray/` menampilkan halaman
panduan dari `front-proxy.py`. Jika sudah login (`ss_session` dari `/login`)
atau mengirim `Authorization: Bearer <SERVER_TOKEN>` / `X-Access-Token`,
halaman ini menampilkan **URL `vless://` lengkap** beserta detail koneksi
(`UUID`, `PublicKey`, `ShortId`, `SNI`, `Port`, `Flow`) dan tombol **Salin URL**.
Endpoint `GET /xray/uri` mengembalikan URI `vless://` polos (`text/plain`)
untuk akses autentikasi via CLI (`curl`). Jika host di `client.txt` masih
placeholder `<SERVER_IP_OR_DOMAIN>`, otomatis diganti dengan env
`XRAY_CLIENT_HOST` bila diset (atau bisa diubah langsung di halaman sebelum
disalin). Tanpa login/token, rahasia tidak pernah ditampilkan. Koneksi
proxy-nya sendiri tetap langsung ke port Xray (default 443), bukan lewat HTTP.

## Menjalankan / menghentikan

Otomatis saat container start, atau manual lewat API:

```bash
TOKEN=$(cat data/server-token)   # di host: hasil docker compose exec system-server cat /data/server-token
curl -s -X POST http://localhost:8000/repo/run \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"project":"projects/node-project/xray"}'

# Berhenti:
curl -s -X POST http://localhost:8000/repo/stop \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"project":"projects/node-project/xray"}'
```

Log project:
`GET /repo/logs?project=projects/node-project/xray` (auth Bearer), atau file
`logs/` pada `XRAY_DATA_DIR`.

## Deploy hanya lewat repo-sync

Tidak perlu memanggil API manual setelah project ini ter-commit:

1. Commit folder `projects/node-project/xray/` ke repo dan push (binary hasil unduhan
   dan `config.json`/`client.txt` memang di luar repo — lihat
   `.gitignore`; binary manual di `projects/node-project/xray/xray/` dikecualikan
   dari `git clean` saat force-sync, sama seperti OpenCode gateway).
2. Loop auto-sync entrypoint (`AUTO_SYNC_INTERVAL`, default 300 detik)
   menarik commit baru; saat HEAD berubah ia menjalankan
   `--auto-run-projects`, yang mendeteksi `run.sh` ini dan
   menyalakannya. Project yang sudah berjalan dilewati via pidfile,
   jadi tidak dobel.
3. Pada run pertama di container tujuan, `run.sh` mengunduh Xray resmi
   ke `/data/toolchains/xray/<tag>/` dan membuat config + rahasia baru
   di `/data/xray/` — semua persisten lintas sync. UUID klien dimuat dari
   env `UUID` (atau `XRAY_UUID`) dan disimpan persisten di `/data/xray/uuid`;
   bila env kosong pada deploy baru, UUID di-generate lalu dipersistenkan.
   Pasangan key REALITY + short ID tetap per-install (dari `/data/xray/`), jadi
   ambil URI final dari `client.txt` masing-masing server.

Batasan yang memang tidak bisa diambil alih sync: sync hanya mengubah
file **di dalam** container. Mengubah network mode / port publish
Docker adalah aksi host saat container dibuat. Jadi:

- Container sudah `network_mode: host` → sync saja cukup, Xray
  langsung di `:443` host. Tidak ada perintah host lain, kapan pun.
- Container masih mode bridge → sync tetap menjalankan Xray, tapi
  hanya terjangkau dari dalam network container (atau lewat SSH tunnel
  via port 2222 yang sudah terpublish) sampai kamu sekali saja
  recreate dengan `docker-compose.host.yml` di host.

Catatan: supervisor node-project memeriksa container tiap 5 detik —
proses `xray` yang mati dinyalakan lagi otomatis, dan
perubahan kode/config di folder ini terdeteksi dari hash spec per proyek
sehingga hanya `xray` yang di-restart (tanpa build image dan tanpa
mengganggu proyek lain). Restart manual: `npm run restart -- xray`.

## Akses dari host — mode host network

Deployment ini memakai `docker-compose.host.yml` (`network_mode: host`),
jadi **tidak ada mapping port** untuk Xray di `docker-compose.yml`.
Bind `0.0.0.0:443` di dalam container langsung menjadi port 443 host:

```bash
# Di host, sekali saja (recreate bila sebelumnya mode bridge):
docker compose -f docker-compose.yml -f docker-compose.host.yml up -d
# Cek sudah listen di host:
ss -tlnp | grep :443
```

Xray tidak perlu di-restart untuk ini — config yang sudah ada memang
sudah `listen: 0.0.0.0`, jadi begitu container jalan dengan network
host, port 443 langsung terekspos. Batalkan/ganti exposure lewat
firewall host, bukan lewat mapping compose.

Catatan mode host (dari `docker-compose.host.yml`): `ports:` diabaikan,
jadi API (8000), SSHD (22 — bisa bentrok dengan SSH host), gateway
(5055), dan OpenCode (4096) juga bind langsung ke host. Lindungi
dengan firewall.

Alternatif pola repo (`EXTRA_PORTS`, hanya mode bridge): set
`XRAY_LISTEN=127.0.0.1` dan `EXTRA_PORTS=443` di `.env` — entrypoint
menyalakan `socat` `0.0.0.0:443 → localhost:443`. Config yang sudah
terbuat tidak berubah oleh env; hapus `config.json` dulu bila ingin
listen/port berbeda.

## Env override (hanya dipakai saat config dibuat pertama kali)

| Env | Default | Keterangan |
|---|---|---|
| `XRAY_BIN` | — | Path binary xray tertentu |
| `XRAY_VERSION` | `latest` | Tag rilis Xray-core, mis. `26.12.31`/`v26.12.31` (khusus unduhan) |
| `XRAY_DATA_DIR` | `/data/xray` | Folder config/log (fallback `./data` bila `/data` tak bisa ditulis) |
| `XRAY_LISTEN` | `0.0.0.0` | Interface inbound |
| `XRAY_PORT` | `443` | Port inbound |
| `UUID` / `XRAY_UUID` | persisten di `${DATA_DIR}/uuid` | UUID klien (format `8-4-4-4-12`). `XRAY_UUID` lebih prioritas daripada `UUID`; bila berubah, `config.json` & `client.txt` disinkronkan saat restart |
| `XRAY_REALITY_PRIVATE_KEY` / `XRAY_REALITY_PUBLIC_KEY` | di-generate (`xray x25519`) | Pasangan key REALITY |
| `XRAY_REALITY_SHORT_ID` | di-generate (16 hex) | Short ID klien |
| `XRAY_REALITY_DEST` | `www.microsoft.com:443` | Target REALITY (harus dukung TLS 1.3 + HTTP/2) |
| `XRAY_REALITY_SERVER_NAME` | host dari `XRAY_REALITY_DEST` | SNI yang diizinkan |
| `XRAY_CLIENT_HOST` | `<SERVER_IP_OR_DOMAIN>` | Host pada URI di `client.txt` |

**Ganti konfigurasi:** hentikan project, ubah env (di `environment:`
`docker-compose.yml`/override), hapus
`${XRAY_DATA_DIR:-/data/xray}/config.json`, jalankan lagi.
`client.txt` terhapus sendiri akan dipulihkan otomatis dari config.

## Uji cepat sebagai klien lokal

```bash
# Ambil public key & short-id dari client.txt, lalu buat config klien
# sementara dengan inbound socks 127.0.0.1:10808 dan outbound vless di atas.
xray run -c client.json &
curl --socks5-hostname 127.0.0.1:10808 https://example.com -I
```

> Peringatan: REALITY/VLESS adalah kredensial penuh ke server ini.
> Jangan commit `config.json`/`client.txt`, jangan pasang ke host
> publik tanpa firewall, dan hanya jalankan pada jaringan yang kamu kontrol.
