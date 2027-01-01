#!/usr/bin/env node
'use strict';

/* ============================================================================
 * restore.js — restore database OpenCode dari GitHub (satu kali, lalu keluar)
 *
 * Dipakai sebagai OPENCODE_RESTORE_HOOK oleh entrypoint.sh (berjalan
 * SEBELUM OpenCode start) dan untuk restore manual:
 *
 *   node restore.js [--force] [--reason=<label>]
 *
 * Pengaman (sama seperti backup.js):
 *   - menolak jalan saat OpenCode masih hidup (pid di OPENCODE_PID_FILE);
 *   - menolak menimpa database lokal yang sudah berisi tanpa --force
 *     (atau OPENCODE_RESTORE_FORCE=1); salinan lama disimpan di
 *     $OPENCODE_BACKUP_DIR/pre-restore/ sebelum ditimpa;
 *   - snapshot hasil download wajib lolos integrity_check + sha256
 *     manifest sebelum dipasang, dan file -wal/-shm lama dibuang.
 * ============================================================================ */

const { run } = require('./backup.js');

run(['restore', ...process.argv.slice(2)])
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    console.error(`[opencode-backup] FATAL: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
