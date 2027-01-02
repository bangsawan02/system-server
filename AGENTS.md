# AGENTS.md — catatan kerja repo ini

Arsitektur native **Ubuntu Jammy** (tanpa Podman, tanpa build/import container image):
`entrypoint.sh` (token, front-proxy native di `$PORT`, sshd, OpenCode di `:4096`, socat) →
`supervisor.sh` (HTTP API di `SYSTEM_PORT=8001`) →
`projects/node-project/run.sh` → `node manager.js start` (process manager native npm/Node.js).

## Prinsip: usahakan agar tak butuh restart container

Perubahan apa pun sebisa mungkin cukup berlaku dengan **restart node proyeknya saja**, bukan restart/recreate container:

- Ubah kode/config di `projects/node-project/<proyek>/` lalu biarkan hash per-proyek `manager.js` yang me-restart proyek itu saja, atau eksplisit `npm run restart -- <nama>` (lihat "Kelola proyek lewat npm" di bawah). OpenCode dan proyek lain harus tetap hidup — verifikasi PID lain tidak berubah sesudahnya.
- **Push dulu, baru restart node**: commit & push ke GitHub sebelum menerapkan restart live, supaya repo adalah sumber kebenaran dan auto-sync tidak menimpa perubahan lokal yang belum ter-push.
- Konfigurasi yang bisa berubah-ubah di runtime (host publik, port, dll.) simpan di data dir persisten (`/data/...`, mis. `settings.json`) dan bisa diubah lewat API/UI proyeknya — **jangan hanya mengandalkan env di `docker-compose.yml`**, karena env compose baru terbaca setelah container dibuat ulang. Contoh: host publik pingy lewat `PUT /api/settings`, bukan wajib `TUNNEL_PUBLIC_HOST` di compose.
- Hindari mengubah `Dockerfile`/`entrypoint.sh`/network mode/port publish compose bila efek yang sama bisa dicapai dari kode proyek. Bila memang tidak terhindarkan, nyatakan eksplisit di jawaban/commit bahwa perubahan itu butuh restart/recreate container dan alasannya.

## Build & jalankan (lokal)

```bash
cp .env.example .env && nano .env          # isi SERVER_TOKEN, HOST_PORT, BIND_ADDRESS
docker compose up -d --build
docker compose logs -f
curl -fsS http://127.0.0.1:$HOST_PORT/healthz
curl -H "Authorization: Bearer $SERVER_TOKEN" http://127.0.0.1:$HOST_PORT/info
```

## Kelola proyek lewat npm

```bash
npm run status                 # lihat PID, port, route
npm run reload                 # scan ulang folder proyek baru
npm run restart -- pingy       # restart satu proyek saja
npm run restart                # restart semua proyek npm (OpenCode tetap hidup)
npm run logs -- pingy          # lihat log proyek
```

## Jebakan yang perlu diingat

- Front-proxy hanya meneruskan `SYSTEM_PATHS`/`SYSTEM_PREFIXES` ke system-server;
  route sistem baru (mis. `/login`) harus ditambahkan di
  `projects/node-project/front-proxy/front-proxy.py`.
- `Dockerfile` berbasis `ubuntu:jammy` dan memasang Node.js 22 LTS + npm dari
  `nodejs.org` (bukan `apt nodejs` Jammy yang masih v12).
- `manager.js` memakai hash **per proyek** (bukan hash bersama seluruh folder),
  jadi menambah/mengubah satu proyek tidak merestart layanan lain.
- `restart_container_supervisor_if_changed()` di `supervisor.sh` menghitung hash
  gabungan `run.sh`, `manager.js`, dan `package.json`.
- Tanpa akses push ke GitHub: set `SYSTEM_REPO_URL=file:///src` di `.env`
  (compose memount `./:/src:ro`) supaya project dijalankan dari checkout lokal.
- Proxy keluar satu host ditangani project `xray-client`: HTTP/SOCKS
  di `127.0.0.1:18080/18082` menuju server Xray project `xray` (link
  dari `/data/xray/client.txt` atau input dashboard di rute publik
  `/client-xray/` — bind app tetap loopback, endpoint mutasi butuh
  token). Selama config xray aktif, env proxy proses OpenCode
  diselaraskan oleh supervisor project ini (cycle proses OpenCode
  saja bila berubah; hati-hati, sesi UI terputus sesaat saat itu).
  Inbound proxy wajib tetap loopback (bind non-loopback =
  open relay); config/link tersimpan hanya di
  `/data/xray-client/{config.json,settings.json}`, jangan commit.
- Desktop grafis ditangani project `desktop` (KasmVNC + XFCE, rute
  `/desktop/`, wrapper `:5059` → KasmVNC loopback `:16901`): XFCE dan
  `.deb` KasmVNC dipasang on-demand ke container berjalan (cache/state di
  `/data/desktop`), jangan dibakar ke `Dockerfile`. Klien KasmVNC
  membangun URL websocket absolut (`/<path>`), jadi rute subpath wajib
  membawa `?path=desktop/websockify` — wrapper yang menanamkannya saat
  redirect dari `/desktop/` dan `/vnc.html`; jangan "perbaiki" dengan
  mengubah front-proxy.
- Backup DB OpenCode ditangani project `opencode-backup`
  (snapshot online berkala ke dataset repo privat HF `backup` — repo
  yang sama dengan backup profil Firefox — clone di
  `/data/opencode-backup`, **bukan** ke repo ini — repo ini di-reset-hard
  saat sync). Restore lewat tombol di dashboard project itu
  (siklus berhenti-start proses OpenCode saja; container tidak restart)
  atau CLI saat OpenCode mati; jangan pernah menukar `opencode.db` saat
  proses OpenCode hidup di luar siklus itu.
- Halaman utama `/` dilayani proyek `projects/node-project/home/` (port `5060`,
  `ROUTE_PATH=/`, `NEED_TOKEN=1`), bukan `supervisor.sh` dan tidak pernah
  diambil alih cookie `oc=1`. OpenCode diakses lewat `/oc/` (`gateway/main.py`
  menyuntikkan fix `history.replaceState` agar router SPA OpenCode tidak error).
- Default `AUTH_SCOPE=all` supaya endpoint API (`/exec`, `/run`, `/files/*`,
  `/repo/*`) wajib autentikasi saat dipublikasikan di Cloud Run.
- Pilih salah satu mekanisme backup OpenCode: hook `OPENCODE_BACKUP_*` di
  `entrypoint.sh` **atau** proyek `projects/node-project/opencode-backup`
  (HF dataset LFS). Di Cloud Run, mount volume persisten ke `/data` agar
  `desktop`, `opencode-backup`, dan sesi OpenCode tidak hilang saat cold start.

## Anti-OOM (wajib untuk semua perintah & build)

Container Cloud Run / runtime memiliki RAM terbatas — **jangan sampai memicu OOM** saat menjalankan atau membangun apa pun:

- Cek sisa memori sebelum instalasi/build berat (bandingkan `MemAvailable` di `/proc/meminfo` atau `free -m` dengan `MIN_MEM_MB`, default `1024` MB). Jika di bawah ambang batas, tunda/ringankan proses atau hentikan sementara proyek non-esensial.
- Jalankan build/install **satu per satu secara berurutan**, jangan paralel (hindari banyak proses `npm install`, `docker build`, atau kompilasi bersamaan).
- Gunakan opsi hemat memori bila memungkinkan: `npm ci --no-audit --no-fund`, `--prefer-offline`, batasi heap Node bila perlu (`NODE_OPTIONS=--max-old-space-size=512`), dan batasi job kompilasi (`MAKEFLAGS=-j1` / `nproc` rendah).
- Jangan membaca file/log/arsip besar sekaligus ke memori; gunakan streaming atau batasi ukuran output (`tail`/`head`).
- Hapus file sementara, tarball unduhan, dan cache build segera setelah selesai.
- Jaga `Dockerfile` tetap ramping — jangan menanam dependensi desktop/toolchain berat ke image utama jika bisa dipasang on-demand atau disimpan di `/data`.
- Untuk auth NVIDIA NIM di OpenCode, set env `NVIDIA_TOKEN` (atau `NVIDIA_API_KEY`); `entrypoint.sh` otomatis meneruskannya ke proses OpenCode, mengisi `auth.json` (mode `600`), dan mendaftarkan provider `nvidia` di `opencode.json` via `{env:NVIDIA_API_KEY}` tanpa menyimpan token ke repo (perubahan `entrypoint.sh` butuh restart/recreate container).
