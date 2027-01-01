# 00-container — Bootstrap Container Runtime Tanpa Rebuild Image

Project shell yang memasang & menjalankan container runtime **saat container
system-server start** (terdeteksi `run.sh` → auto-run oleh system-server),
mengikuti pola yang sama dengan `projects/xray`: binary tidak di-commit ke
git, runtime dipasang on-demand, state persisten di `/data`. Tujuannya
memungkinkan project-container berjalan tanpa rebuild image utama setiap
kali kebutuhan runtime berubah — cukup commit folder ini ke repo.

```
projects/00-container/
├── run.sh      # bootstrap + supervisor (leader pidfile, HARUS tetap hidup)
├── README.md
└── .gitignore
```

## Yang dijalankan (dua jalur berdampingan)

1. **Dockerd "dipaksa naik"** (`ENABLE_DOCKERD=1`, **opsional**, default `0` —
   Docker sengaja tidak dipasang di image karena tidak bisa jalan normal di
   gVisor; jalur inilah satu-satunya eksperimennya)
   - Di kernel asli (host target): `dockerd` normal, data-root di
     `${DOCKER_STORAGE_DIR:-/data/docker}` (volume `/data`).
   - Di kernel **gVisor** (lingkungan sandbox): dockerd normal gagal start
     (`Devices cgroup isn't mounted`), jadi ia dijalankan di
     mount-namespace privat yang hierarchy cgroup
     `devices/pids/cpu/cpuacct/memory/cpuset`-nya direkonstruksi dulu,
     dengan `--storage-driver=vfs --bridge=none --iptables=false`.
     Hasil uji: daemon naik dan `docker pull` berhasil, tetapi
     `docker run` masih gagal di mount cgroup runc ke rootfs container
     (`stat /sys/fs/cgroup/docker/<id>: no such file`). Jalur ini
     **eksperimen naik-daemon dulu**; dievaluasi lagi setelah image utama
     di-rebuild (target kernel asli).
2. **Podman service** (`ENABLE_PODMAN=1`, default) — `podman system service`
   pada `unix:///run/podman/podman.sock`, root
   `${PODMAN_STORAGE_DIR:-/data/containers/storage}`, runroot
   `/run/podman-run`. Inilah jalur yang benar-benar bisa menjalankan
   container di gVisor (terbukti: run/exec/logs/stop/build) dan juga di
   host asli.

Supervisor me-restart daemon yang mati dengan backoff (5 dtk → maks. 60 dtk,
reset setelah hidup stabil 60 dtk) dan meneruskan `TERM` ke anak-anaknya.
Kegagalan runtime bersifat **non-fatal**: langkah lain entrypoint
(system-server, gateway, OpenCode) tetap naik seperti biasa.

## Deteksi otomatis sekali (hasil disimpan, tidak berganti)

- **gVisor**: `grep -qi gvisor /proc/version` → mode sandbox: storage `vfs`,
  shim `iptables → iptables-legacy` di depan PATH anak, dan flag penanda
  `$CONTAINER_STATE_DIR/cgroups-disabled` untuk wrapper konsumen.
- **Storage driver**: diuji dengan mount overlay sungguhan di
  mount-namespace privat; hasil disimpan di
  `$CONTAINER_STATE_DIR/storage-driver`. **Jangan mengganti driver secara
  manual** — storage lama tidak terbaca oleh driver lain (buang dulu
  isinya bila memang harus berganti).

Helper untuk project konsumen ditulis setiap boot ke
`$CONTAINER_STATE_DIR/` (`/data/container-runtime`):

- `bin/podmanw` — podman dengan `--root/--runroot/--storage-driver` tetap.
- `env.sh` — sumber oleh `run.sh` project lain (PATH, `DOCKER_HOST`,
  `PODMAN_SOCK`, `CONTAINER_STORAGE_DRIVER`, …).

## Contoh memakai dari project lain

Hati-hati jebakan resolver system-server: folder yang berisi
`docker-compose*.yml` diprioritaskan ke `docker compose up -d` dan
`run.sh` Anda terlewati. Maka project konsumen container memakai
`run.sh` sendiri (compose-nya dinamai `compose.yml`, tidak match glob
resolver), menunggu socket runtime siap, baru menjalankan:

```bash
#!/usr/bin/env bash
. /data/container-runtime/env.sh
for i in $(seq 1 120); do [ -S /run/podman/podman.sock ] && break; sleep 1; done

# Di sandbox gVisor (cgroup tidak lengkap, bridge tidak didukung):
podmanw run -d --name app --network host --cgroups=disabled \
  --root /data/containers/storage ghcr.io/contoh/app:latest
# Di host asli: flag --cgroups=disabled/--network host TIDAK diperlukan.
```

## Env override

| Env | Default | Fungsi |
|---|---|---|
| `ENABLE_DOCKERD` / `ENABLE_PODMAN` | `0` / `1` | Nyalakan jalur dockerd eksperimen / podman service |
| `DOCKER_STORAGE_DIR` | `/data/docker` | data-root dockerd |
| `PODMAN_STORAGE_DIR` | `/data/containers/storage` | storage podman |
| `CONTAINER_STATE_DIR` | `/data/container-runtime` | state, helper, lock |
| `MIN_MEM_MB` | `1024` | ambang peringatan MemAvailable saat install |

## Batasan yang masih berlaku di gVisor

Overlay native & FUSE tidak bisa di-mount (pakai `vfs`), nftables tidak
didukung (shim legacy), bridge networking container gagal di hairpin
mode, `--network none` gagal (`ping_group_range` tidak ada), dan
`--cgroups=disabled` berarti **limit memori per-container tidak
ditegakkan**. Karena itu operasi berat wajib dijaga di level aplikasi:
satu build/run berat dalam satu waktu (`flock`), cek `MemAvailable`
sebelum build, timeout keras — jangan sampai OOM.

## Socket adalah root-equivalent

Socket dockerd/podman memberi kontrol penuh setara `/exec` system-server.
Jangan publish API-nya (mis. TCP 2375) ke luar container; biarkan Unix
socket lokal saja. Di deployment compose, socket ini tidak perlu
di-`ports:`-kan.

## Setelah image utama di-rebuild

Project ini tetap berguna sebagai jalur tanpa-rebuild. Bila kelak
runtime dipanggang ke image (di kernel target asli), project dapat
dimatikan dengan `ENABLE_DOCKERD=0 ENABLE_PODMAN=0` atau menghapus
folder ini dari repo — tidak ada ketergantungan dari project lain
selama konsumennya sudah tidak memanggil `podmanw`/`env.sh`.
