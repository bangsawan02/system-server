# desktop — KasmVNC + XFCE di rute `/desktop/`

Desktop grafis Linux (XFCE) yang diakses dari browser lewat **KasmVNC**,
pada rute publik **`/desktop/`** di port publish yang sama seperti proyek lain.
Tidak ada image/container baru: project ini adalah proses native yang
dijalankan `manager.js` seperti proyek `node-project` lainnya.

```
browser ──► front-proxy :8000 ──/desktop/* (strip prefix)──► wrapper Node :5059
                                                              │ proxy HTTP/WS
                                                              ▼
                                          KasmVNC internal 127.0.0.1:16901
                                          (Xvnc display :20 + sesi XFCE,
                                           user unix `desktop`)
```

## Kenapa tidak perlu restart container

- **Folder baru otomatis ditemukan.** Manager memindai subfolder
  `projects/node-project/`; `project.env` (`PORT=5059`, `ROUTE=1`,
  `ROUTE_PATH=/desktop`) membuat manager menjalankan wrapper ini dan
  menulis `/desktop` ke `routes.json`. Front-proxy membaca ulang file
  itu dari mtime-nya — **tidak ada perubahan** `Dockerfile`,
  `entrypoint.sh`, compose, maupun `front-proxy.py`.
- **Install on-demand saat pertama jalan.** Bila `kasmvncserver`/`startxfce4`
  belum ada, wrapper menjalankan sendiri `apt-get install` paket XFCE
  ramping (`--no-install-recommends`) + `.deb` KasmVNC resmi (di-cache di
  `/data/desktop/downloads/`), semuanya di container yang sedang berjalan.
  Start berikutnya hanya memeriksa binary (detik), tidak mengulang apt.
  Selama install, `/desktop/` menampilkan halaman progres yang memuat
  ulang otomatis — bukan error.
- **Semua state di volume persisten.** Password VNC (`settings.json`
  mode 600), home XFCE (`/data/desktop/home`), cache `.deb`, dan log
  hidup di `DESKTOP_DIR` (default `/data/desktop`), bukan di repo.
  Home XFCE tetap ada walau container dibuat ulang; binary sistem yang
  hilang di image baru dipasang ulang on-demand seperti di atas.
- **Setting runtime tanpa restart apa pun selain KasmVNC-nya.** Ubah
  password/resolusi/prefix/port internal lewat halaman
  [`/desktop/__settings`](#pengaturan-runtime) — yang di-restart hanya
  proses KasmVNC (anak wrapper). Wrapper, OpenCode, dan proyek lain
  tidak ikut mati.
- **Self-healing.** Bila sesi XFCE/KasmVNC mati di tengah jalan, wrapper
  me-restart-nya dengan backoff di dalam proses yang sama.

> Satu-satunya pengecualian: mengubah kode wrapper ini sendiri
> (`main.js`/`package.json`) me-restart **proyek `desktop` saja** lewat
> hash per-proyek manager (atau `npm run restart -- desktop`) — tetap
> bukan restart container. Env `DESKTOP_*` di compose hanya terbaca
> saat container dibuat; ia hanya dipakai sebagai benih awal
> `settings.json`, selanjutnya file settings yang menang.

## Masuk

Buka **`/desktop/`** — wrapper me-redirect ke klien KasmVNC dengan
`autoconnect=1&path=desktop/websockify`. Parameter `path` itu wajib:
klien KasmVNC membangun URL websocket absolut `ws://host:port/<path>`,
jadi tanpa itu ia menembak `/websockify` di root dan 404. Dengan
parameter tersebut ia menembak `/desktop/websockify`, front-proxy
me-strip prefix-nya, dan sisanya diteruskan wrapper ke KasmVNC internal.

Login yang diminta adalah **Basic Auth KasmVNC** (bukan token server):

- user: `username` di settings (default `desktop`)
- password: `password` di `/data/desktop/settings.json` — dibuat acak
  saat pertama jalan bila belum diisi. Lihat dengan
  `cat /data/desktop/settings.json` lewat SSH/`POST /exec` admin,
  atau langsung ganti di halaman pengaturan di bawah.

## Pengaturan runtime

Halaman **`/desktop/__settings`** (isi token `SERVER_TOKEN`/`DESKTOP_TOKEN`
dulu; token hanya disimpan di `sessionStorage` browser):

| Field | Isi | Efek simpan |
|---|---|---|
| `username` | User login KasmVNC | `.kasmpasswd` dibuat ulang |
| `password` | Password VNC baru (kosong = tidak diubah, ≥6 karakter) | `.kasmpasswd` dibuat ulang |
| `width`/`height` | Resolusi awal 640×768…3840×2160 (default 1280×800, boleh resize dari klien) | `kasmvnc.yaml` + geometry |
| `display` | Nomor display X, default 20 | `kasmvncserver :<display>` |
| `internalPort` | Port loopback KasmVNC, default 16901 | bind KasmVNC |
| `publicPrefix` | Prefix publik, default `desktop` (harus sama dengan rute) | redirect + path websocket |
| `autoInstall` | Install XFCE/KasmVNC on-demand bila binary hilang | guard `ensurePackages()` |

API yang sama untuk skrip:

```bash
TOKEN=...  # SERVER_TOKEN
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:5059/__settings   # GET (tanpa password)
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -X PUT http://127.0.0.1:5059/__settings \
  -d '{"password":"ganti-password-baru","width":1600,"height":900}'
curl -H "Authorization: Bearer $TOKEN" -X POST http://127.0.0.1:5059/__restart
curl http://127.0.0.1:5059/__status   # status publik tanpa rahasia (phase, pid, error)
curl http://127.0.0.1:5059/__healthz
```

> Mengubah `publicPrefix` di sini **tidak** mengubah rute front-proxy —
> rute tetap dari `ROUTE_PATH` di `project.env`. Samakan keduanya bila
> rute publik sengaja diganti, lalu restart proyek `desktop` saja.

## Sesi & file penting (semua di `/data/desktop/`)

| Path | Fungsi |
|---|---|
| `settings.json` (600) | username/password VNC, resolusi, display, port internal, prefix |
| `home/` | HOME user unix `desktop`: profil XFCE persisten |
| `home/.vnc/xstartup` | `exec startxfce4` (tandai `# desktop-project:managed-xstartup`; hapus penanda itu bila mau mengedit manual permanen) |
| `home/.vnc/kasmvnc.yaml` | Hasil generate dari settings setiap start — jangan edit manual |
| `home/.kasmpasswd` | Kredensial KasmVNC (hash) untuk user di settings |
| `downloads/*.deb` | Cache `.deb` KasmVNC (versi dari `kasmVersion`) |
| `apps/firefox-esr/` | Ekstrak tarballresmi Firefox ESR (dari `downloads/firefox-esr-latest.tar.xz`); profil browser tetap di `home/.mozilla/` |
| `tls/server.crt` + `tls/server.key` | Cert/key lokal yang dibuat otomatis. kasmvncserver selalu menuntut file ini terbaca user sesi walau protokol HTTP (≠ snakeoil sistem yang 640 `root:ssl-cert`) |
| `logs/install.log` | Output apt-get/curl saat install on-demand |
| `logs/kasmvncserver.log` | stdout/stderr `kasmvncserver -fg` |
| `status.json` | Status terakhir wrapper (dibaca `npm run status` bila HTTP tak menjawab) |

Browser: **Firefox ESR** sudah termasuk. Ubuntu Jammy tidak punya paket
`firefox-esr` (paket `firefox`-nya hanya stub Snap), jadi wrapper mengunduh
tarball resmi ESR-terbaru dari CDN Mozilla saat pertama start, mengekstraknya
ke `apps/firefox-esr/` (persisten di `/data/desktop`), memasang deps apt
yang kurang bila ada (`libasound2` dsb.), membuat symlink
`/usr/local/bin/firefox-esr` (dan `firefox`), serta launcher menu XFCE
*Firefox ESR*. Profilnya di `home/.mozilla/` milik user `desktop`.
Upgrade ESR: hapus `apps/firefox-esr/` + `downloads/firefox-esr-latest.tar.xz`
lalu `npm run restart -- desktop` — versi terbaru diunduh ulang, container
tidak ikut restart.

Sesi berjalan sebagai user unix `desktop` khusus (dibuat otomatis,
home di atas) — bukan root — dengan sesi tunggal display `:20`.
KasmVNC bind **loopback saja** (`127.0.0.1:<internalPort>`, protokol
HTTP + `require_ssl: false`): TLS publik ditangani lapisan depan
port publish seperti rute `/pingy` lain, dan satu-satunya jalan masuk
dari luar adalah front-proxy → wrapper → Basic Auth KasmVNC.
WebRTC/UDP dimatikan secara implisit (tidak ada jalur UDP lewat
proxy; klien jatuh ke websocket).

### Backup profil Firefox (seperti DB OpenCode)

Profil Firefox (`.config/mozilla/firefox/` dan `.mozilla/` bila ada —
riwayat, bookmark, cookie, login tersimpan; **cache dikecualikan**) di-snapshot
berkala sebagai `firefox-profile.tar.gz` + `firefox-manifest.json`, meniru
mekanisme project `opencode-backup`. Tujuan default-nya sekarang dataset
repo **privat di Hugging Face** bernama `backup`
(`<userHF>/backup`, dibuat otomatis via API bila belum ada):

- provider `huggingface` (default): clone/push git ke
  `huggingface.co/datasets/<user>/backup.git` dengan kredensial
  `oauth2` + token HF. Token dibaca dari env `HF_TOKEN`, atau dari file
  `$FIREFOX_BACKUP_DIR/hf-token` (mode 600, **tidak pernah di-commit**).
  Token fine-grained scoped-repo bisa ditolak `whoami-v1` — bila begitu
  isi `firefoxBackupRepo` eksplisit (`<user>/backup`) atau env `HF_USERNAME`.
  Karena HF menolak file >10MiB di git biasa, tarball snapshot dikirim
  lewat **Git LFS** (`git-lfs` dipasang on-demand, `git lfs install
  --local` per-clone, pola `.gitattributes` ditambahkan tanpa menimpa
  bawaan HF) — amend rolling ter-force-with-lease juga diterima HF,
  terverifikasi;
- provider `github`: seperti sebelumnya — repo privat yang sama dengan
  backup DB OpenCode (`<owner>/opencode-backup`), commit **rolling satu
  commit bermarker sama** (`opencode-backup:`) yang di-`amend` bergantian
  oleh kedua project (`opencode.db.gz` + `firefox-profile.tar.gz`
  berdampingan);
- clone lokal terpisah di `/data/firefox-backup/repo` (+ `state.json`),
  repo tujuan dibuat privat otomatis via API bila belum ada
  (`firefoxBackupAutoCreate`);
- interval default 600 detik (`firefoxBackupIntervalSec`), snapshot
  pertama ±30 detik setelah wrapper start. Atur lewat halaman
  `/desktop/__settings` atau `PUT /__settings` (field `firefoxBackup*`),
  dan trigger manual kapan saja:

```bash
curl -H "Authorization: Bearer $SERVER_TOKEN" -X POST http://127.0.0.1:5059/__firefox-backup
curl http://127.0.0.1:5059/__status   # field firefoxBackup: lastAt/lastSize/lastError/nextInSec
```

Restore manual (sesi desktop/Firefox berhenti dulu, mis. restart project
`desktop` setelahnya): ekstrak `firefox-profile.tar.gz` dari repo backup ke
`/data/desktop/home` lalu `chown -R desktop:desktop` dir mozilla-nya.

## Kelola (tanpa restart container)

```bash
cd projects/node-project
npm run status -- --json        # desktop harus muncul: port 5059, route /desktop
npm run restart -- desktop      # restart wrapper + KasmVNC/XFCE saja
npm run logs -- desktop         # tail log wrapper (install progress tampil di sini)
npm run logs -- desktop -- --lines 300
```

Matikan project ini saja: set `ENABLE=0` di `project.env` lalu
`npm run reload` (manager menghentikan prosesnya, proyek lain tetap hidup).

## Catatan & jebakan

- **Install pertama itu berat** (ratusan MB, beberapa menit tergantung
  jaringan) dan hanya terjadi sekali per container/image. Buka
  `/desktop/` dan tunggu halaman progresnya, atau pantau
  `npm run logs -- desktop`. Memori bebas kecil (< `MIN_MEM_MB`) akan
  terasa; XFCE idle memakai beberapa ratus MB.
- **HTTPS**: KasmVNC internal sengaja HTTP loopback. Bila platform
  publish menyajikan HTTPS (seperti `*.manus.space`), klien memakai
  `wss://` ke front-proxy dan parameter `path` tetap `desktop/websockify`.
- **Blacklist IP KasmVNC dibuat nyaris tak pernah memicu**
  (`blacklist_threshold: 1000000` di yaml hasil generate): semua
  pengunjung tampak dari `127.0.0.1` (front-proxy + wrapper), jadi
  blacklist berbasis IP standar hanya akan mengunci pengguna sah
  setelah salah password beberapa kali. Pengaman yang aktif adalah
  Basic Auth KasmVNC itu sendiri + bind loopback internal.
- **Multi-monitor/screen.html** juga dibantu redirect `path=` oleh
  wrapper; frame WebRTC tidak dipakai, jalur websocket yang diteruskan.
- **Versi KasmVNC** di-pin lewat `kasmVersion` (default `1.5.2`,
  `.deb` Ubuntu jammy dari GitHub kasmtech). Ganti versi lewat
  `/__settings` lalu restart proyek; `.deb` versi lama tetap di cache.
- **Repository sync** tidak menimpa `/data/desktop` apa pun, dan
  folder project ini sengaja tidak berisi settings/log/home
  (lihat `.gitignore`).
