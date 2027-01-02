# xray-client — Proxy Lokal ke Server Xray

Project di `projects/node-project/` yang menjalankan **Xray sebagai
klien**: membuka HTTP proxy + SOCKS di **loopback** untuk host ini dan
meneruskan semua request keluar lewat server Xray (VLESS+REALITY) milik
project [`xray`](../xray). Project lain di host yang sama tinggal
menunjuk ke proxy lokal ini:

```
curl / npm / git / python (HTTPS_PROXY=http://127.0.0.1:18080)
        │
        ▼
xray-client (127.0.0.1:18080 HTTP, 127.0.0.1:18082 SOCKS)
        │ VLESS+REALITY+Vision (dari /data/xray/client.txt)
        ▼
xray server (project xray, :443) ──► internet
```

Tujuan utamanya: request dari project lain **bisa dilewatkan lewat
proxy** (mis. egress yang harus keluar lewat IP/server Xray) tanpa
mengubah project tersebut selain env proxynya.

## Perilaku

- Sumber link klien: `vless://` pertama di
  `${XRAY_DATA_DIR:-/data/xray}/client.txt` (file milik project server),
  atau `XRAY_CLIENT_URI` bila diisi.
- **Host placeholder** (`<SERVER_IP_OR_DOMAIN>` di client.txt) membuat
  client *belum terkonfigurasi*: status menampilkan alasannya dan
  proses xray tidak dinyalakan. Ganti host di `client.txt`, atau set
  `XRAY_CLIENT_HOST` (env/`settings.json`) — di deployment ini server
  Xray satu host dengan client, jadi `127.0.0.1` sahih (sudah terisi
  di `/data/xray-client/settings.json`). Override itu **hanya**
  dipakai untuk host placeholder; link dengan host asli selalu
  dipakai apa adanya.
- Config client di-generate ke `/data/xray-client/config.json`
  (mode 600; berisi UUID + REALITY public key — jangan pernah commit).
  Routing bawaannya: tujuan `localhost`/IP privat → `direct`, sisanya →
  `proxy`. Daftar CIDR privat ditulis eksplisit (tanpa perlu geoip.dat).
- **Loopback saja**: inbound proxy bind `127.0.0.1` secara default.
  Mengubah `XRAY_CLIENT_BIND` ke non-loopback membuka *open relay* —
  hanya bila paham risikonya (ada peringatan keras di log).
- **Toggle on/off** di dashboard mematikan/menyalakan proses xray anak
  (persisten di `/data/xray-client/state.json`, default awal dari
  `XRAY_CLIENT_ENABLED`); saat off, watch tidak menyalakan anak lagi.
- **Routing request OpenCode**: selama config client xray aktif
  (enabled + terkonfigurasi + proses xray hidup), supervisor project
  ini menyelaraskan env proxy proses OpenCode
  (`HTTP(S)_PROXY=http://127.0.0.1:<http-port>`,
  `ALL_PROXY=socks5h://127.0.0.1:<socks-port>`) — penyesuaian
  me-cycle **proses OpenCode saja** dari spec `/proc` yang sama
  (container tidak restart; sesi UI terputus sesaat). Toggle off /
  config hilang mencabut env itu dengan cara yang sama; child mati
  terus-menerus >30 dtk juga dinyatakan nonaktif (self-heal ke
  direct). Watchdog entrypoint dapat menimpa pidfile OpenCode dengan
  pid spawn gagal-bind — supervisor mengadopsi instance yang
  benar-benar listen di port OpenCode dan menjaga pidfile tetap ke
  arahnya.
- **Input link di dashboard**: link `vless://` yang ditempel
  divalidasi dulu dengan `xray run -test` — yang buruk ditolak (400)
  tanpa disimpan dan tanpa mengganggu proses yang jalan. Link valid
  disimpan sebagai `XRAY_CLIENT_URI` di
  `/data/xray-client/settings.json` (mode 600, di luar repo) dan
  menang atas `client.txt`; mengosongkan input menghapusnya dan
  kembali ke `client.txt`.
- Binary diambil dari toolchain bersama dengan project server
  (`$TOOLCHAIN_DIR/xray/<tag>/xray`); bila belum ada, diunduh dari
  rilis resmi XTLS/Xray-core (terakhir) ke toolchain yang sama.
- File sumber & `settings.json` dipantau tiap
  `XRAY_CLIENT_WATCH_SEC` (default 10 dtk): rotasi link/port/host =
  proses xray anak restart sendiri. Proses xray yang mati tak terduga
  dinyalakan lagi otomatis.
- **Tidak ada perubahan** pada `entrypoint.sh`, `supervisor.sh`, maupun
  `docker-compose.yml` untuk project ini — cukup restart project ini
  via manager (hash per-project), container tidak ikut restart.

## Port

| Port | Apa | Bind |
|---|---|---|
| `5058` (`$PORT`, bisa `XRAY_CLIENT_PORT`) | HTTP status/UI project ini (`/`, `/healthz`, `/status`, `/reload`, `/toggle`, `/link`) | Bind `127.0.0.1`; dipublikasikan front-proxy di rute **`/client-xray/`** (`ROUTE_PATH` di `project.env`) — semua endpoint kecuali `/` + `/healthz` butuh token |
| `18080` (`XRAY_CLIENT_HTTP_PORT`) | HTTP proxy untuk request project lain | `127.0.0.1` |
| `18082` (`XRAY_CLIENT_SOCKS_PORT`) | SOCKS5 proxy (UDP aktif, DNS remote dengan `socks5h`) | `127.0.0.1` |

Port `0` pada salah satu inbound mematikan inbound itu.

## Pakai dari project lain

```bash
HTTPS_PROXY=http://127.0.0.1:18080 HTTP_PROXY=http://127.0.0.1:18080 curl -fsS https://example.com/
ALL_PROXY=socks5h://127.0.0.1:18082 curl -fsS https://example.com/
# npm/git/python-requests menghormati env yang sama; di project lain
# cukup teruskan env tsb ke proses anaknya (manager mewariskan env).
```

Verifikasi cepat: `curl --proxy http://127.0.0.1:18080 https://api.ipify.org`
menampilkan IP egress server Xray, bukan IP host ini langsung.

## Konfigurasi

Prioritas: env proses > `$XRAY_CLIENT_DIR/settings.json` > default.
`settings.json` dibaca ulang tiap reconcile (runtime, tanpa restart).

| Env | Default | Keterangan |
|---|---|---|
| `XRAY_CLIENT_SOURCE` | `$XRAY_DATA_DIR/client.txt` atau `/data/xray/client.txt` | File berisi `vless://` |
| `XRAY_CLIENT_URI` | — | Override penuh link vless (rahasia — jangan ditulis di repo; pakai env host/`settings.json` di `/data`) |
| `XRAY_CLIENT_HOST` | — | Override host upstream (mis. `127.0.0.1` bila server satu host) |
| `XRAY_CLIENT_HTTP_PORT` | `18080` | Port HTTP proxy lokal (`0` = mati) |
| `XRAY_CLIENT_SOCKS_PORT` | `18082` | Port SOCKS5 lokal (`0` = mati) |
| `XRAY_CLIENT_BIND` | `127.0.0.1` | Alamat bind inbound proxy (**jangan** non-loopback kecuali paham risikonya) |
| `XRAY_CLIENT_DIR` | `/data/xray-client` | Tempat `config.json` hasil generate + `settings.json` |
| `XRAY_CLIENT_WATCH_SEC` | `10` | Interval cek perubahan sumber/settings |
| `XRAY_CLIENT_ENABLED` | `1` | Default awal toggle on/off bila `state.json` belum ada (toggle dashboard setelahnya yang menang, persisten) |
| `XRAY_BIN` | toolchain `xray/<tag>/xray` | Override path binary Xray |

## Perintah

```bash
npm start          # status loopback :5058 + proses xray client (dijalankan manager)
npm run status     # ringkasan konfigurasi efektif (tanpa nilai rahasia)
npm run gen        # tulis config.json dari sumber saat ini + ringkasan
# HTTP (rute /client-xray/ via front-proxy, bind tetap loopback):
#   GET /healthz | GET /status | POST /reload
#   POST /toggle {"enabled":true|false}   — nyala/matikan client (persisten)
#   POST /link {"uri":"vless://…"}        — simpan link (divalidasi run -test dulu)
#   POST /link {"uri":""}                 — hapus link tersimpan, kembali ke client.txt
```

## Dashboard `/client-xray/`

Halaman status dengan: kondisi upstream & inbound (listening atau
tidak), versi binary, error terakhir, **toggle on/off**, dan **input
link Xray** (simpan/hapus). Token diminta di halaman itu sendiri dan
hanya disimpan di `sessionStorage` tab browser.

Semua endpoint di atas (kecuali `GET /` dan `GET /healthz`) butuh
header `Authorization: Bearer <token>` / `X-Access-Token` bila
`XRAY_CLIENT_TOKEN`/`SERVER_TOKEN` terisi (manager meneruskannya karena
`NEED_TOKEN=1`); responsnya tidak pernah memuat UUID/public
key/shortId — link aktif hanya ditampilkan sebagai
`vless://••••@host:port`.
