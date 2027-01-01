# AGENTS.md — catatan kerja repo ini

System server shell-only: `entrypoint.sh` (token, sshd, OpenCode, socat) →
`supervisor.sh` (HTTP API di `SYSTEM_PORT=8001`) → front-proxy di port publish
(`PORT`, default 8000) → container project di Podman (`projects/00-container`).

## Build & jalankan (lokal, cara utama)

```bash
cp .env.example .env && nano .env          # isi SERVER_TOKEN, HOST_PORT, BIND_ADDRESS
docker compose up -d --build
docker compose logs -f
curl -fsS http://127.0.0.1:$HOST_PORT/healthz
curl -H "Authorization: Bearer $SERVER_TOKEN" http://127.0.0.1:$HOST_PORT/info
```

`HOST_PORT` = port di host, `FRONT_PROXY_PORT` = port publish di dalam container
(kosong = ikut `PORT`/8000). Health check compose memakai `FRONT_PROXY_PORT`.

## Cek cepat setelah start

```bash
# dashboard: 302 -> /login, login page 200, sesi cookie ss_session
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$HOST_PORT/login
# OpenCode UI: /oc/ -> 302 (set cookie oc=1) -> / 200
curl -s -H 'Cookie: oc=1' -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$HOST_PORT/
# project container di dalam Podman
docker compose exec system-server podman --url unix:///run/podman/podman.sock ps
curl -H "Authorization: Bearer $SERVER_TOKEN" "http://127.0.0.1:$HOST_PORT/repo/logs?project=projects/00-container&lines=40"
```

## Jebakan yang sudah ditemukan

- Front-proxy hanya meneruskan `SYSTEM_PATHS`/`SYSTEM_PREFIXES` ke system-server;
  route baru (mis. `/login`) harus ditambahkan di
  `projects/00-container/front-proxy/front-proxy.py`, kalau tidak hasilnya 404
  di port publish walau 8001 sehat.
- `run.sh` 00-container memegang flock `supervisor.lock` di fd 9. Spawn layanan
  berumur panjang (podman service → conmon, dockerd) wajib `9>&-`, kalau tidak
  lock tertinggal dan instance berikutnya selalu "instance lain sudah berjalan".
- Build image bersama (`localhost/ss-projects`) dibatasi 1 percobaan / 5 menit
  (`last-build-attempt-*`). Kalau `projects/00-container` berubah, rebuild image
  utama (`docker compose build`) agar tarball baked `/app/ss-shared.tar.gz`
  cocok lagi dan supervisor memakai jalur `podman import` (cepat).
- Script di dalam image bersama (alpine/busybox) harus POSIX/busybox-friendly:
  `mktemp` busybox menolak template bersufiks (`xxx.XXXXXX.json`).
- Di sandbox Agent Canvas, daemon Docker tidak jalan otomatis: `sudo dockerd &`
  (default iptables), lalu `sudo chmod 666 /var/run/docker.sock`. Network
  bridge buatan Docker perlu MTU 1450 (`/etc/docker/daemon.json`:
  `default-network-opts.bridge.com.docker.network.driver.mtu=1450`), kalau tidak
  koneksi keluar (GitHub, apk/apt, unduhan Xray) menggantung.
- Tanpa akses push ke GitHub: set `SYSTEM_REPO_URL=file:///src` di `.env`
  (compose memount `./:/src:ro`) supaya project dijalankan dari checkout lokal.
