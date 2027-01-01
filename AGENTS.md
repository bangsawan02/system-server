# AGENTS.md — catatan kerja repo ini

Arsitektur native **Ubuntu Jammy** (tanpa Podman, tanpa build/import container image):
`entrypoint.sh` (token, front-proxy native di `$PORT`, sshd, OpenCode di `:4096`, socat) →
`supervisor.sh` (HTTP API di `SYSTEM_PORT=8001`) →
`projects/node-project/run.sh` → `node manager.js start` (process manager native npm/Node.js).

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
