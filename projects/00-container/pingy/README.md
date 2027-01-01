# Pingy Lite — container `ss-pingy` di 00-container

Report website ala pingy.io dari **satu lokasi** (host ini): DNS +
perbandingan authoritative, TCP ping/port check (open/closed/filtered),
timing HTTP (DNS → TCP → TLS → TTFB), SSL/TLS, domain/RDAP — plus mode
monitor `--watch` + webhook bila dijalankan manual di luar container.

Satu file `pingy.js`, tanpa dependensi npm. Di system-server ia berjalan
sebagai container Podman `ss-pingy` yang dibangun dan diawasi supervisor
(`projects/00-container/run.sh`), mengikuti pola `ss-gateway`/`ss-xray`.

| Hal | Nilai |
|---|---|
| Image | `localhost/ss-projects:latest` (image bersama 00-container, `Containerfile.shared`: alpine + nodejs; `pingy.js` di-COPY dari folder ini) |
| Port | `5056` (env `PINGY_PORT`), network host |
| Akses langsung | `http://localhost:5056/` di host (mode bridge: mapping loopback di `docker-compose.yml`) |
| Akses publish satu port | `http://<host>:8000/pingy/` lewat `front-proxy.py` (prefix di-strip) |
| Login | `PINGY_TOKEN` adalah password login gate (`/login`, cookie sesi HttpOnly, logout via POST, rate-limit percobaan) — supervisor meneruskan `SERVER_TOKEN` bila `PINGY_TOKEN` kosong. Token di URL (`?token=`) tidak didukung; klien API memakai header `x-pingy-token` |
| Matikan | `ENABLE_PINGY=0` (dan `ENABLE_PROJECT_CONTAINERS=0` mematikan semua container project) |

## API

| Endpoint | Keterangan |
|---|---|
| `GET /` | Form + report (setelah login; ada kartu cara pakai + info sistem bila `PINGY_TOKEN` aktif) |
| `GET /help` | Panduan cara pakai (publik, tanpa login) |
| `GET /login` | Login gate (cookie sesi) |
| `GET /healthz` | Status + info sistem proses |
| `GET /api/check?target=example.com&port=443&count=4` | Report lengkap JSON |
| `GET /api/tcping?host=1.1.1.1&port=443&count=5` | TCP ping saja |
| `GET /api/scan?host=1.1.1.1&ports=22,443,8080` | Scan port |

## Catatan

- Stateless: tidak perlu volume. Log container dibaca lewat supervisor
  (`podmanw logs ss-pingy`).
- Karena network host, hasil TCP check adalah kondisi egress host ini —
  port yang di-drop firewall host akan tampil `filtered` (timeout),
  bukan `closed`.
- Di luar container, `pingy.js` yang sama bisa dijalankan langsung:
  `node pingy.js example.com`, `--scan`, atau `--watch` (lihat `--help`).
