# node-project — Process Manager Native (Node.js + npm, Tanpa Podman / Image)

`system-server` menjalankan supervisor `projects/node-project` (`run.sh` → `node manager.js start`).
Tidak ada **Podman**, **Docker daemon**, maupun build/import container image tambahan.
Semua subfolder di sini dijalankan langsung sebagai proses native di Ubuntu Jammy / host.

```
projects/node-project/
├── package.json         # npm scripts: start, restart, reload, stop, status, logs
├── manager.js           # process manager native zero-dependency (Node.js >= 18)
├── run.sh               # wrapper kompatibel untuk supervisor.sh & CLI
├── README.md
├── front-proxy/         # proxy satu port publish (:8000 / $PORT)
├── gateway/             # proxy OpenCode /oc (:5055)
├── pingy/               # Host Tunnel (pengganti Pinggy, listen langsung di host ini) (:5056, ROUTE=1 -> /pingy/)
├── xray/                # Xray VLESS+REALITY (:443)
├── opencode-backup/     # Backup/restore otomatis DB OpenCode ke GitHub (:5057, ROUTE=1 -> /opencode-backup/)
├── desktop/             # KasmVNC + XFCE di browser (:5059, ROUTE=1 -> /desktop/; install on-demand ke /data/desktop)
└── xray-client/         # Klien Xray lokal: proxy HTTP/SOCKS loopback ke server xray (:5058 status loopback, proxy 127.0.0.1:18080/18082)
```

## Layanan Bawaan

| Nama | Command | Port | Catatan |
|---|---|---|---|
| `opencode` *(istimewa)* | `setsid opencode serve --port 4096` *(oleh `entrypoint.sh`)* | `4096` | **Dilindungi** — tidak ikut mati/restart saat `npm run restart` / `npm stop` |
| `front-proxy` | `npm start` (`python3 front-proxy.py`) | `8000` / `$PORT` | Handoff mulus dari proses bootstrap `entrypoint.sh` |
| `gateway` | `npm start` (`python3 main.py`) | `5055` | Proxy `/oc/` ke OpenCode `127.0.0.1:4096` |
| `home` | `5060` | Halaman utama `/` (bisa diubah di `home/public/index.html` tanpa rebuild container; tidak pernah diambil alih OpenCode). Lihat `home/README.md` |
| `pingy` | `npm start` (`node pingy.js --serve`) | `5056` | `ROUTE=1` → `/pingy/` di `front-proxy`; tunnel publiknya host ini sendiri (`TUNNEL_PUBLIC_HOST`), bukan Pinggy eksternal |
| `xray` | `npm start` (`sh run.sh`) | `443` | Config/key tetap persisten di `/data/xray` |
| `opencode-backup` | `npm start` (`node backup.js serve`) | `5057` | Snapshot online `opencode.db` berkala → push ke repo GitHub privat terpisah (default `<owner>/opencode-backup`); restore lewat tombol di dashboard project ini (proses OpenCode berhenti sesaat lalu nyala lagi, container tidak restart). Lihat `opencode-backup/README.md` |
| `desktop` | `npm start` (`node main.js serve`) | `5059` (wrapper, rute `/desktop/`) → KasmVNC internal `127.0.0.1:16901` | Desktop XFCE via KasmVNC: wrapper memasang XFCE + KasmVNC on-demand di container berjalan (tanpa build/restart container), password/resolusi diatur runtime di `/data/desktop/settings.json` atau halaman `/desktop/__settings`; termasuk Firefox ESR (tarball resmi Mozilla di `/data/desktop/apps`) yang profilnya di-backup berkala ke repo yang sama dengan `opencode-backup`. Lihat `desktop/README.md` |
| `xray-client` | `npm start` (`node main.js serve`) | `5058` (status/UI, rute `/client-xray/`) + proxy `18080`/`18082` | Klien Xray: HTTP/SOCKS proxy di `127.0.0.1` menuju server project `xray` (link dari `/data/xray/client.txt` atau input dashboard); request project lain bisa dilewatkan lewat sini (`HTTPS_PROXY=http://127.0.0.1:18080`). UI-nya (status, toggle on/off, input link) di `/client-xray/`, bind tetap loopback + endpoint mutasi butuh token. Lihat `xray-client/README.md` |

## Perintah npm (Restart / Kelola Mudah)

Bisa dijalankan dari root repo maupun dari `projects/node-project/`:

```bash
npm run status                 # lihat status semua proyek (PID, port, route, command)
npm run status -- --json       # output JSON
npm run reload                 # paksa scan ulang proyek baru/berubah (SIGHUP)
npm run restart                # restart semua proyek
npm run restart -- pingy       # restart satu proyek saja (tanpa ganggu proyek lain)
npm run logs                   # tail log manager
npm run logs -- pingy          # tail log proyek tertentu
npm stop                       # hentikan manager dan semua proses anak
```

## Menambah Proyek Baru

1. Buat subfolder baru di `projects/node-project/<nama-proyek>/` (huruf kecil, angka, `-`, `_`).
2. Tambahkan `project.env` opsional, contoh:
   ```env
   PORT=3005
   ROUTE=1
   # ROUTE_PATH=/appku
   # NEED_TOKEN=1
   # ENABLE=1
   # NPM_INSTALL=1
   # COMMAND=npm start
   ```
3. Deteksi perintah otomatis (berurutan):
   - `COMMAND=` di `project.env`
   - `package.json` (otomatis `npm install --omit=dev --no-audit --no-fund` jika `node_modules` belum ada atau `package.json`/`package-lock.json` berubah, lalu `npm start` atau entry `main.js`/`app.js`/`index.js`/`server.js`)
   - `run.sh`
   - `main.py` / `app.py` / `entry.py` / `*.py` pertama
   - `main.js` / `app.js` / `index.js` / `server.js`
4. Push ke GitHub (auto-sync akan otomatis mendeteksi) **atau** jalankan `npm run reload` / `npm run restart -- <nama-proyek>`.
   Setiap proyek punya hash spesifikasi sendiri, jadi menambah/mengubah satu proyek **tidak** mem-build image dan **tidak** merestart proyek lain.

## Buat proyek baru cepat
```bash
npm run new -- nama-proyek
# atau dengan opsi:
npm run new -- nama-proyek --port 5065 --route /custom --need-token
```
