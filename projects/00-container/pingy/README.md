# Node SSH Pinggy — proyek `pingy` di 00-container

Tunnel manager & CLI **Node.js zero-dependency** untuk expose layanan lokal (seperti **Termux SSH :8022**, OpenSSH `:22`, HTTP `:8080`, atau TLS) melalui reverse SSH **Pinggy** (`a.pinggy.io`).

| Hal | Nilai |
|---|---|
| Runtime | Native Node.js >= 18 + `ssh` (`openssh-client`), tanpa dependensi npm |
| Port Web UI | `5056` (env `PINGY_PORT`) |
| Rute `front-proxy` | `/pingy/` (prefix di-strip) |
| Login | `PINGY_TOKEN` (default diteruskan dari `SERVER_TOKEN`), cookie sesi HttpOnly atau header `x-pingy-token` |
| Data persisten | `${PINGY_DATA_DIR:-/data/pingy}/tunnels.json` (fallback `./data/tunnels.json`) |

## Cara Expose Termux SSH (Langsung di Termux)

```bash
pkg update && pkg install -y openssh
passwd            # set password SSH Termux
sshd              # jalan di port 8022
whoami            # catat username Termux (mis. u0_a123)

ssh -p 443 -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:8022 tcp@a.pinggy.io
```

Atau pakai `pingy.js` langsung di Termux (otomatis auto-reconnect & tampilkan perintah konek SSH):

```bash
pkg install -y nodejs openssh
node pingy.js termux              # expose 127.0.0.1:8022 (TCP)
node pingy.js expose 8080 --mode http --reconnect
npm run termux
```

## Web UI & REST API

- `GET /` — Dashboard kelola tunnel, preset Termux SSH / Server SSH / Web Lokal, generator one-liner Termux, & log live
- `GET /help` — Panduan expose Termux (publik)
- `GET /healthz` — Status proses + path binary `ssh` (publik)
- `GET /api/tunnels` — Daftar tunnel
- `POST /api/tunnels` — Buat & jalankan tunnel baru
- `POST /api/tunnels/:id/start|stop|restart` — Kontrol tunnel
- `DELETE /api/tunnels/:id` — Hentikan & hapus tunnel
- `GET /api/tunnels/:id/logs?lines=100` — Log tunnel

## Restart di system-server

```bash
npm run restart -- pingy
npm run logs -- pingy
```

## Env Opsional

| Env | Default | Fungsi |
|---|---|---|
| `PINGY_PORT` | `5056` | Port Web UI |
| `PINGY_TOKEN` | `SERVER_TOKEN` | Password login Web UI & header `x-pingy-token` |
| `PINGY_DATA_DIR` | `/data/pingy` | Lokasi simpan `tunnels.json` |
| `PINGY_SERVER` | `a.pinggy.io` | Default host server Pinggy |
| `PINGY_SSH_PORT` | `443` | Default port SSH Pinggy |
| `PINGY_AUTH_TOKEN` | *(kosong)* | Token akun Pinggy.io (opsional, untuk auto-expose) |
| `PINGY_AUTO_EXPOSE_PORT` | *(kosong)* | Auto-expose port ini saat start (mis. `8022` atau `22`) |
| `PINGY_AUTO_EXPOSE_MODE` | `tcp` | Mode tunnel auto-expose (`tcp`/`http`/`tls`) |
