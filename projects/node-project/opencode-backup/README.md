# opencode-backup — Backup/Restore Database OpenCode ke Hugging Face

Project di `projects/node-project/` yang membuat **database OpenCode**
(SQLite/WAL di `/data/opencode/data/opencode/opencode.db`) ter-backup
otomatis ke dataset repo privat **Hugging Face** bernama `backup`
(repo yang sama dengan backup profil Firefox project `desktop`) dan bisa
di-restore otomatis darinya. Provider lama GitHub masih bisa dipilih
(`OPENCODE_BACKUP_PROVIDER=github`).

```
OpenCode ──(jalan terus)──► opencode.db (WAL)
                                │ snapshot ONLINE tiap OPENCODE_BACKUP_INTERVAL_SEC
                                │ (sqlite backup API; OpenCode tidak dimatikan)
                                ▼
                     opencode.db.gz + manifest.json
                                │ push (token via GIT_ASKPASS; LFS di HF)
                                ▼
        dataset repo HF PRIVAT <user>/backup (satu repo dgn Firefox desktop)
                                │ restore dari tombol dashboard:
                                │ OpenCode berhenti sesaat, DB ditukar,
                                │ OpenCode nyala lagi (container tetap hidup)
                                ▼
                     opencode.db dipulihkan (+ -wal/-shm lama dibuang)
```

## Kenapa repo backup terpisah (bukan repo ini)?

1. Repo `system-server` di-reset-hard oleh `repo-sync.sh` saat sync —
   clone/snapshot di dalamnya akan terhapus dan isinya ikut laporan
   `dirty`.
2. Snapshot DB adalah data biner yang berubah terus; menaruhnya di repo
   kode membuat histori repo membengkak permanen.
3. DB berisi isi sesi chat (bisa memuat rahasia) — wajib repo **privat**
   khusus backup, terpisah dari kode.

## Perilaku

- **Backup berkala**: service (`npm start`, port `5057`, route
  `/opencode-backup/`) menjalankan snapshot online tiap
  `OPENCODE_BACKUP_INTERVAL_SEC` (default 600 dtk). Bila isi DB tidak
  berubah sejak push terakhir (sha256 sama), push dilewati. Snapshot
  wajib lolos `PRAGMA integrity_check` dan punya tabel sebelum di-push.
- **Rolling (default)**: tiap backup mengamend commit terakhir
  (`git push --force-with-lease`) sehingga repo backup selalu berisi
  tepat satu snapshot — kecil dan tidak membengkak. Set
  `OPENCODE_BACKUP_ROLLING=0` untuk histori commit biasa (bisa rollback
  ke snapshot lama, repo makin besar seiring waktu).
- **Restore**: menolak berjalan saat OpenCode hidup, menolak menimpa DB
  lokal berisi tanpa `--force`/`OPENCODE_RESTORE_FORCE=1` (salinan lama
  disimpan dulu di `$OPENCODE_BACKUP_DIR/pre-restore/`), dan memverifikasi
  integrity + sha256 manifest sebelum memasang file.
- **Restore dari dashboard tanpa restart container**: tombol **Restore**
  di halaman project ini (`/opencode-backup/`) menjalankan siklus proses
  OpenCode saja — snapshot disiapkan & diverifikasi dulu, salinan
  pre-restore dibuat, OpenCode dihentikan graceful, file DB ditukar
  (rename, milidetik), lalu OpenCode dinyalakan lagi oleh watchdog
  entrypoint yang memang sudah ada (relaunch cadangan identik dari
  `/proc` hanya bila watchdog tidak kunjung start). Container,
  supervisor, gateway, dan project lain **tidak** ikut restart; yang
  terputus hanya sesi/terminal yang sedang aktif di OpenCode. Bila
  OpenCode gagal start sesudahnya, DB dikembalikan ke salinan
  pre-restore dan OpenCode coba dinyalakan lagi dari sana. Project ini
  sengaja **tidak** mengubah `entrypoint.sh`/`supervisor.sh` sama sekali,
  jadi semua ini berlaku cukup dengan restart project ini via manager.
- **Kill-switch**: `OPENCODE_BACKUP_GITHUB=0` mematikan loop berkala
  service (backup/restore manual via CLI/API tetap bisa).

## Konfigurasi

Prioritas: env proses > `$OPENCODE_BACKUP_DIR/settings.json` > default.
`settings.json` dibaca ulang tiap operasi sehingga bisa diubah runtime
tanpa restart container.

| Env | Default | Keterangan |
|---|---|---|
| `OPENCODE_BACKUP_PROVIDER` | `huggingface` | `huggingface` = dataset repo HF `backup`; `github` = perilaku lama (<owner>/opencode-backup) |
| `OPENCODE_BACKUP_REPO` | HF: `<userHF>/backup` · GitHub: `<owner>/opencode-backup` | `owner/repo`, nama repo saja, atau URL penuh (`https://…`, `git@…`, `file://…` untuk tes lokal) |
| `HF_TOKEN` | — | Token Hugging Face (env, atau file `hf-token` mode 600 di `OPENCODE_BACKUP_DIR`/dir backup desktop). Token scoped-repo bisa ditolak `whoami` — isi repo eksplisit atau `HF_USERNAME` |
| `OPENCODE_BACKUP_BRANCH` | `main` | Branch di repo backup |
| `OPENCODE_BACKUP_ROLLING` | `1` | `1` = satu commit rolling (amend+force-with-lease); `0` = commit biasa |
| `OPENCODE_BACKUP_AUTO_CREATE_REPO` | `1` | Buat repo privat via API tujuan bila belum ada (butuh token dengan izin cukup). Di HF file snapshot (>10MiB) memakai Git LFS — `git-lfs` dipasang on-demand |
| `OPENCODE_BACKUP_INTERVAL_SEC` | `600` | Interval backup berkala service. **Beda** dari `OPENCODE_BACKUP_INTERVAL` milik entrypoint (arsip tar `OPENCODE_BACKUP_FILE`) |
| `OPENCODE_BACKUP_FIRST_DELAY_SEC` | `15` | Jeda backup pertama setelah service start |
| `OPENCODE_BACKUP_DIR` | `/data/opencode-backup` | Clone repo backup + `state.json` + `settings.json` (volume persisten, di luar repo sistem) |
| `OPENCODE_BACKUP_GITHUB` | `1` | `0` = matikan loop backup berkala service |
| `OPENCODE_BACKUP_WATCHDOG_WAIT_SEC` | `30` | Detik menunggu watchdog entrypoint me-restart OpenCode pada restore dashboard sebelum relaunch cadangan (`0` = langsung relaunch) |
| `OPENCODE_DB_PATH` | `$OPENCODE_DATA_DIR/opencode/opencode.db` (atau `$XDG_DATA_HOME/…`, fallback `/data/opencode/data/opencode/opencode.db`) | Path DB sumber |
| `OPENCODE_PID_FILE` | `$OPENCODE_HOME/opencode.pid` | Dipakai mendeteksi OpenCode hidup (pengaman restore) |
| `OPENCODE_RESTORE_FORCE` | `0` | Boleh menimpa DB lokal berisi saat restore (tetap ditolak bila OpenCode hidup) |
| `GH_TOKEN` | — | Token GitHub untuk repo backup (hanya mode provider `github`). Hanya lewat `GIT_ASKPASS`, tidak ditulis ke remote URL |

## Perintah

```bash
npm start                      # service HTTP :5057 + loop backup (dijalankan manager)
npm run backup                 # satu kali snapshot + push sekarang
npm run restore                # satu kali restore (OpenCode harus mati)
npm run restore -- --force     # …dan timpa DB lokal bila sudah berisi
npm run restore -- --force --restart-opencode  # …dengan siklus berhenti-start OpenCode (seperti tombol dashboard)
npm run status                 # konfigurasi efektif + state terakhir (JSON)
```

HTTP (route `/opencode-backup/` via front-proxy; semua kecuali
`/healthz` butuh header `Authorization: Bearer <token>` /
`X-Access-Token`, token = `OPENCODE_BACKUP_TOKEN` yang diteruskan
manager dari `SERVER_TOKEN`):

| Route | Keterangan |
|---|---|
| `GET /healthz` | Status hidup service (tanpa auth) |
| `GET /status` | Konfigurasi efektif, state backup terakhir, status OpenCode |
| `POST /backup` | Backup+push sekarang (`409` bila sedang berjalan, `502` bila gagal) |
| `POST /restore` (`{"force":true,"restartOpencode":true}`) | Restore dari repo backup. Tanpa `restartOpencode`: `409` bila OpenCode hidup. Dengan `restartOpencode` (tombol dashboard): siklus berhenti-start proses OpenCode saja, container tidak restart; `409` bila instance baru terlanjur start oleh watchdog sebelum file terpasang |

## Restore manual

File DB yang sedang dibuka proses tidak boleh ditukar begitu saja.
Dua jalur aman, keduanya **tanpa restart container**:

1. **Tombol Restore di dashboard** `/opencode-backup/` (disarankan):
   siklus berhenti-start proses OpenCode saja seperti dijelaskan di
   atas.
2. **CLI saat OpenCode sudah mati** (mis. setelah kamu menghentikan
   prosesnya sendiri):

```bash
node projects/node-project/opencode-backup/restore.js            # DB lokal kosong
node projects/node-project/opencode-backup/restore.js --force    # DB lokal ditimpa (tersimpan di pre-restore/)
node projects/node-project/opencode-backup/restore.js --force --restart-opencode  # OpenCode hidup: berhenti sesaat lalu nyala lagi
```

## Keamanan

- Repo backup dibuat **privat** (`private: true`) dan terpisah dari repo
  kode. Isi DB dapat memuat prompt, respons, dan rahasia dari sesi chat —
  jangan pernah commit snapshot ke repo `system-server` (`.gitignore`
  project ini melarang `*.db*` sebagai pengaman).
- Token tujuan (`HF_TOKEN`/file `hf-token`, atau `GH_TOKEN` di mode
  GitHub) hanya diteruskan sebagai env `GIT_ASKPASS` sesaat; remote
  URL clone bersih tanpa token.
- HTTP `POST /backup|/restore` butuh token; halaman `/` tidak pernah
  menanam token di HTML.
