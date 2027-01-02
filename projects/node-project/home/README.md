# Home (`/`) — `projects/node-project/home`

Halaman utama di rute `/` sekarang dikelola sebagai proyek Node.js di dalam `projects/node-project/`, **bukan** hardcoded di `supervisor.sh` dan **tidak pernah** diambil alih oleh OpenCode (`/oc/`).

## Cara mengubah halaman `/` setelah publish
1. Edit `projects/node-project/home/public/index.html` (atau tambah file CSS/JS/halaman lain di folder `public/`).
2. Commit dan push ke branch `main`.
3. Auto-sync akan menarik perubahan dan `manager.js` otomatis me-restart proyek `home` saja — **tanpa rebuild container** dan tanpa mengganggu OpenCode, gateway, atau proyek lain.

## Placeholder dinamis opsional di `public/index.html`
- `<!--HOSTNAME-->`, `<!--UPTIME-->`, `<!--LOADAVG-->`, `<!--MEMORY-->`, `<!--DISK-->`
- `<!--WORKSPACE-->`, `<!--TOOLCHAIN-->`
- `<!--ROUTES_ROWS-->` (baris tabel dari `routes.json`)

Jika kamu mengganti `public/index.html` seluruhnya dengan halaman kustom sendiri tanpa placeholder, server tetap melayaninya apa adanya.

## Auth
- Mengikuti sesi login `ss_session` dari `/login` (`supervisor.sh`), atau header `Authorization: Bearer <SERVER_TOKEN>` / `X-Access-Token`, atau `ALLOW_NO_AUTH=1`.
- Endpoint health: `GET /healthz` (tanpa auth).
- Endpoint status JSON internal: `GET /__home/status` (butuh auth).
