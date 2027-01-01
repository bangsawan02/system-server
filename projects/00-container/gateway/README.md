# Gateway eksternal — OpenCode di rute `/oc`

Project eksternal (di repo hasil sync) yang dijalankan system-server. Binary
OpenCode utama kini baked di image system-server (`/usr/local/bin/opencode`,
diunduh `Dockerfile` utama saat build) dan dijalankan entrypoint sebagai
`opencode serve` di port internal 4096; folder `opencode/opencode` di sini
hanya fallback lama/override manual (dan tetap dipakai bila gateway
dijalankan standalone). Gateway ini memasangnya di rute `/oc` pada port
`5055` (sudah ter-mapping di `docker-compose.yml`), karena binary OpenCode
hanya melayani UI dari root.

```
projects/00-container/gateway/
├── main.py            # gateway stdlib saja: python3 main.py
├── README.md
└── opencode/
    └── opencode       # binary resmi v2.5.1 (tidak di-commit ke git)
```

## Rute

| Rute | Tujuan |
|---|---|
| `GET /` | Halaman indeks gateway |
| `GET /healthz` | Status gateway + upstream |
| `* /oc`, `/oc/*` | Proxy ke OpenCode, prefix `/oc` dibuang |
| `* /api/*`, `/_assets/*`, `/icons/*`, `/event`, … | Proxy ke OpenCode apa adanya (path absolut dari UI) |
| WebSocket (upgrade) | Tunnel socket mentah ke upstream (mis. PTY) |

Login di `/oc/`: user `opencode`, password = `SERVER_TOKEN` (diteruskan
gateway apa adanya ke upstream).

## Menjalankan

Otomatis saat container start (setelah repo sync), atau manual:

```bash
curl -s -X POST http://localhost:8000/repo/run \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"project":"projects/00-container/gateway"}'
```

Env: `GATEWAY_HOST` (default `0.0.0.0`), `GATEWAY_PORT` (default `5055`),
`OPENCODE_UPSTREAM` (default `http://127.0.0.1:4096`),
`GATEWAY_MAX_BODY_MB` (default `64`).

Binary di folder `opencode/` ini sengaja dikecualikan dari `git clean` saat
sync paksa (`force`) di `repo-sync.sh`, dan tidak ikut ter-commit ke git.
Untuk image system-server, ganti versi cukup ubah build arg
`OPENCODE_VERSION` lalu rebuild. Binary folder ini hanya perlu ditimpa
manual bila memakai override `OPENCODE_BIN` atau menjalankan gateway
standalone.
