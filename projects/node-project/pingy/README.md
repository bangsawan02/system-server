# Host Tunnel — proyek `pingy` di node-project (pengganti Pinggy)

Tunnel manager & CLI **Node.js zero-dependency** untuk expose layanan lokal
(SSH `:22`, Termux SSH `:8022`, HTTP `:8080`, TLS) **langsung dari host ini**.
Folder/route tetap bernama `pingy` (`/pingy/`, port `5056`) supaya kompatibel
dengan `manager.js`/`front-proxy`, tapi isinya **bukan lagi client Pinggy**:
tidak ada koneksi ke `a.pinggy.io`/`free.pinggy.io` dan tidak ada proses
`ssh -R … tcp@a.pinggy.io` untuk tunnel yang dibuat dari Web UI.

Logikanya menyerupai Pinggy: buat tunnel → dapat alamat publik
(`tcp://<host>:<port>` / `http://…` + connect-hint SSH) → start/stop/restart,
log, auto-start/persist — hanya endpoint publiknya **host ini sendiri**.

| Hal | Nilai |
|---|---|
| Runtime | Native Node.js >= 18, tanpa dependensi npm (`ssh` hanya dipakai mode CLI) |
| Port Web UI | `5056` (env `PINGY_PORT`) |
| Rute `front-proxy` | `/pingy/` (prefix di-strip) |
| Endpoint publik tunnel | Port teralokasi **di host ini** (`TUNNEL_BIND_HOST`, default `0.0.0.0`); host pada URL default `systemsrv-j6yixq6f.manus.space`, bisa diganti runtime (lihat bawah) tanpa restart container |
| Login | `PINGY_TOKEN`/`TUNNEL_TOKEN` (default diteruskan dari `SERVER_TOKEN`), cookie sesi HttpOnly (`pingy_session`, tetap kompatibel) atau header `x-tunnel-token` (`x-pingy-token` lama diterima) |
| Data persisten | `${TUNNEL_DATA_DIR:-/data/pingy}/tunnels.json` + `settings.json` (host publik runtime) (env lama `PINGY_DATA_DIR` diterima; fallback `./data/…`) |

## Cara kerja

### 1. Mode `--serve` (di host ini)

`TunnelManager` men-listen langsung di host ini pada port teralokasi
(`remotePort`, atau acak bila `0`) lalu meneruskan byte TCP ke
`host:localPort` target. Mode `tcp`/`http`/`tls` sama-sama diteruskan
sebagai byte stream transparan — bedanya hanya label URL/connect-hint,
persis seperti tunnel Pinggy dari sudut pandang pengguna.

### 2. Mode CLI dari Termux/mesin lain (ke sshd host ini)

Reverse tunnel SSH diarahkan ke **sshd host ini**, bukan Pinggy —
port teralokasi dibaca dari output `Allocated port … for remote forward`:

```bash
pkg update && pkg install -y openssh
passwd            # set password SSH Termux
sshd              # jalan di port 8022
whoami            # catat username Termux (mis. u0_a123)

ssh -p 22 -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 \
    -R 0:127.0.0.1:8022 root@<HOST-INI>
# sshd membalas: "Allocated port 54321 for remote forward to 127.0.0.1:8022"

ssh -p 54321 u0_a123@<HOST-INI>
```

Atau pakai `pingy.js` langsung di Termux (auto-reconnect & tampilkan hint):

```bash
pkg install -y nodejs openssh
export TUNNEL_PUBLIC_HOST=<HOST-INI>    # IP/domain host ini
export TUNNEL_SSH_PORT=22               # 2222 bila lewat mapping Docker host
node pingy.js termux                    # tunnel 127.0.0.1:8022 ke host ini
node pingy.js expose 8080 --mode http --reconnect
npm run termux
```

Syarat di host ini untuk mode CLI: sshd dengan `AllowTcpForwarding yes`
(default di `entrypoint.sh`); port teralokasi hanya terjangkau dari luar
bila firewall/publish host membukanya dan `GatewayPorts` sshd mengizinkan
bind non-localhost.

## Migrasi dari Pinggy

`tunnels.json` lama (`server: a.pinggy.io`, `sshPort: 443`, token akun
Pinggy) dimigrasi otomatis saat dimuat: server menjadi host publik ini
(`TUNNEL_PUBLIC_HOST`, terakhir `systemsrv-j6yixq6f.manus.space`), port SSH menjadi sshd host
ini (`TUNNEL_SSH_PORT`, default `22`), token Pinggy dikosongkan. Field API
lama `server`/`sshPort`/`authToken` tetap diterima (tapi tidak dipakai mode
serve) agar client lama tidak rusak.

## Web UI & REST API

- `GET /` — Dashboard kelola tunnel, preset Termux SSH / Server SSH / Web Lokal, generator one-liner Termux ke host ini, & log live
- `GET /help` — Panduan expose via host ini (publik)
- `GET /healthz` — Status proses + `via`, `publicHost`, `bindHost` (publik)
- `GET /api/settings` — Host publik efektif (runtime settings / env / bawaan)
- `PUT /api/settings` — Ganti host publik (`{"publicHost":"<IP/domain>"}`); tersimpan di `${dataDir}/settings.json`, langsung berlaku untuk tunnel berjalan — **tanpa restart container**, cukup restart node bila perlu (`npm run restart -- pingy`)
- `GET /api/tunnels` — Daftar tunnel (`via`, `allocatedPort`, `bindHost`, `publicHost`)
- `POST /api/tunnels` — Buat & jalankan tunnel baru (JSON: `name, mode, host, localPort, server, remotePort, sshUser, reconnect, autoStart`)
- `POST /api/tunnels/:id/start|stop|restart` — Kontrol tunnel
- `PUT|PATCH /api/tunnels/:id` — Ubah tunnel (restart listener bila berjalan)
- `DELETE /api/tunnels/:id` — Hentikan & hapus tunnel
- `GET /api/tunnels/:id/logs?lines=100` — Log tunnel

## Restart di system-server

```bash
npm run restart -- pingy
npm run logs -- pingy
```

## Env

| Env | Default | Fungsi |
|---|---|---|
| `TUNNEL_PUBLIC_HOST` | `TUNNEL_HOST`/`PUBLIC_HOST`, terakhir `systemsrv-j6yixq6f.manus.space` | Host publik pada URL tunnel. Untuk deployment lain isi IP/domain host itu, atau lebih baik pakai runtime `PUT /api/settings` (tidak perlu restart container; env compose baru terbaca setelah container dibuat ulang) |
| `TUNNEL_BIND_HOST` | `0.0.0.0` | Interface listen port publik tunnel |
| `TUNNEL_SSH_PORT` | `22` | Port sshd host ini (mode CLI) |
| `TUNNEL_SSH_USER` | `root` | User sshd host ini (mode CLI) |
| `TUNNEL_DATA_DIR` | `/data/pingy` | Lokasi simpan `tunnels.json` |
| `TUNNEL_AUTO_EXPOSE_PORT` | *(kosong)* | Auto-expose port ini saat start (mis. `8022` atau `22`) |
| `TUNNEL_AUTO_EXPOSE_MODE` | `tcp` | Mode tunnel auto-expose (`tcp`/`http`/`tls`) |
| `PINGY_PORT` | `5056` | Port Web UI (tetap dipertahankan) |
| `PINGY_TOKEN` / `TUNNEL_TOKEN` | `SERVER_TOKEN` | Password login Web UI & header token |
| `PINGY_DATA_DIR`, `PINGY_AUTO_EXPOSE_*`, `PINGY_SSH_PORT`, `PINGY_HOST` | — | Nama lama, tetap diterima |

## Catatan exposure

Port publik tunnel bind langsung di host ini. Pada deployment
`network_mode: host` port itu langsung terekspos di host (atur lewat
firewall). Pada mode bridge / publish satu-port (Manus), port teralokasi
hanya terjangkau dari dalam jaringan container/localhost sampai
port-nya diterbitkan/dibuka di host — sama seperti batasan Xray di
`../xray/README.md`.
