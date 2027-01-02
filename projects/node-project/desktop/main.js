#!/usr/bin/env node
'use strict';

/* ============================================================================
 * desktop — KasmVNC + XFCE di rute /desktop (node-project)
 *
 * Wrapper Node.js zero-dependency yang:
 *   1. Memasang XFCE + KasmVNC on-demand ke container yang SEDANG berjalan
 *      (apt-get + .deb resmi KasmVNC) — hanya bila binary-nya belum ada,
 *      tanpa build ulang image / restart container.
 *   2. Menjalankan KasmVNC (Xvnc + websockify bawaan) sebagai user unix
 *      `desktop` dengan HOME persisten di /data/desktop/home, sesi XFCE
 *      lewat ~/.vnc/xstartup. KasmVNC bind HANYA loopback (127.0.0.1).
 *   3. Menjadi proxy HTTP/WebSocket di PORT project (5059) menuju KasmVNC
 *      internal, dan mengarahkan "/" ke klien KasmVNC dengan parameter
 *      path=<prefix>/websockify agar WebSocket tetap lewat /desktop/
 *      (klien KasmVNC membangun URL ws://host:port/<path> secara absolut;
 *      tanpa parameter itu ia akan menembak /websockify di root dan 404
 *      di front-proxy).
 *
 * "Sebisa mungkin tidak restart container":
 *   - Folder ini ditemukan manager.js otomatis (hash per-proyek); rute
 *     /desktop ditulis ke routes.json dan dibaca ulang front-proxy dari
 *     mtime file — Dockerfile/entrypoint/front-proxy tidak perlu diubah.
 *   - Semua state persisten (settings.json berisi password VNC, home XFCE,
 *     cache .deb, log) hidup di DESKTOP_DIR (default /data/desktop),
 *     BUKAN di repo/container layer.
 *   - Password/resolusi/prefix/port internal bisa diubah runtime lewat
 *     /__settings (butuh token); yang di-restart hanya proses KasmVNC
 *     (anak wrapper ini), wrapper + proyek lain + OpenCode tetap hidup.
 *   - Bila XFCE/KasmVNC mati di tengah jalan, wrapper me-restart-nya
 *     sendiri dengan backoff — container tidak ikut restart.
 *   - Profil Firefox di-snapshot berkala (tar.gz) ke repo GitHub PRIVAT
 *     yang sama dengan backup DB OpenCode (default <owner>/opencode-backup),
 *     dengan commit rolling bermarker sama — seperti DB OpenCode.
 *
 * Perintah:
 *   node main.js serve    Jalankan wrapper + KasmVNC/XFCE (default)
 *   node main.js status   Tampilkan status dari wrapper yang berjalan
 * ============================================================================ */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PROJECT = 'desktop';
const DESKTOP_DIR = process.env.DESKTOP_DIR || '/data/desktop';
const HOME_DIR = path.join(DESKTOP_DIR, 'home');
const VNC_DIR = path.join(HOME_DIR, '.vnc');
const RUN_DIR = path.join(DESKTOP_DIR, 'run');
const LOGS_DIR = path.join(DESKTOP_DIR, 'logs');
const DOWNLOADS_DIR = path.join(DESKTOP_DIR, 'downloads');
const SETTINGS_FILE = path.join(DESKTOP_DIR, 'settings.json');
const STATUS_FILE = path.join(DESKTOP_DIR, 'status.json');
const KASMPASSWD_FILE = path.join(HOME_DIR, '.kasmpasswd');
const KASMPASSWD_FP_FILE = path.join(DESKTOP_DIR, 'kasmpasswd.fingerprint');
const INSTALL_LOG = path.join(LOGS_DIR, 'install.log');
const KASM_LOG = path.join(LOGS_DIR, 'kasmvncserver.log');
const TLS_DIR = path.join(DESKTOP_DIR, 'tls');
const TLS_CERT = path.join(TLS_DIR, 'server.crt');
const TLS_KEY = path.join(TLS_DIR, 'server.key');
const APPS_DIR = path.join(DESKTOP_DIR, 'apps');
const FIREFOX_DIR = path.join(APPS_DIR, 'firefox-esr');
const FIREFOX_BIN = path.join(FIREFOX_DIR, 'firefox');
const FIREFOX_TAR = path.join(DOWNLOADS_DIR, 'firefox-esr-latest.tar.xz');
// Dependensi sistem tarball Firefox ESR yang tidak dibundel. Sebagian
// besar sudah datang bersama stack XFCE; yang dicek/dipasang di sini
// hanya yang kurang (mis. libasound2 di container segar).
const FIREFOX_DEPS = ['libasound2', 'libgtk-3-0', 'libnss3', 'libnspr4', 'libdbus-glib-1-2', 'libxt6'];
// Backup profil Firefox meniru project opencode-backup: snapshot tar.gz
// berkala di-push ke repo privat yang SAMA (default <owner>/opencode-backup,
// file firefox-profile.tar.gz + firefox-manifest.json berdampingan dengan
// opencode.db.gz) memakai SATU commit rolling bermarker identik
// ('opencode-backup:') agar kedua project saling me-amend commit yang sama
// alih-alih menimpa. Clone lokal terpisah di FF_BACKUP_DIR supaya worktree
// kedua project tidak saling reset saat snapshot bersamaan.
const FF_BACKUP_DIR = process.env.FIREFOX_BACKUP_DIR || '/data/firefox-backup';
const FF_BACKUP_REPO_DIR = path.join(FF_BACKUP_DIR, 'repo');
const FF_BACKUP_STATE = path.join(FF_BACKUP_DIR, 'state.json');
const FF_BACKUP_TMP = path.join(FF_BACKUP_DIR, '.tmp');
const FF_BACKUP_TOKEN_FILE = path.join(FF_BACKUP_DIR, 'hf-token'); // token Hugging Face (600, TIDAK pernah di-commit)
const FF_SNAPSHOT_MARKER = 'opencode-backup:'; // harus sama dengan MARKER di opencode-backup/backup.js
const FF_TAR_EXCLUDES = [
  '*/cache2', '*/Cache', '*/startupCache', '*/shader-cache',
  '*/storage/default/*/cache', '*/.parentlock', '*/lock',
  '*.sqlite-wal', '*.sqlite-shm', '*.sqlite-journal', '*-wal', '*-shm',
  // Blob besar yang diunduh ulang Firefox sendiri (bukan data pengguna);
  // dikeluarkan supaya snapshot tetap jauh di bawah batas file GitHub 100MB.
  '*/security_state/crlite.filter', '*/gmp-*', '*/storage/permanent/chrome',
];
const FF_BACKUP_README = `# Backup profil Firefox ESR

Repo ini berisi snapshot terbaru profil Firefox ESR dari desktop di rute
\`/desktop/\` (project \`desktop\`, file \`firefox-profile.tar.gz\` +
\`firefox-manifest.json\`), ditulis otomatis oleh system-server. Isinya
bisa memuat data browser (riwayat, cookie, login tersimpan) — repo ini
PRIVAT dan tidak untuk dibagikan.
(Di mode provider GitHub repo ini adalah repo yang sama dengan backup
DB OpenCode, dengan commit rolling yang sama.)

Restore profil Firefox (sesi desktop/Firefox harus berhenti dulu):

\`\`\`bash
tar -xzf firefox-profile.tar.gz -C /data/desktop/home
chown -R desktop:desktop /data/desktop/home/.config/mozilla /data/desktop/home/.mozilla 2>/dev/null || true
\`\`\`
`;
const OS_USER = 'desktop'; // user unix pemilik sesi XFCE (terpisah dari user login VNC)
const XFCE_PACKAGES = [
  'xfce4-session', 'xfwm4', 'xfce4-panel', 'xfdesktop4', 'thunar',
  'xfce4-terminal', 'xfce4-settings', 'xfce4-appfinder', 'mousepad',
  'dbus-x11', 'x11-utils', 'xdg-utils',
  'fonts-dejavu-core', 'fonts-liberation', 'xfonts-base',
];
const REQUIRED_BINS = [
  ['kasmvncserver', '/usr/bin/kasmvncserver'],
  ['Xkasmvnc', '/usr/bin/Xkasmvnc'],
  ['startxfce4', '/usr/bin/startxfce4'],
  ['xfce4-session', '/usr/bin/xfce4-session'],
  ['dbus-launch', '/usr/bin/dbus-launch'],
  ['xdpyinfo', '/usr/bin/xdpyinfo'],
];
const MAX_BODY = 1024 * 1024;

const state = {
  phase: 'starting', // starting | installing | ready | failed
  step: '',
  ready: false,
  kasmChild: null,
  kasmPid: 0,
  kasmStartedAt: 0,
  restarts: 0,
  failCount: 0,
  nextRetryAt: 0,
  lastError: null,
  shuttingDown: false,
  starting: false,
};
let settings = null;
let installTail = [];

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function sleepInterruptible(ms) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (state.shuttingDown || Date.now() - start >= ms) return resolve();
      setTimeout(tick, 200);
    };
    tick();
  });
}
function log(msg) {
  const line = `[desktop] ${msg}`;
  try { process.stderr.write(line + '\n'); } catch {}
}
function sha256String(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const idx = s.lastIndexOf(')');
    if (s.slice(idx + 2, idx + 3) === 'Z') return false;
    return true;
  } catch { return false; }
}
function pidCmdlineIncludes(pid, needle) {
  if (!isPidAlive(pid)) return false;
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(needle); } catch { return true; }
}
function ensureDirs() {
  for (const d of [DESKTOP_DIR, HOME_DIR, VNC_DIR, RUN_DIR, LOGS_DIR, DOWNLOADS_DIR, TLS_DIR, APPS_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch {}
  }
}
function writeAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  if (mode) try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, filePath);
}
function appendInstallLog(text) {
  try { fs.appendFileSync(INSTALL_LOG, text); } catch {}
  for (const line of String(text).split(/\r?\n/)) {
    if (line.trim()) installTail.push(line);
  }
  if (installTail.length > 40) installTail = installTail.slice(-40);
}

// --- Settings (runtime, persisten di DESKTOP_DIR) ---------------------------

function defaultSettings() {
  return {
    username: 'desktop', // user login KasmVNC (bukan user unix)
    password: '',
    width: 1280,
    height: 800,
    depth: 24,
    display: 20,
    internalPort: 16901,
    publicPrefix: 'desktop',
    autoInstall: true,
    kasmVersion: '1.5.2',
    firefoxBackupEnabled: true,
    firefoxBackupProvider: 'huggingface', // 'huggingface' (dataset privat) | 'github'
    firefoxBackupIntervalSec: 600,
    firefoxBackupRepo: '', // HF: kosong = <userHF>/backup; GitHub: kosong = <owner>/opencode-backup
    firefoxBackupBranch: 'main',
    firefoxBackupRolling: true,
    firefoxBackupAutoCreate: true,
  };
}

function envSeedSettings() {
  const seed = {};
  const str = (k, key) => { if (process.env[k]) seed[key] = process.env[k]; };
  const int = (k, key) => {
    if (/^\d+$/.test(process.env[k] || '')) seed[key] = Number(process.env[k]);
  };
  str('DESKTOP_USERNAME', 'username');
  str('DESKTOP_VNC_PASSWORD', 'password');
  if (!seed.password) str('DESKTOP_PASSWORD', 'password');
  if (!seed.password) {
    const fallbackTok = process.env.DESKTOP_TOKEN || process.env.SERVER_TOKEN || '';
    if (fallbackTok.length >= 6 && fallbackTok.length <= 128 && !/[\n\r\0]/.test(fallbackTok)) {
      seed.password = fallbackTok;
    }
  }
  int('DESKTOP_WIDTH', 'width');
  int('DESKTOP_HEIGHT', 'height');
  int('DESKTOP_DISPLAY', 'display');
  int('DESKTOP_INTERNAL_PORT', 'internalPort');
  str('DESKTOP_PUBLIC_PREFIX', 'publicPrefix');
  str('DESKTOP_KASM_VERSION', 'kasmVersion');
  str('FIREFOX_BACKUP_REPO', 'firefoxBackupRepo');
  str('FIREFOX_BACKUP_PROVIDER', 'firefoxBackupProvider');
  str('FIREFOX_BACKUP_BRANCH', 'firefoxBackupBranch');
  int('FIREFOX_BACKUP_INTERVAL_SEC', 'firefoxBackupIntervalSec');
  if (process.env.FIREFOX_BACKUP_ENABLED === '0') seed.firefoxBackupEnabled = false;
  if (process.env.FIREFOX_BACKUP_ENABLED === '1') seed.firefoxBackupEnabled = true;
  if (process.env.FIREFOX_BACKUP_ROLLING === '0') seed.firefoxBackupRolling = false;
  if (process.env.FIREFOX_BACKUP_AUTO_CREATE === '0') seed.firefoxBackupAutoCreate = false;
  if (process.env.DESKTOP_AUTO_INSTALL === '0') seed.autoInstall = false;
  if (process.env.DESKTOP_AUTO_INSTALL === '1') seed.autoInstall = true;
  return seed;
}

function sanitizeSettings(input, base) {
  const out = { ...base };
  const bad = (msg) => { throw new Error(msg); };
  if (!input || typeof input !== 'object') bad('body harus JSON object');
  if ('username' in input) {
    const v = String(input.username || '');
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(v)) bad('username tidak valid (huruf kecil/angka/-/_ , diawali huruf/_)');
    out.username = v;
  }
  if ('password' in input && input.password !== '' && input.password != null) {
    const v = String(input.password);
    if (v.length < 6 || v.length > 128 || /[\n\r\0]/.test(v)) bad('password minimal 6 karakter, tanpa baris baru');
    out.password = v;
  }
  const intField = (k, min, max) => {
    if (!(k in input)) return;
    const v = Number(input[k]);
    if (!Number.isInteger(v) || v < min || v > max) bad(`${k} harus bilangan ${min}..${max}`);
    out[k] = v;
  };
  intField('width', 640, 3840);
  intField('height', 480, 2160);
  intField('display', 1, 99);
  intField('internalPort', 1025, 65535);
  if ('depth' in input) {
    const v = Number(input.depth);
    if (![16, 24, 32].includes(v)) bad('depth harus 16, 24, atau 32');
    out.depth = v;
  }
  if ('publicPrefix' in input) {
    const v = String(input.publicPrefix || '').replace(/^\/+|\/+$/g, '');
    if (v && !/^[a-z0-9][a-z0-9/_-]*$/.test(v)) bad('publicPrefix tidak valid');
    out.publicPrefix = v;
  }
  if ('autoInstall' in input) out.autoInstall = input.autoInstall === true;
  if ('firefoxBackupEnabled' in input) out.firefoxBackupEnabled = input.firefoxBackupEnabled === true;
  if ('firefoxBackupProvider' in input) {
    const v = String(input.firefoxBackupProvider || '').trim().toLowerCase();
    if (!['huggingface', 'github'].includes(v)) bad('firefoxBackupProvider harus huggingface atau github');
    out.firefoxBackupProvider = v;
  }
  if ('firefoxBackupRolling' in input) out.firefoxBackupRolling = input.firefoxBackupRolling === true;
  if ('firefoxBackupAutoCreate' in input) out.firefoxBackupAutoCreate = input.firefoxBackupAutoCreate === true;
  if ('firefoxBackupIntervalSec' in input) {
    const v = Number(input.firefoxBackupIntervalSec);
    if (!Number.isInteger(v) || v < 60 || v > 86400) bad('firefoxBackupIntervalSec harus bilangan 60..86400');
    out.firefoxBackupIntervalSec = v;
  }
  if ('firefoxBackupRepo' in input) {
    const v = String(input.firefoxBackupRepo || '').trim();
    if (v.length > 300 || /[\s\n\r\0]/.test(v)) bad('firefoxBackupRepo tidak valid');
    out.firefoxBackupRepo = v;
  }
  if ('firefoxBackupBranch' in input) {
    const v = String(input.firefoxBackupBranch || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(v) || v.includes('..')) bad('firefoxBackupBranch tidak valid');
    out.firefoxBackupBranch = v;
  }
  if ('kasmVersion' in input) {
    const v = String(input.kasmVersion || '');
    if (!/^\d+\.\d+\.\d+$/.test(v)) bad('kasmVersion harus format x.y.z');
    out.kasmVersion = v;
  }
  const wrapperPort = Number(process.env.PORT || 5059) || 5059;
  if (out.internalPort === wrapperPort) bad('internalPort tidak boleh sama dengan PORT wrapper');
  return out;
}

function loadSettings() {
  ensureDirs();
  let fromFile = {};
  try {
    if (fs.existsSync(SETTINGS_FILE)) fromFile = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (err) {
    log(`settings.json tidak terbaca (${err.message}), pakai default`);
  }
  // Urutan: default < env (hanya benih awal) < file settings (menang runtime).
  let merged = sanitizeSettings({ ...envSeedSettings(), ...fromFile }, defaultSettings());
  if (!merged.password) {
    merged.password = crypto.randomBytes(12).toString('base64').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 16);
    log(`password VNC dibuat otomatis dan disimpan di ${SETTINGS_FILE} (mode 600)`);
  }
  settings = merged;
  saveSettings();
  return settings;
}

function saveSettings() {
  writeAtomic(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', 0o600);
}

function publicSettings() {
  const { password, ...rest } = settings;
  return { ...rest, passwordSet: Boolean(password) };
}

function authToken() {
  return process.env.DESKTOP_TOKEN || process.env.SERVER_TOKEN || '';
}
function isAuthorized(req) {
  const token = authToken();
  if (!token) return process.env.ALLOW_NO_AUTH === '1';
  const header = req.headers.authorization || req.headers['x-access-token'] || '';
  const given = header.replace(/^Bearer\s+/i, '').trim();
  return Boolean(given) && timingSafeEq(given, token);
}

function minMemMB() {
  const n = Number(process.env.MIN_MEM_MB);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1024;
}

function readMemAvailableMB() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const m = text.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (m) return Math.floor(Number(m[1]) / 1024);
  } catch {}
  return null;
}

function assertMemoryFor(label, requiredMB = minMemMB()) {
  if (requiredMB <= 0) return;
  const avail = readMemAvailableMB();
  if (avail !== null && avail < requiredMB) {
    throw new Error(`memori bebas terlalu kecil untuk ${label} (${avail} MB < batas ${requiredMB} MB) — ditunda agar tidak OOM`);
  }
}

function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// --- Menjalankan perintah (install/logging) ---------------------------------

function runStreaming(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    log(`menjalankan: ${cmd} ${args.join(' ')}`);
    const child = spawn(cmd, args, {
      cwd: opts.cwd || DESKTOP_DIR,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let done = false;
    let timer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(res);
    };
    const toLog = (chunk) => {
      const text = chunk.toString();
      appendInstallLog(text);
      try { process.stderr.write(text); } catch {}
    };
    child.stdout.on('data', toLog);
    child.stderr.on('data', toLog);
    child.on('error', (err) => finish({ code: -1, error: err.message }));
    child.on('close', (code) => finish({ code }));
    if (opts.input) { try { child.stdin.end(opts.input); } catch {} } else {
      try { child.stdin.end(); } catch {}
    }
    if (opts.timeoutMs) {
      timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, opts.timeoutMs);
      timer.unref?.();
    }
  });
}

function runQuiet(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || DESKTOP_DIR,
    env: { ...process.env, ...(opts.env || {}) },
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { code: res.status == null ? -1 : res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error ? res.error.message : '' };
}

function setPhase(phase, step) {
  state.phase = phase;
  if (step != null) state.step = step;
  writeStatusFile();
}

function writeStatusFile() {
  try {
    writeAtomic(STATUS_FILE, JSON.stringify({
      project: PROJECT,
      phase: state.phase,
      step: state.step || '',
      ready: state.ready,
      wrapperPid: process.pid,
      kasmPid: state.kasmPid || null,
      kasmStartedAt: state.kasmStartedAt ? new Date(state.kasmStartedAt).toISOString() : null,
      restarts: state.restarts,
      lastError: state.lastError,
      display: settings ? settings.display : null,
      internalPort: settings ? settings.internalPort : null,
      wrapperPort: Number(process.env.PORT || 5059) || 5059,
      username: settings ? settings.username : null,
      resolution: settings ? `${settings.width}x${settings.height}x${settings.depth}` : null,
      firefoxEsr: firefoxInstalled(),
      updatedAt: nowIso(),
    }, null, 2) + '\n');
  } catch {}
}

// --- Instalasi on-demand -----------------------------------------------------

function missingBins() {
  const missing = [];
  for (const [name, p] of REQUIRED_BINS) {
    try { fs.accessSync(p, fs.constants.X_OK); } catch { missing.push(name); }
  }
  return missing;
}

function distroCodename() {
  try {
    const m = fs.readFileSync('/etc/os-release', 'utf8').match(/^VERSION_CODENAME=(.+)$/m);
    if (m) return m[1].trim().replace(/^"|"$/g, '');
  } catch {}
  return 'jammy';
}

async function ensurePackages() {
  let missing = missingBins();
  if (missing.length === 0) return;
  if (!settings.autoInstall) {
    throw new Error(`binary belum terpasang (${missing.join(', ')}) dan autoInstall=false. ` +
      `Pasang manual (apt-get install ${XFCE_PACKAGES.join(' ')} + kasmvncserver .deb) atau set autoInstall=true lewat /__settings.`);
  }
  assertMemoryFor('install XFCE/KasmVNC', minMemMB());
  const kasmMissing = missing.includes('kasmvncserver') || missing.includes('Xkasmvnc');
  appendInstallLog(`\n--- [${nowIso()}] install on-demand desktop: hilang ${missing.join(', ')} ---\n`);
  setPhase('installing', 'apt-get update');
  let r = await runStreaming('apt-get', ['update'], { env: { DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 600000 });
  if (r.code !== 0) throw new Error(`apt-get update gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);

  const aptArgs = ['install', '-y', '--no-install-recommends', ...XFCE_PACKAGES];
  if (kasmMissing) {
    setPhase('installing', 'download KasmVNC');
    const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
    if (!arch) throw new Error(`arsitektur tidak didukung untuk .deb KasmVNC: ${process.arch}`);
    const known = ['jammy', 'focal', 'noble', 'resolute'];
    let codename = distroCodename();
    if (!known.includes(codename)) {
      log(`codename ${codename} tidak ada .deb KasmVNC khusus, fallback ke jammy`);
      codename = 'jammy';
    }
    const file = `kasmvncserver_ubuntu_${codename}_${settings.kasmVersion}_${arch}.deb`;
    const debPath = path.join(DOWNLOADS_DIR, file);
    if (!fs.existsSync(debPath)) {
      const url = `https://github.com/kasmtech/KasmVNC/releases/download/v${settings.kasmVersion}/${file}`;
      const tmp = `${debPath}.tmp${process.pid}`;
      r = await runStreaming('curl', ['-fsSL', '--retry', '3', '-o', tmp, url], { timeoutMs: 300000 });
      if (r.code !== 0) throw new Error(`download KasmVNC gagal (exit ${r.code}): ${url}`);
      fs.renameSync(tmp, debPath);
    }
    aptArgs.push(debPath);
  }
  setPhase('installing', kasmMissing ? 'apt-get install XFCE + KasmVNC (sekali ini saja)' : 'apt-get install XFCE');
  r = await runStreaming('apt-get', aptArgs, { env: { DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 1800000 });
  if (r.code !== 0) throw new Error(`apt-get install gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
  missing = missingBins();
  if (missing.length > 0) throw new Error(`install selesai tapi binary masih hilang: ${missing.join(', ')}`);
  appendInstallLog(`--- [${nowIso()}] install on-demand selesai ---\n`);
}

// --- Firefox ESR (tarball resmi Mozilla, persisten di DESKTOP_DIR) ----------
// Ubuntu Jammy hanya punya stub Snap untuk firefox dan tidak punya
// paket firefox-esr sama sekali, jadi ESR diambil dari CDN Mozilla
// (produk esr-latest) dan diekstrak ke DESKTOP_DIR/apps — binary-nya
// ikut bertahan lintas buat-ulang container, hanya deps apt yang
// diperiksa ulang tiap start.

function firefoxInstalled() {
  try { fs.accessSync(FIREFOX_BIN, fs.constants.X_OK); return true; } catch { return false; }
}

function packageInstalled(pkg) {
  const r = runQuiet('dpkg-query', ['-W', '-f=${Status}', pkg]);
  return r.code === 0 && r.stdout.includes('install ok installed');
}

async function ensureFirefox() {
  if (!firefoxInstalled()) {
    if (!settings.autoInstall) {
      throw new Error(`Firefox ESR belum terpasang (${FIREFOX_BIN} tidak ada) dan autoInstall=false. ` +
        'Pasang manual atau set autoInstall=true lewat /__settings.');
    }
    assertMemoryFor('install Firefox ESR', minMemMB());
    if (!fs.existsSync(FIREFOX_TAR)) {
      setPhase('installing', 'download Firefox ESR (tarball resmi Mozilla)');
      const osParam = process.arch === 'x64' ? 'linux64'
        : process.arch === 'arm64' ? 'linux64-aarch64' : null;
      if (!osParam) throw new Error(`arsitektur tidak didukung untuk Firefox ESR: ${process.arch}`);
      const url = `https://download.mozilla.org/?product=firefox-esr-latest-ssl&os=${osParam}&lang=en-US`;
      const tmp = `${FIREFOX_TAR}.tmp${process.pid}`;
      appendInstallLog(`\n--- [${nowIso()}] download Firefox ESR: ${url} ---\n`);
      const r = await runStreaming('curl', ['-fsSL', '--retry', '3', '-o', tmp, url], { timeoutMs: 900000 });
      if (r.code !== 0) throw new Error(`download Firefox ESR gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
      fs.renameSync(tmp, FIREFOX_TAR);
    }
    setPhase('installing', 'ekstrak Firefox ESR ke /data/desktop/apps');
    fs.mkdirSync(FIREFOX_DIR, { recursive: true });
    const r = await runStreaming('tar', ['-xJf', FIREFOX_TAR, '-C', FIREFOX_DIR, '--strip-components=1'], { timeoutMs: 600000 });
    if (r.code !== 0) throw new Error(`ekstrak Firefox ESR gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
    try { fs.chmodSync(FIREFOX_BIN, 0o755); } catch {}
  }
  // Symlink nama perintah (dipakai juga Exec launcher XFCE lewat PATH).
  for (const name of ['firefox-esr', 'firefox']) {
    const link = path.join('/usr/local/bin', name);
    let cur = '';
    try { cur = fs.readlinkSync(link); } catch {}
    if (cur !== FIREFOX_BIN) runQuiet('ln', ['-sf', FIREFOX_BIN, link]);
  }
  const missingDeps = FIREFOX_DEPS.filter((p) => !packageInstalled(p));
  if (missingDeps.length > 0) {
    setPhase('installing', `apt-get install dependensi Firefox ESR: ${missingDeps.join(' ')}`);
    appendInstallLog(`\n--- [${nowIso()}] install dependensi Firefox ESR: ${missingDeps.join(' ')} ---\n`);
    let r = await runStreaming('apt-get', ['update'], { env: { DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 600000 });
    if (r.code !== 0) throw new Error(`apt-get update (deps Firefox) gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
    r = await runStreaming('apt-get', ['install', '-y', '--no-install-recommends', ...missingDeps],
      { env: { DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 900000 });
    if (r.code !== 0) throw new Error(`install dependensi Firefox ESR gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
  }
  if (!firefoxInstalled()) {
    throw new Error(`Firefox ESR tetap tidak ada di ${FIREFOX_BIN} setelah install`);
  }
  applyLightweightFirefox();
}

// --- Profil ringan Firefox ESR (hemat RAM/CPU di Cloud Run) -----------------

const FF_LIGHT_PREFS = {
  'dom.ipc.processCount': 2,
  'dom.ipc.processCount.webIsolated': 1,
  'fission.autostart': false,
  'browser.cache.disk.enable': false,
  'browser.cache.memory.enable': true,
  'browser.cache.memory.capacity': 32768,
  'browser.sessionhistory.max_total_viewers': 0,
  'browser.sessionstore.max_tabs_undo': 3,
  'browser.sessionstore.interval': 60000,
  'browser.tabs.unloadOnLowMemory': true,
  'layers.acceleration.disabled': true,
  'toolkit.cosmeticAnimations.enabled': false,
  'general.smoothScroll': false,
  'network.prefetch-next': false,
  'network.dns.disablePrefetch': true,
  'network.http.speculative-parallel-limit': 0,
  'media.autoplay.default': 5,
  'browser.newtabpage.activity-stream.feeds.section.topstories': false,
  'browser.newtabpage.activity-stream.feeds.system.topsites': false,
  'browser.newtabpage.activity-stream.showSponsored': false,
  'browser.newtabpage.activity-stream.showSponsoredTopSites': false,
  'extensions.pocket.enabled': false,
  'toolkit.telemetry.enabled': false,
  'datareporting.healthreport.uploadEnabled': false,
  'app.shield.optoutstudies.enabled': false,
  'browser.ping-centre.telemetry': false,
  'app.update.auto': false,
  'extensions.update.enabled': false,
};

function applyLightweightFirefox() {
  // 1) Enterprise policy di $FIREFOX_DIR/distribution/policies.json (tanpa menimpa custom user).
  try {
    const distDir = path.join(FIREFOX_DIR, 'distribution');
    const policyPath = path.join(distDir, 'policies.json');
    let canWrite = true;
    if (fs.existsSync(policyPath)) {
      const existing = fs.readFileSync(policyPath, 'utf8');
      if (!existing.includes('desktop-project:managed-lightweight-firefox')) canWrite = false;
    }
    if (canWrite && fs.existsSync(FIREFOX_DIR)) {
      fs.mkdirSync(distDir, { recursive: true });
      const lockedPrefs = {};
      for (const [k, v] of Object.entries(FF_LIGHT_PREFS)) {
        lockedPrefs[k] = { Value: v, Status: 'default' };
      }
      const policy = {
        __comment: 'desktop-project:managed-lightweight-firefox',
        policies: {
          DisableAppUpdate: true,
          DisableFirefoxAccounts: true,
          DisableFirefoxStudies: true,
          DisablePocket: true,
          DisableTelemetry: true,
          DisableFormHistory: true,
          HardwareAcceleration: false,
          DontCheckDefaultBrowser: true,
          FirefoxHome: {
            Search: true,
            TopSites: false,
            SponsoredTopSites: false,
            Highlights: false,
            Pocket: false,
            SponsoredPocket: false,
            Snippets: false,
            Locked: false,
          },
          UserMessaging: {
            WhatsNew: false,
            ExtensionRecommendations: false,
            FeatureRecommendations: false,
            UrlbarInterventions: false,
            SkipOnboarding: true,
            MoreFromMozilla: false,
          },
          Preferences: lockedPrefs,
        },
      };
      writeAtomic(policyPath, JSON.stringify(policy, null, 2) + '\n', 0o644);
    }
  } catch (err) {
    log(`gagal menulis policies.json ringan Firefox: ${err.message}`);
  }

  // 2) user.js di profil Firefox yang sudah ada (menghormati edit manual tanpa marker).
  try {
    const lines = [
      '// desktop-project:managed-lightweight-firefox',
      '// Optimasi hemat RAM/CPU untuk container Cloud Run. Hapus baris marker di atas untuk mengelola manual.',
      ...Object.entries(FF_LIGHT_PREFS).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`),
      '',
    ].join('\n');
    for (const root of [path.join(HOME_DIR, '.config', 'mozilla', 'firefox'), path.join(HOME_DIR, '.mozilla', 'firefox')]) {
      if (!fs.existsSync(root)) continue;
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const profDir = path.join(root, ent.name);
        if (!/default/i.test(ent.name) && !fs.existsSync(path.join(profDir, 'prefs.js'))) continue;
        const userJs = path.join(profDir, 'user.js');
        if (fs.existsSync(userJs)) {
          const old = fs.readFileSync(userJs, 'utf8');
          if (!old.includes('desktop-project:managed-lightweight-firefox')) continue;
        }
        writeUserFile(userJs, lines, 0o644, true);
      }
    }
  } catch (err) {
    log(`gagal menulis user.js ringan Firefox: ${err.message}`);
  }
}

// --- Backup profil Firefox ke GitHub (meniru opencode-backup) ----------------
// Snapshot berkala .config/mozilla/firefox (+ .mozilla bila ada) sebagai
// firefox-profile.tar.gz di repo privat yang sama dengan DB OpenCode.
// Commit-nya rolling bermarker sama ('opencode-backup:') sehingga kedua
// project me-amend SATU commit berisi kedua snapshot — file masing-masing
// (opencode.db.gz/manifest.json vs firefox-profile.tar.gz/
// firefox-manifest.json) tidak saling terhapus karena prepareClone selalu
// reset ke HEAD remote terbaru sebelum menulis file sendiri.

const backupState = {
  inProgress: false,
  lastAt: null,
  lastSha256: null,
  lastSize: null,
  lastError: null,
  consecutiveFailures: 0,
  nextAt: 0,
};

function tailText(text, n = 2) {
  return String(text || '').trim().split(/\r?\n/).filter(Boolean).slice(-n).join(' ');
}

function runCapture(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; let err = '';
    let done = false;
    let timer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(res);
    };
    child.stdout.on('data', (d) => { out = (out + d).slice(-1024 * 1024); });
    child.stderr.on('data', (d) => { err = (err + d).slice(-1024 * 1024); });
    child.on('error', (e) => finish({ code: -1, stdout: out, stderr: `${err} ${e.message}` }));
    child.on('close', (code) => finish({ code, stdout: out, stderr: err }));
    if (opts.timeoutMs) {
      timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, opts.timeoutMs);
      timer.unref?.();
    }
  });
}

function loadFFBackupState() {
  try {
    const s = JSON.parse(fs.readFileSync(FF_BACKUP_STATE, 'utf8'));
    for (const k of ['lastAt', 'lastSha256', 'lastSize', 'lastError', 'consecutiveFailures']) {
      if (s[k] !== undefined) backupState[k] = s[k];
    }
  } catch {}
}

function saveFFBackupState() {
  try {
    writeAtomic(FF_BACKUP_STATE, JSON.stringify({
      lastAt: backupState.lastAt,
      lastSha256: backupState.lastSha256,
      lastSize: backupState.lastSize,
      lastError: backupState.lastError,
      consecutiveFailures: backupState.consecutiveFailures,
      updatedAt: nowIso(),
    }, null, 2) + '\n', 0o600);
  } catch (err) {
    log(`gagal menyimpan state backup Firefox: ${err.message}`);
  }
}

function firefoxProfileSources() {
  // Firefox 153 (ESR terbaru) menyimpan profil di XDG_CONFIG_HOME;
  // Firefox lama di ~/.mozilla. Keduanya disnapshot bila ada.
  return ['.config/mozilla/firefox', '.mozilla'].filter((rel) => {
    try { return fs.statSync(path.join(HOME_DIR, rel)).isDirectory(); } catch { return false; }
  });
}

function firefoxVersion() {
  try {
    const ini = fs.readFileSync(path.join(FIREFOX_DIR, 'application.ini'), 'utf8');
    const m = ini.match(/^Version=(.+)$/m);
    return m ? m[1].trim() : null;
  } catch { return null; }
}

function hfToken() {
  if (process.env.HF_TOKEN) return process.env.HF_TOKEN.trim();
  try { return fs.readFileSync(FF_BACKUP_TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

function ffIsHF() {
  return !settings || settings.firefoxBackupProvider !== 'github';
}

function backupApiToken() {
  return ffIsHF() ? hfToken() : (process.env.GH_TOKEN || '');
}

function ffApiRequest(method, apiPath, body, hostname = 'api.github.com') {
  const token = backupApiToken();
  return new Promise((resolve, reject) => {
    if (!token) { reject(new Error(ffIsHF() ? 'token Hugging Face kosong (env HF_TOKEN atau file hf-token)' : 'GH_TOKEN kosong')); return; }
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname, path: apiPath, method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': PROJECT,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 30000,
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout API GitHub')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Username Hugging Face dari token. Token fine-grained scoped repo bisa
// ditolak whoami-v1 (401) padahal sah untuk repo-nya — maka fallback ke
// env HF_USERNAME / isi repo di settings (mis. "telokuh/backup").
let _ffHfUser;
async function ffHfUser() {
  if (_ffHfUser !== undefined) return _ffHfUser;
  _ffHfUser = null;
  if (process.env.HF_USERNAME) _ffHfUser = process.env.HF_USERNAME.trim() || null;
  if (!_ffHfUser && hfToken()) {
    try {
      const r = await ffApiRequest('GET', '/api/whoami-v1', null, 'huggingface.co');
      if (r.status === 200 && r.json && r.json.name) _ffHfUser = r.json.name;
    } catch {}
  }
  return _ffHfUser;
}

let _ffApiLogin;
async function ffApiUserLogin() {
  if (_ffApiLogin !== undefined) return _ffApiLogin;
  _ffApiLogin = null;
  try {
    const r = await ffApiRequest('GET', '/user');
    if (r.status === 200 && r.json && r.json.login) _ffApiLogin = r.json.login;
  } catch {}
  return _ffApiLogin;
}

let _ffDerivedOwner;
function ffDerivedOwner() {
  if (_ffDerivedOwner !== undefined) return _ffDerivedOwner;
  _ffDerivedOwner = null;
  const fromUrl = (u) => {
    const m = String(u || '').match(/github\.com[:/]([^/]+)\//);
    return m ? m[1] : null;
  };
  _ffDerivedOwner = fromUrl(process.env.SYSTEM_REPO_URL);
  if (!_ffDerivedOwner) {
    const dir = process.env.SYSTEM_REPO_DIR || '/workspace/system-server-repo';
    try {
      const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 5000 });
      _ffDerivedOwner = fromUrl(r.stdout);
    } catch {}
  }
  return _ffDerivedOwner;
}

// Default (repo kosong di settings): repo yang sama dengan backup DB
// OpenCode, yaitu <owner>/opencode-backup.
async function resolveFFBackupTarget() {
  const raw = String(settings.firefoxBackupRepo || '').trim().replace(/\.git$/, '');

  if (ffIsHF()) {
    // Default: dataset repo privat "backup" milik user token HF
    // (<userHF>/backup); isi repo eksplisit selalu didahulukan.
    if (/^file:\/\//.test(raw)) {
      return { cloneUrl: raw, slug: null, display: raw };
    }
    let slug = null;
    const urlMatch = raw.match(/huggingface\.co\/(?:datasets\/)?([^/]+\/[^/]+?)(?:\.git)?$/);
    if (urlMatch) slug = urlMatch[1];
    else if (raw.includes('/')) slug = raw.replace(/^hf:/, '');
    else {
      const owner = await ffHfUser();
      const name = raw || 'backup';
      if (!owner) {
        throw new Error('username Hugging Face tidak diketahui (whoami ditolak token scoped) — isi firefoxBackupRepo dengan "<user>/backup" atau env HF_USERNAME');
      }
      slug = `${owner}/${name}`;
    }
    return { cloneUrl: `https://huggingface.co/datasets/${slug}.git`, slug, display: slug };
  }

  // Provider GitHub: sama seperti semula (repo opencode-backup).
  const fallbackSlug = async () => {
    const owner = ffDerivedOwner() || await ffApiUserLogin();
    return owner ? `${owner}/opencode-backup` : 'opencode-backup';
  };
  if (!raw) {
    const slug = await fallbackSlug();
    return { cloneUrl: `https://github.com/${slug}.git`, slug: slug.includes('/') ? slug : null, display: slug };
  }
  if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/.test(raw)) {
    const m = raw.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
    const slug = m ? m[1] : null;
    return { cloneUrl: raw, slug, display: slug || raw.replace(/\/\/[^@/]+@/, '//***@') };
  }
  if (raw.includes('/')) {
    return { cloneUrl: `https://github.com/${raw}.git`, slug: raw, display: raw };
  }
  const owner = ffDerivedOwner() || await ffApiUserLogin();
  if (owner) {
    const slug = `${owner}/${raw}`;
    return { cloneUrl: `https://github.com/${slug}.git`, slug, display: slug };
  }
  return { cloneUrl: `https://github.com/${raw}.git`, slug: null, display: raw };
}

async function ffCreateRepo(slug) {
  const [owner, name] = String(slug).split('/');
  if (!name) throw new Error(`slug repo tidak valid: ${slug}`);
  if (ffIsHF()) {
    const r = await ffApiRequest('POST', '/api/repos/create', {
      name: slug, type: 'dataset', private: true,
    }, 'huggingface.co');
    if (r.status === 200 || r.status === 201) { log(`repo dataset privat HF dibuat: ${slug}`); return true; }
    if (r.status === 409 || /already exists/i.test(r.text || '')) { log(`repo HF ${slug} sudah ada — lanjut`); return true; }
    throw new Error(`gagal membuat repo HF ${slug} (HTTP ${r.status}): ${tailText(r.text, 2)}`);
  }
  const body = {
    name,
    private: true,
    description: 'Snapshot DB OpenCode + profil Firefox ESR (otomatis oleh system-server). PRIVAT — berisi data sesi & browser.',
    auto_init: false,
  };
  let r;
  const myLogin = await ffApiUserLogin();
  if (!owner || (myLogin && owner === myLogin)) {
    r = await ffApiRequest('POST', '/user/repos', body);
  } else {
    r = await ffApiRequest('POST', `/orgs/${owner}/repos`, body);
    if (r.status === 404) r = await ffApiRequest('POST', '/user/repos', body);
  }
  if (r.status === 201) { log(`repo privat dibuat otomatis: ${slug}`); return true; }
  if (r.status === 422) { log(`repo ${slug} sudah ada (422) — lanjut memakai yang ada`); return true; }
  throw new Error(`gagal membuat repo ${slug} via API (HTTP ${r.status}): ${tailText(r.text, 2)}`);
}

let _ffAskpassFile = null;
function ffGitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const token = backupApiToken();
  if (!token || process.env.GIT_ASKPASS) return env;
  if (!_ffAskpassFile) {
    try {
      _ffAskpassFile = path.join(os.tmpdir(), `desktop-firefox-askpass-${process.pid}`);
      fs.writeFileSync(_ffAskpassFile, [
        '#!/bin/sh',
        'case "$1" in',
        "    *Username*) printf '%s\\n' \"$BACKUP_GIT_USER\" ;;",
        '    *Password*) printf \'%s\\n\' "$BACKUP_GIT_PASS" ;;',
        '    *) exit 1 ;;',
        'esac',
        '',
      ].join('\n'), { mode: 0o700 });
    } catch { _ffAskpassFile = null; }
  }
  if (_ffAskpassFile) {
    env.GIT_ASKPASS = _ffAskpassFile;
    // GitHub: user x-access-token (persis pola opencode-backup);
    // Hugging Face: user "oauth2" dengan token HF sebagai password.
    env.BACKUP_GIT_USER = ffIsHF() ? 'oauth2' : 'x-access-token';
    env.BACKUP_GIT_PASS = token;
  }
  return env;
}
function cleanupFFAskpass() {
  if (_ffAskpassFile) {
    try { fs.unlinkSync(_ffAskpassFile); } catch {}
    _ffAskpassFile = null;
  }
}
function gitFF(args, opts = {}) {
  return runCapture('git', args, { cwd: opts.cwd, env: ffGitEnv(), timeoutMs: opts.timeoutMs || 60000 });
}
function normalizeFFRepoUrl(u) {
  return String(u || '').trim()
    .replace(/\.git$/, '')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/^https?:\/\/[^@/]+@/, 'https://')
    .toLowerCase();
}

// HF menolak file >10MiB di git biasa — snapshot wajib lewat Git LFS.
// git-lfs dipasang on-demand (sekali per container) khusus provider HF.
async function ensureGitLfs() {
  if (!ffIsHF()) return;
  const v = await runCapture('git', ['lfs', 'version'], { timeoutMs: 30000 });
  if (v.code === 0) return;
  if (!settings.autoInstall) {
    throw new Error('git-lfs belum terpasang dan autoInstall=false — snapshot Hugging Face butuh git-lfs untuk file >10MiB');
  }
  assertMemoryFor('install git-lfs', Math.min(minMemMB(), 256));
  setPhase('installing', 'apt-get install git-lfs (dependensi backup Hugging Face)');
  appendInstallLog(`\n--- [${nowIso()}] install git-lfs untuk backup Hugging Face ---\n`);
  let r = await runStreaming('apt-get', ['update'], { env: { DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 600000 });
  if (r.code !== 0) throw new Error(`apt-get update (git-lfs) gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
  r = await runStreaming('apt-get', ['install', '-y', '--no-install-recommends', 'git-lfs'],
    { env: { DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 600000 });
  if (r.code !== 0) throw new Error(`apt-get install git-lfs gagal (exit ${r.code}), lihat ${INSTALL_LOG}`);
  const v2 = await runCapture('git', ['lfs', 'version'], { timeoutMs: 30000 });
  if (v2.code !== 0) throw new Error('git-lfs tetap tidak tersedia setelah install');
}

function ensureGitAttributes(dir) {
  // Tambahkan pola LFS untuk kedua file snapshot TANPA menimpa
  // .gitattributes bawaan repo HF (60 baris pola ekstensi umum).
  // opencode.db.gz ikut di-track agar tidak mentok batas 10MiB HF
  // saat DB tumbuh (repo ini dibagi dengan project opencode-backup).
  const lines = [
    'firefox-profile.tar.gz filter=lfs diff=lfs merge=lfs -text',
    'opencode.db.gz filter=lfs diff=lfs merge=lfs -text',
  ];
  const p = path.join(dir, '.gitattributes');
  let content = '';
  try { content = fs.readFileSync(p, 'utf8'); } catch {}
  const have = new Set(content.split(/\r?\n/));
  const missing = lines.filter((l) => !have.has(l));
  if (!missing.length) return;
  const sep = content && !content.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(p, `${content}${sep}${missing.join('\n')}\n`);
}

async function prepareFFClone(target) {
  const branch = settings.firefoxBackupBranch;
  fs.mkdirSync(FF_BACKUP_DIR, { recursive: true });
  const dir = FF_BACKUP_REPO_DIR;

  if (fs.existsSync(path.join(dir, '.git'))) {
    const cur = await gitFF(['remote', 'get-url', 'origin'], { cwd: dir });
    if (normalizeFFRepoUrl(cur.stdout) !== normalizeFFRepoUrl(target.cloneUrl)) {
      const aside = `${dir}.old-${Date.now()}`;
      log(`remote clone Firefox lama (${cur.stdout.trim()}) != tujuan (${target.display}); dipindah ke ${aside}`);
      fs.renameSync(dir, aside);
    }
  }

  if (!fs.existsSync(path.join(dir, '.git'))) {
    let r = await gitFF(['clone', '--quiet', target.cloneUrl, dir], { timeoutMs: 180000 });
    if (r.code !== 0 && settings.firefoxBackupAutoCreate && target.slug && backupApiToken()) {
      log(`clone gagal (${tailText(r.stderr)}); mencoba membuat repo ${target.slug} via API...`);
      await ffCreateRepo(target.slug);
      r = await gitFF(['clone', '--quiet', target.cloneUrl, dir], { timeoutMs: 180000 });
    }
    if (r.code !== 0) {
      throw new Error(`gagal clone ${target.display}: ${tailText(r.stderr)} (pastikan repo ada & GH_TOKEN punya akses, atau set firefoxBackupRepo)`);
    }
  }

  for (const [k, v] of [['user.name', PROJECT], ['user.email', `${PROJECT}@localhost`]]) {
    const cur = await gitFF(['config', '--local', k], { cwd: dir });
    if (cur.code !== 0 || !cur.stdout.trim()) await gitFF(['config', '--local', k, v], { cwd: dir });
  }

  const ls = await gitFF(['ls-remote', '--heads', 'origin', branch], { cwd: dir, timeoutMs: 60000 });
  const hasRemote = ls.code === 0 && ls.stdout.trim().length > 0;
  if (hasRemote) {
    const f = await gitFF(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd: dir, timeoutMs: 120000 });
    if (f.code !== 0) throw new Error(`gagal fetch ${target.display}: ${tailText(f.stderr)}`);
    await gitFF(['checkout', '--quiet', '-B', branch, `origin/${branch}`], { cwd: dir });
    const reset = await gitFF(['reset', '--hard', '--quiet', `origin/${branch}`], { cwd: dir });
    if (reset.code !== 0) throw new Error(`gagal reset ke origin/${branch}: ${tailText(reset.stderr)}`);
  } else {
    await gitFF(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: dir });
  }
  if (ffIsHF()) {
    const lfs = await gitFF(['lfs', 'install', '--local'], { cwd: dir, timeoutMs: 60000 });
    if (lfs.code !== 0) throw new Error(`git lfs install --local gagal: ${tailText(lfs.stderr)}`);
  }
  const head = await gitFF(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir });
  return { dir, hasRemoteBranch: hasRemote, hasHead: head.code === 0 };
}

async function commitFFPush(dir, sha) {
  const branch = settings.firefoxBackupBranch;
  const msg = `${FF_SNAPSHOT_MARKER} ${nowIso()} firefox-sha256:${sha.slice(0, 12)}`;
  const addFiles = ['firefox-profile.tar.gz', 'firefox-manifest.json', 'FIREFOX-BACKUP-README.md'];
  if (ffIsHF()) addFiles.push('.gitattributes');
  await gitFF(['add', '--', ...addFiles], { cwd: dir });
  const st = await gitFF(['status', '--porcelain'], { cwd: dir });
  if (!st.stdout.trim()) return { pushed: false, unchanged: true, amended: false };

  const headRes = await gitFF(['log', '-1', '--format=%s'], { cwd: dir });
  const headSubject = headRes.code === 0 ? headRes.stdout.trim() : '';
  const forceAmend = settings.firefoxBackupRolling && headSubject.startsWith(FF_SNAPSHOT_MARKER);

  const c = forceAmend
    ? await gitFF(['commit', '--amend', '--quiet', '-m', msg], { cwd: dir })
    : await gitFF(['commit', '--quiet', '-m', msg], { cwd: dir });
  if (c.code !== 0) throw new Error(`git commit Firefox gagal: ${tailText(c.stderr)}`);
  const p = forceAmend
    ? await gitFF(['push', '--force-with-lease', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir, timeoutMs: 180000 })
    : await gitFF(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir, timeoutMs: 180000 });
  if (p.code !== 0) {
    throw new Error(`git push Firefox gagal: ${tailText(p.stderr)} (snapshot berikutnya akan dicoba ulang dari HEAD remote terbaru)`);
  }
  return { pushed: true, unchanged: false, amended: forceAmend };
}

async function snapshotFirefox(reason = 'manual') {
  if (backupState.inProgress) throw new Error('snapshot Firefox sedang berjalan');
  backupState.inProgress = true;
  let tmpTar = null;
  try {
    const sources = firefoxProfileSources();
    if (sources.length === 0) {
      const err = new Error(`profil Firefox belum ada (dicari di ${HOME_DIR}/.config/mozilla/firefox dan ${HOME_DIR}/.mozilla) — jalankan Firefox sekali dulu`);
      err.code = 'NO_PROFILE';
      throw err;
    }
    fs.mkdirSync(FF_BACKUP_TMP, { recursive: true });
    tmpTar = path.join(FF_BACKUP_TMP, `firefox-profile-${Date.now()}.tar.gz`);
    const tarArgs = ['-czf', tmpTar,
      ...FF_TAR_EXCLUDES.flatMap((p) => [`--exclude=${p}`]),
      '-C', HOME_DIR, ...sources];
    const tr = await runCapture('tar', tarArgs, { timeoutMs: 300000 });
    if (tr.code !== 0) throw new Error(`tar profil Firefox gagal (exit ${tr.code}): ${tailText(tr.stderr)}`);
    const size = fs.statSync(tmpTar).size;
    if (size < 1024) throw new Error(`snapshot terlalu kecil (${size} byte) — push dibatalkan`);
    const sha = await sha256FileStream(tmpTar);

    await ensureGitLfs();
    const target = await resolveFFBackupTarget();
    let manifest = null;
    let result = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const prep = await prepareFFClone(target);
      fs.copyFileSync(tmpTar, path.join(prep.dir, 'firefox-profile.tar.gz'));
      manifest = {
        createdAt: nowIso(),
        reason,
        firefoxEsrVersion: firefoxVersion(),
        sources,
        excludes: FF_TAR_EXCLUDES,
        tarFile: 'firefox-profile.tar.gz',
        tarSha256: sha,
        tarSize: size,
        repo: target.display,
        provider: settings.firefoxBackupProvider,
        branch: settings.firefoxBackupBranch,
        note: 'Restore: berhenti dulu sesi desktop/Firefox, lalu tar -xzf firefox-profile.tar.gz -C /data/desktop/home',
      };
      fs.writeFileSync(path.join(prep.dir, 'firefox-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
      fs.writeFileSync(path.join(prep.dir, 'FIREFOX-BACKUP-README.md'), FF_BACKUP_README);
      if (ffIsHF()) ensureGitAttributes(prep.dir);
      try {
        result = await commitFFPush(prep.dir, sha);
        break;
      } catch (err) {
        const isConflict = /non-fast-forward|stale info|rejected|failed to push/i.test(err.message || '');
        if (attempt === 1 && isConflict) {
          log(`push Firefox bentrok dengan commit remote — mencoba ulang sekali dari HEAD terbaru...`);
          await sleep(1500);
          continue;
        }
        throw err;
      }
    }
    backupState.lastAt = manifest.createdAt;
    backupState.lastSha256 = sha;
    backupState.lastSize = size;
    backupState.lastError = null;
    backupState.consecutiveFailures = 0;
    saveFFBackupState();
    log(`snapshot Firefox selesai (${reason}): ${target.display} ${size} byte sha256:${sha.slice(0, 12)} ${result.pushed ? (result.amended ? 'commit rolling' : 'commit baru') : 'tanpa perubahan di git'}`);
    return {
      ok: true, reason, repo: target.display, branch: settings.firefoxBackupBranch,
      size, sha256: sha, pushed: result.pushed, amended: result.amended, unchanged: result.unchanged,
    };
  } catch (err) {
    backupState.lastError = err.message;
    backupState.consecutiveFailures = (backupState.consecutiveFailures || 0) + 1;
    saveFFBackupState();
    throw err;
  } finally {
    backupState.inProgress = false;
    if (tmpTar) { try { fs.unlinkSync(tmpTar); } catch {} }
  }
}

async function backupLoop() {
  while (!state.shuttingDown) {
    try {
      if (settings.firefoxBackupEnabled && !backupState.inProgress && backupState.nextAt && Date.now() >= backupState.nextAt) {
        if (firefoxProfileSources().length === 0) {
          backupState.lastError = 'profil Firefox belum ditemukan — snapshot berkala menunggu Firefox dijalankan sekali';
          saveFFBackupState();
          log(backupState.lastError);
        } else {
          try {
            await snapshotFirefox('periodic');
          } catch (err) {
            log(`snapshot Firefox berkala gagal: ${err.message}`);
          }
        }
        backupState.nextAt = Date.now() + settings.firefoxBackupIntervalSec * 1000;
      }
    } catch (err) {
      log(`loop backup Firefox error: ${err.message}`);
    }
    await sleepInterruptible(2000);
  }
}

function ffBackupStatus() {
  return {
    enabled: settings ? settings.firefoxBackupEnabled : true,
    provider: settings ? settings.firefoxBackupProvider : 'huggingface',
    intervalSec: settings ? settings.firefoxBackupIntervalSec : 600,
    repo: settings && settings.firefoxBackupRepo
      ? settings.firefoxBackupRepo
      : (ffIsHF() ? '(<userHF>/backup di Hugging Face)' : '(repo opencode-backup yang sama)'),
    branch: settings ? settings.firefoxBackupBranch : 'main',
    rolling: settings ? settings.firefoxBackupRolling : true,
    dir: FF_BACKUP_DIR,
    inProgress: backupState.inProgress,
    lastAt: backupState.lastAt,
    lastSize: backupState.lastSize,
    lastSha256: backupState.lastSha256 ? backupState.lastSha256.slice(0, 12) : null,
    lastError: backupState.lastError,
    consecutiveFailures: backupState.consecutiveFailures || 0,
    nextInSec: backupState.nextAt ? Math.max(0, Math.round((backupState.nextAt - Date.now()) / 1000)) : null,
  };
}

// --- User unix + home XFCE ---------------------------------------------------

function ensureOsUser() {
  const chk = runQuiet('id', ['-u', OS_USER]);
  if (chk.code !== 0) {
    log(`membuat user unix ${OS_USER} (home ${HOME_DIR})`);
    const r = runQuiet('useradd', ['--home-dir', HOME_DIR, '--shell', '/bin/bash', OS_USER]);
    if (r.code !== 0 && runQuiet('id', ['-u', OS_USER]).code !== 0) {
      throw new Error(`useradd ${OS_USER} gagal: ${(r.stderr || r.error || '').trim()}`);
    }
  }
  runQuiet('chown', ['-R', `${OS_USER}:${OS_USER}`, HOME_DIR]);
}

function writeUserFile(filePath, content, mode, preserveCustom) {
  if (preserveCustom && fs.existsSync(filePath)) {
    const old = fs.readFileSync(filePath, 'utf8');
    if (!old.includes('desktop-project:')) return false; // file hasil edit manual: hormati
  }
  writeAtomic(filePath, content, mode);
  runQuiet('chown', [`${OS_USER}:${OS_USER}`, filePath]);
  return true;
}

function ensureKasmpasswd() {
  const fp = sha256String(`${settings.username}\n${settings.password}`);
  const okFile = fs.existsSync(KASMPASSWD_FILE) && fs.readFileSync(KASMPASSWD_FILE, 'utf8').includes(settings.username + ':');
  const okFp = (() => { try { return fs.readFileSync(KASMPASSWD_FP_FILE, 'utf8').trim() === fp; } catch { return false; } })();
  if (okFile && okFp) return;
  log(`(memperbarui) user KasmVNC '${settings.username}' di ${KASMPASSWD_FILE}`);
  const args = ['-u', OS_USER, '--', 'env', `HOME=${HOME_DIR}`, '/usr/bin/kasmvncpasswd',
    '-u', settings.username, '-w', KASMPASSWD_FILE];
  const input = `${settings.password}\n${settings.password}\n`;
  let r = runQuiet('runuser', args, { input });
  if (r.code !== 0) {
    // User lama dengan nama lain/file korup: mulai dari file baru berisi user ini saja.
    try { fs.unlinkSync(KASMPASSWD_FILE); } catch {}
    r = runQuiet('runuser', args, { input });
  }
  if (r.code !== 0) {
    throw new Error(`kasmvncpasswd gagal (exit ${r.code}): ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`);
  }
  runQuiet('chown', [`${OS_USER}:${OS_USER}`, KASMPASSWD_FILE]);
  writeAtomic(KASMPASSWD_FP_FILE, fp + '\n', 0o600);
}

function generatedYaml() {
  return [
    '# desktop-project:generated — dihasilkan dari settings.json (/data/desktop) setiap start.',
    '# Edit lewat halaman /desktop/__settings atau file settings.json, BUKAN file ini.',
    'desktop:',
    '  resolution:',
    `    width: ${settings.width}`,
    `    height: ${settings.height}`,
    '  allow_resize: true',
    `  pixel_depth: ${settings.depth}`,
    '  gpu:',
    '    hw3d: false',
    'network:',
    '  protocol: http',
    '  interface: 127.0.0.1',
    `  websocket_port: ${settings.internalPort}`,
    '  use_ipv4: true',
    '  use_ipv6: false',
    '  ssl:',
    `    pem_certificate: ${TLS_CERT}`,
    `    pem_key: ${TLS_KEY}`,
    '    require_ssl: false',
    'user_session:',
    '  idle_timeout: never',
    'security:',
    '  brute_force_protection:',
    '    # Semua pengunjung tampak dari 127.0.0.1 (front-proxy + wrapper), jadi',
    '    # blacklist berbasis IP hanya akan mengunci pengguna sah itu sendiri',
    '    # setelah salah password beberapa kali. Perlindungan cukup BasicAuth',
    '    # KasmVNC (password kuat di settings) + bind loopback internal.',
    '    blacklist_threshold: 1000000',
    '    blacklist_timeout: 10',
    'command_line:',
    '  prompt: false',
    'server:',
    '  advanced:',
    `    kasm_password_file: ${KASMPASSWD_FILE}`,
    '',
  ].join('\n');
}

function ensureTlsCert() {
  // kasmvncserver (CheckSslCertReadable) selalu menuntut file cert+key
  // dari network.ssl.* terbaca user sesi, walau protocol=http dan
  // require_ssl=false. Default snakeoil (/etc/ssl/private, 640
  // root:ssl-cert) biasanya tidak terbaca user `desktop`, jadi dibuat
  // pasangan cert/key sendiri di DESKTOP_DIR (persisten, milik user sesi).
  if (fs.existsSync(TLS_CERT) && fs.existsSync(TLS_KEY)) return;
  log(`membuat cert/key TLS lokal di ${TLS_DIR}`);
  const r = runQuiet('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-days', '3650', '-subj', '/CN=localhost', '-keyout', TLS_KEY, '-out', TLS_CERT]);
  if (r.code !== 0) {
    throw new Error(`openssl generate cert gagal (exit ${r.code}): ${(r.stderr || '').trim().slice(0, 300)}`);
  }
  try { fs.chmodSync(TLS_KEY, 0o600); } catch {}
  try { fs.chmodSync(TLS_CERT, 0o644); } catch {}
  runQuiet('chown', [`${OS_USER}:${OS_USER}`, TLS_CERT, TLS_KEY]);
}

function prepareHome() {
  ensureDirs();
  ensureOsUser();
  ensureTlsCert();
  // Jaring pengaman: cert snakeoil sistem tetap bisa dibaca bila yaml
  // default dipakai lagi (mis. user mengedit kasmvnc.yaml manual).
  if (runQuiet('getent', ['group', 'ssl-cert']).code === 0) {
    runQuiet('usermod', ['-a', '-G', 'ssl-cert', OS_USER]);
  }
  const xstartup = [
    '#!/bin/sh',
    '# desktop-project:managed-xstartup',
    'export XDG_SESSION_DESKTOP=xfce',
    'export XDG_CURRENT_DESKTOP=XFCE',
    'exec startxfce4',
    '',
  ].join('\n');
  writeUserFile(path.join(VNC_DIR, 'xstartup'), xstartup, 0o755, true);
  // Tandai DE sudah dipilih agar kasmvncserver tidak pernah prompt interaktif.
  const marker = path.join(VNC_DIR, '.de-was-selected');
  if (!fs.existsSync(marker)) { writeAtomic(marker, '', 0o644); runQuiet('chown', [`${OS_USER}:${OS_USER}`, marker]); }
  writeUserFile(path.join(VNC_DIR, 'kasmvnc.yaml'), generatedYaml(), 0o644, false);
  ensureKasmpasswd();
  // Launcher menu XFCE untuk Firefox ESR (profil/profil data tetap di
  // ~/.mozilla milik user sesi). Marker sama seperti xstartup: edit
  // manual tanpa marker dihormati, file hasil generate diperbarui.
  const appDir = path.join(HOME_DIR, '.local', 'share', 'applications');
  fs.mkdirSync(appDir, { recursive: true });
  runQuiet('chown', ['-R', `${OS_USER}:${OS_USER}`, path.join(HOME_DIR, '.local')]);
  const ffEntry = [
    '# desktop-project:managed-firefox-entry',
    '[Desktop Entry]',
    'Name=Firefox ESR',
    'GenericName=Web Browser',
    `Exec=${FIREFOX_BIN} %u`,
    `Icon=${path.join(FIREFOX_DIR, 'browser', 'chrome', 'icons', 'default', 'default128.png')}`,
    'Type=Application',
    'Terminal=false',
    'Categories=Network;WebBrowser;',
    'MimeType=text/html;text/xml;application/xhtml+xml;application/vnd.mozilla.xul+xml;text/moz-url;installed-open-wml;text/vnd.rn-realtext;',
    'StartupNotify=true',
    'StartupWMClass=firefox-esr',
    '',
  ].join('\n');
  writeUserFile(path.join(appDir, 'firefox-esr.desktop'), ffEntry, 0o644, true);
  applyLightweightFirefox();
}

function cleanupStaleKasm() {
  const pidFile = path.join(VNC_DIR, `${os.hostname()}:${settings.display}.pid`);
  let pid = 0;
  try { pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10) || 0; } catch {}
  if (pid && (pidCmdlineIncludes(pid, 'Xvnc') || pidCmdlineIncludes(pid, 'Xkasmvnc') || pidCmdlineIncludes(pid, 'kasmvnc'))) {
    log(`membersihkan sisa Xvnc sesi lama (pid ${pid}, display :${settings.display})`);
    runQuiet('runuser', ['-u', OS_USER, '--', 'env', `HOME=${HOME_DIR}`, '/usr/bin/kasmvncserver',
      '-kill', `:${settings.display}`], { timeoutMs: 10000 });
  }
  if (!pid || !isPidAlive(pid)) {
    for (const f of [pidFile, `/tmp/.X${settings.display}-lock`, `/tmp/.X11-unix/X${settings.display}`]) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
}

// --- Siklus hidup KasmVNC ----------------------------------------------------

async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await sleep(150);
  return !isPidAlive(pid);
}

async function stopKasm(reason) {
  const child = state.kasmChild;
  const pid = state.kasmPid;
  state.kasmChild = null;
  state.kasmPid = 0;
  state.ready = false;
  try { fs.unlinkSync(path.join(RUN_DIR, 'kasm.pid')); } catch {}
  if (!child && !pid) return;
  log(`menghentikan KasmVNC/XFCE (${reason || '-'})`);
  runQuiet('runuser', ['-u', OS_USER, '--', 'env', `HOME=${HOME_DIR}`, '/usr/bin/kasmvncserver',
    '-kill', `:${settings.display}`], { timeoutMs: 10000 });
  if (pid && (pidCmdlineIncludes(pid, 'kasmvnc') || pidCmdlineIncludes(pid, 'Xkasmvnc') || pidCmdlineIncludes(pid, 'Xvnc'))) {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
    if (!(await waitPidGone(pid, 5000))) {
      try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
      await waitPidGone(pid, 2000);
    }
  }
  cleanupStaleKasm();
  writeStatusFile();
}

async function startKasm() {
  if (state.starting || state.kasmChild) return;
  state.starting = true;
  try {
    // Install dulu: prepareHome() membutuhkan kasmvncpasswd (binary KasmVNC).
    await ensurePackages();
    await ensureFirefox();
    setPhase('starting', 'menyiapkan user/home XFCE');
    prepareHome();
    cleanupStaleKasm();
    setPhase('starting', `kasmvncserver :${settings.display} ${settings.width}x${settings.height}`);
    let logFd = null;
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      logFd = fs.openSync(KASM_LOG, 'a', 0o640);
      fs.writeSync(logFd, `\n--- [${nowIso()}] start kasmvncserver :${settings.display} ---\n`);
    } catch {}
    const args = ['-u', OS_USER, '--', 'env',
      `HOME=${HOME_DIR}`, `USER=${OS_USER}`, `LOGNAME=${OS_USER}`,
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      '/usr/bin/kasmvncserver', `:${settings.display}`, '-fg',
      '-geometry', `${settings.width}x${settings.height}`,
      '-depth', String(settings.depth),
      '-websocketPort', String(settings.internalPort),
      '-interface', '127.0.0.1', '-AcceptSetDesktopSize'];
    log(`menjalankan: runuser ${args.join(' ')}`);
    const child = spawn('runuser', args, {
      cwd: HOME_DIR,
      env: { ...process.env },
      detached: true, // pgrp sendiri: stopKasm membunuhnya tanpa menyentuh wrapper
      stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
    });
    if (logFd !== null) { try { fs.closeSync(logFd); } catch {} }
    state.kasmChild = child;
    state.kasmPid = child.pid || 0;
    state.kasmStartedAt = Date.now();
    try { writeAtomic(path.join(RUN_DIR, 'kasm.pid'), `${child.pid}\n`); } catch {}
    child.on('exit', (code, signal) => {
      if (state.kasmChild !== child) return;
      state.kasmChild = null;
      state.kasmPid = 0;
      state.ready = false;
      const uptime = Date.now() - state.kasmStartedAt;
      state.failCount = uptime > 60000 ? 1 : (state.failCount || 0) + 1;
      const backoffSec = Math.min(60, state.failCount * 5);
      state.nextRetryAt = Date.now() + backoffSec * 1000;
      state.lastError = `KasmVNC berhenti (code=${code} signal=${signal || '-'})`;
      if (!state.shuttingDown) log(`${state.lastError}, coba lagi dalam ${backoffSec}d (container tidak restart)`);
      writeStatusFile();
    });
    child.on('error', (err) => {
      if (state.kasmChild !== child) return;
      state.kasmChild = null;
      state.kasmPid = 0;
      state.lastError = err.message;
      state.failCount = (state.failCount || 0) + 1;
      state.nextRetryAt = Date.now() + 10000;
      log(`error spawn KasmVNC: ${err.message}`);
      writeStatusFile();
    });
    log(`KasmVNC/XFCE berjalan (runuser pid ${child.pid}, display :${settings.display}, internal 127.0.0.1:${settings.internalPort})`);
    setPhase('starting', `menunggu KasmVNC :${settings.display} siap`);
  } finally {
    state.starting = false;
  }
}

async function restartKasm(reason) {
  await stopKasm(reason);
  state.failCount = 0;
  state.nextRetryAt = 0;
  state.restarts += 1;
  await startKasm();
}

async function manageLoop() {
  while (!state.shuttingDown) {
    try {
      if (!state.kasmChild && !state.starting) {
        if (state.nextRetryAt > Date.now()) {
          await sleepInterruptible(Math.min(5000, state.nextRetryAt - Date.now()));
          continue;
        }
        await startKasm();
      }
    } catch (err) {
      state.lastError = err.message;
      state.failCount = (state.failCount || 0) + 1;
      const backoffSec = Math.min(60, state.failCount * 10);
      state.nextRetryAt = Date.now() + backoffSec * 1000;
      setPhase('failed', err.message.slice(0, 200));
      log(`gagal menjalankan desktop: ${err.message} — retry dalam ${backoffSec}d`);
    }
    await sleepInterruptible(1000);
  }
}

function probeKasm() {
  return new Promise((resolve) => {
    // WAJIB dengan kredensial sendiri: probe tanpa auth dihitung KasmVNC
    // sebagai kegagalan BasicAuth dan setelah beberapa kali IP sumber
    // (selalu 127.0.0.1 lewat front-proxy+wrapper) malah di-blacklist.
    const auth = Buffer.from(`${settings.username}:${settings.password}`).toString('base64');
    const req = http.get({
      host: '127.0.0.1', port: settings.internalPort, path: '/', timeout: 5000,
      headers: { Authorization: `Basic ${auth}` },
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 200); // 200 = KasmVNC naik dan kredensial benar
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function healthLoop() {
  let missCount = 0;
  while (!state.shuttingDown) {
    const up = state.kasmChild ? await probeKasm() : false;
    if (up) {
      missCount = 0;
      if (!state.ready) {
        state.ready = true;
        state.failCount = 0;
        state.lastError = null;
        setPhase('ready', 'KasmVNC + XFCE siap');
        log('KasmVNC siap');
        writeStatusFile();
      }
    } else if (state.ready) {
      missCount += 1;
      if (missCount >= 3 || !state.kasmChild) {
        state.ready = false;
        if (state.kasmChild) setPhase('starting', 'menunggu KasmVNC siap');
        writeStatusFile();
      }
    }
    await sleepInterruptible(3000);
  }
}

// --- HTTP wrapper: landing + proxy ke KasmVNC --------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function statusPayload() {
  return {
    project: PROJECT,
    phase: state.phase,
    step: state.step || '',
    ready: state.ready,
    kasmRunning: Boolean(state.kasmChild),
    kasmPid: state.kasmPid || null,
    restarts: state.restarts,
    lastError: state.lastError,
    display: settings.display,
    internalPort: settings.internalPort,
    wrapperPort: Number(process.env.PORT || 5059) || 5059,
    username: settings.username,
    resolution: `${settings.width}x${settings.height}x${settings.depth}`,
    publicPrefix: settings.publicPrefix,
    firefoxEsr: firefoxInstalled(),
    firefoxBackup: ffBackupStatus(),
    installsLogTail: installTail.slice(-5),
    time: nowIso(),
  };
}

function landingHtml() {
  const busy = state.phase === 'installing' || state.phase === 'starting';
  const title = state.ready ? 'Desktop siap' : busy ? 'Menyiapkan desktop…' : 'Desktop belum siap';
  return `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${state.ready ? '' : '<meta http-equiv="refresh" content="5">'}
<title>Desktop — KasmVNC + XFCE</title><style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:640px;padding:0 1rem;color:#17212b}
.card{border:1px solid #e2e8f0;border-radius:10px;padding:1rem 1.1rem;margin:1rem 0}
code{background:#eef2f7;padding:1px 5px;border-radius:4px}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;white-space:pre-wrap;overflow:auto;font-size:12px}
button{padding:.5rem 1rem;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer}
</style></head><body>
<h1>${escHtml(title)}</h1>
<div class="card">
<p>Fase: <code>${escHtml(state.phase)}</code> — ${escHtml(state.step || '-')}</p>
<p>Resolusi: <code>${escHtml(settings.width)}x${escHtml(settings.height)}</code> · user VNC: <code>${escHtml(settings.username)}</code></p>
${state.lastError ? `<p style="color:#b91c1c">${escHtml(state.lastError)}</p>` : ''}
${state.ready
    ? '<p><button onclick="location.href=\'vnc.html?autoconnect=1&path=' + escHtml(settings.publicPrefix ? settings.publicPrefix + '/websockify' : 'websockify') + '\'">Buka Desktop XFCE</button></p>'
    : '<p>Memasang XFCE + KasmVNC hanya dilakukan sekali di awal (butuh beberapa menit); halaman ini memuat ulang otomatis.</p>'}
<p>Log install: <code>/data/desktop/logs/install.log</code> · gambaran umum: <a href="__status">__status</a></p>
</div>
</body></html>`;
}

const SETTINGS_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Desktop — Pengaturan</title><style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:640px;padding:0 1rem;color:#17212b}
.card{border:1px solid #e2e8f0;border-radius:10px;padding:1rem 1.1rem;margin:1rem 0}
label{display:block;margin:.7rem 0 .2rem;font-weight:600}
input[type=text],input[type=number],input[type=password]{padding:.45rem;border:1px solid #cbd5e1;border-radius:4px;width:100%;box-sizing:border-box}
button{padding:.5rem 1rem;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;margin-top:1rem}
button:disabled{opacity:.6;cursor:wait}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;white-space:pre-wrap;overflow:auto}
.hint{color:#64748b;font-size:13px}
</style></head><body>
<h1>Pengaturan Desktop (KasmVNC + XFCE)</h1>
<div class="card">
<label>Token SERVER_TOKEN / DESKTOP_TOKEN</label>
<input type="password" id="tok" autocomplete="current-password">
<p class="hint">Token hanya dipakai dari browser ini (sessionStorage) untuk memuat/menyimpan pengaturan. Menyimpan me-restart proses KasmVNC saja — container, OpenCode, dan proyek lain tidak ikut mati.</p>
<label>User login VNC</label><input type="text" id="username">
<label>Password VNC baru (kosongkan bila tidak diubah)</label><input type="password" id="password" autocomplete="new-password">
<label>Lebar (640–3840)</label><input type="number" id="width">
<label>Tinggi (480–2160)</label><input type="number" id="height">
<label>Display X (1–99)</label><input type="number" id="display">
<label>Port internal KasmVNC (loopback, 1025–65535)</label><input type="number" id="internalPort">
<label>Prefix publik (mis. desktop)</label><input type="text" id="publicPrefix">
<label><input type="checkbox" id="autoInstall"> Auto-install XFCE/KasmVNC bila binary hilang</label>
<hr>
<label><input type="checkbox" id="ffEnabled"> Backup profil Firefox ke GitHub</label>
<p class="hint">Snapshot profil Firefox (riwayat, bookmark, cookie, login tersimpan — tanpa cache) berkala ke repo privat yang sama dengan backup DB OpenCode.</p>
<label>Interval backup Firefox (detik, 60–86400)</label><input type="number" id="ffInterval">
<label>Provider backup Firefox</label>
<select id="ffProvider" style="padding:.45rem;border:1px solid #cbd5e1;border-radius:4px;width:100%">
<option value="huggingface">Hugging Face — dataset privat</option>
<option value="github">GitHub — repo opencode-backup</option>
</select>
<label>Repo backup Firefox (HF: kosong = &lt;user&gt;/backup; GitHub: kosong = opencode-backup)</label><input type="text" id="ffRepo" placeholder="kosong = default provider">
<label><input type="checkbox" id="ffRolling"> Rolling commit (satu commit snapshot, berbagi dengan OpenCode)</label>
<button id="ffBackupBtn">Snapshot Firefox Sekarang</button>
<button id="loadBtn">Muat Pengaturan</button> <button id="saveBtn">Simpan + Restart KasmVNC</button>
<pre id="out"></pre>
</div>
<script>
const $ = id => document.getElementById(id);
const out = t => { $('out').textContent = typeof t === 'string' ? t : JSON.stringify(t, null, 2); };
let settingsLoaded = false;
const tok = () => { const v = $('tok').value.trim(); if (v) sessionStorage.setItem('desktop_token', v); return v || sessionStorage.getItem('desktop_token') || ''; };
$('tok').value = sessionStorage.getItem('desktop_token') || '';
async function req(method, body) {
  const h = { 'Authorization': 'Bearer ' + tok() };
  if (body) h['Content-Type'] = 'application/json';
  const r = await fetch('__settings', { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + t);
  return JSON.parse(t);
}
$('loadBtn').onclick = async () => {
  try {
    const j = await req('GET');
    const s = j.settings;
    for (const k of ['username','width','height','display','internalPort','publicPrefix']) $(k).value = s[k];
    $('autoInstall').checked = !!s.autoInstall;
    $('ffEnabled').checked = s.firefoxBackupEnabled !== false;
    $('ffInterval').value = s.firefoxBackupIntervalSec || 600;
    $('ffRepo').value = s.firefoxBackupRepo || '';
    $('ffRolling').checked = s.firefoxBackupRolling !== false;
    $('ffProvider').value = s.firefoxBackupProvider || 'huggingface';
    $('password').value = '';
    settingsLoaded = true;
    out(s);
  } catch (e) { out(String(e)); }
};
$('ffBackupBtn').onclick = async () => {
  $('ffBackupBtn').disabled = true;
  try {
    const r = await fetch('__firefox-backup', { method: 'POST', headers: { 'Authorization': 'Bearer ' + tok() } });
    const t = await r.text();
    out('HTTP ' + r.status + '\n' + t);
  } catch (e) { out(String(e)); }
  $('ffBackupBtn').disabled = false;
};
$('saveBtn').onclick = async () => {
  $('saveBtn').disabled = true;
  try {
    const body = {};
    const addStr = (id, key) => { const v = $(id).value.trim(); if (v !== '' || settingsLoaded) body[key] = v; };
    const addNum = (id, key) => { const v = $(id).value.trim(); if (v !== '') body[key] = Number(v); };
    addStr('username', 'username');
    addNum('width', 'width');
    addNum('height', 'height');
    addNum('display', 'display');
    addNum('internalPort', 'internalPort');
    addStr('publicPrefix', 'publicPrefix');
    addNum('ffInterval', 'firefoxBackupIntervalSec');
    addStr('ffRepo', 'firefoxBackupRepo');
    if (settingsLoaded) {
      body.autoInstall = $('autoInstall').checked;
      body.firefoxBackupEnabled = $('ffEnabled').checked;
      body.firefoxBackupProvider = $('ffProvider').value;
      body.firefoxBackupRolling = $('ffRolling').checked;
    }
    const pw = $('password').value;
    if (pw) body.password = pw;
    if (!Object.keys(body).length) { out('Isi minimal Password VNC baru atau klik Muat Pengaturan dulu.'); $('saveBtn').disabled = false; return; }
    out(await req('PUT', body));
    $('password').value = '';
  } catch (e) { out(String(e)); }
  $('saveBtn').disabled = false;
};
</script>
</body></html>`;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body terlalu besar')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function stripPrefix(pathname) {
  const prefix = settings.publicPrefix;
  if (!prefix) return pathname;
  const p = '/' + prefix;
  if (pathname === p) return '/';
  if (pathname.startsWith(p + '/')) return pathname.slice(p.length) || '/';
  return pathname;
}

function kasmWebsocketPath() {
  return settings.publicPrefix ? `${settings.publicPrefix}/websockify` : 'websockify';
}

const KASM_NAV_BAR_SNIPPET = `<!-- desktop-project:scroll-nav -->
<style>
#__deskNav{position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:2147483647;display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:999px;background:rgba(15,23,42,.82);backdrop-filter:blur(6px);box-shadow:0 4px 16px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.16);font-family:system-ui,-apple-system,sans-serif;user-select:none;-webkit-user-select:none;touch-action:manipulation}
#__deskNav button{appearance:none;border:0;border-radius:999px;background:rgba(255,255,255,.14);color:#f8fafc;font-size:13px;font-weight:600;line-height:1;padding:9px 13px;cursor:pointer;touch-action:manipulation;min-width:38px}
#__deskNav button:hover,#__deskNav button:active{background:rgba(59,130,246,.85)}
#__deskNav button.min{background:transparent;color:#cbd5e1;padding:9px 9px;min-width:28px;font-size:14px}
#__deskNav.collapsed{left:auto;right:12px;transform:none;padding:4px}
#__deskNav.collapsed .nav-act{display:none}
</style>
<div id="__deskNav" role="toolbar" aria-label="Navigasi gulir desktop">
  <button type="button" class="nav-act" data-act="pgup" title="Page Up">&#x2912;</button>
  <button type="button" class="nav-act" data-act="up" title="Gulir naik">&#x25B2; Naik</button>
  <button type="button" class="nav-act" data-act="down" title="Gulir turun">&#x25BC; Turun</button>
  <button type="button" class="nav-act" data-act="pgdn" title="Page Down">&#x2913;</button>
  <button type="button" class="min" data-act="toggle" title="Sembunyikan/tampilkan tombol">&#x2212;</button>
</div>
<script>
(function(){
  var bar=document.getElementById('__deskNav');
  if(!bar) return;
  var key='desktop_nav_collapsed';
  var tbtn=bar.querySelector('[data-act="toggle"]');
  function setCollapsed(c){
    bar.classList.toggle('collapsed', c);
    if(tbtn) tbtn.innerHTML = c ? '&#x2195;' : '&#x2212;';
    try{ localStorage.setItem(key, c ? '1' : '0'); }catch(e){}
  }
  try{ if(localStorage.getItem(key)==='1') setCollapsed(true); }catch(e){}
  function getTarget(){
    var list=document.querySelectorAll('canvas');
    var best=null, area=0;
    for(var i=0;i<list.length;i++){
      var r=list[i].getBoundingClientRect();
      var a=r.width*r.height;
      if(a>area){ area=a; best=list[i]; }
    }
    return best || document.activeElement || document.body;
  }
  function sendWheel(dy){
    var el=getTarget();
    if(!el) return;
    var r=el.getBoundingClientRect ? el.getBoundingClientRect() : {left:0,top:0,width:window.innerWidth,height:window.innerHeight};
    var cx=Math.round(r.left + (r.width||window.innerWidth)/2);
    var cy=Math.round(r.top + (r.height||window.innerHeight)/2);
    try{
      el.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,view:window,clientX:cx,clientY:cy,deltaX:0,deltaY:dy,deltaMode:0}));
    }catch(e){}
  }
  function sendKey(keyName,code,vk){
    var el=getTarget();
    var target=(el && el.tagName==='CANVAS') ? el : (document.activeElement || document.body);
    try{
      if(el && el.focus) el.focus({preventScroll:true});
      target.dispatchEvent(new KeyboardEvent('keydown',{key:keyName,code:code,keyCode:vk,which:vk,bubbles:true,cancelable:true}));
      setTimeout(function(){
        target.dispatchEvent(new KeyboardEvent('keyup',{key:keyName,code:code,keyCode:vk,which:vk,bubbles:true,cancelable:true}));
      },35);
    }catch(e){}
  }
  function fire(act){
    if(act==='up') sendWheel(-240);
    else if(act==='down') sendWheel(240);
    else if(act==='pgup') sendKey('PageUp','PageUp',33);
    else if(act==='pgdn') sendKey('PageDown','PageDown',34);
  }
  var holdTimer=null;
  function stopHold(){ if(holdTimer){ clearInterval(holdTimer); holdTimer=null; } }
  bar.addEventListener('pointerdown',function(ev){
    var b=ev.target.closest('button');
    if(!b) return;
    ev.stopPropagation();
    var act=b.getAttribute('data-act');
    if(act==='toggle'){ setCollapsed(!bar.classList.contains('collapsed')); return; }
    ev.preventDefault();
    stopHold();
    fire(act);
    holdTimer=setInterval(function(){ fire(act); }, 110);
  });
  ['pointerup','pointercancel','pointerleave','blur'].forEach(function(evt){
    window.addEventListener(evt, stopHold);
  });
  bar.addEventListener('click', function(ev){ ev.stopPropagation(); });
})();
</script>`;

function isVncHtmlPath(upstreamPath) {
  const onlyPath = String(upstreamPath || '').split('?', 1)[0];
  return onlyPath === '/vnc.html' || onlyPath === '/screen.html';
}

function proxyToKasm(req, res, upstreamPath) {
  const injectNav = req.method === 'GET' && isVncHtmlPath(upstreamPath);
  const headers = { ...req.headers, host: `127.0.0.1:${settings.internalPort}` };
  if (injectNav) delete headers['accept-encoding'];
  const upstream = http.request({
    host: '127.0.0.1', port: settings.internalPort,
    method: req.method, path: upstreamPath, headers,
  }, (upRes) => {
    const ct = String(upRes.headers['content-type'] || '').toLowerCase();
    const ce = String(upRes.headers['content-encoding'] || '').toLowerCase();
    if (injectNav && upRes.statusCode === 200 && ct.includes('text/html') && (!ce || ce === 'identity')) {
      const chunks = [];
      let total = 0;
      let overflow = false;
      upRes.on('data', (c) => {
        total += c.length;
        if (total > 2 * 1024 * 1024) {
          overflow = true;
          chunks.length = 0;
          upRes.destroy();
          if (!res.headersSent) sendJson(res, 502, { error: 'halaman KasmVNC terlalu besar untuk injeksi navigasi' });
          return;
        }
        chunks.push(c);
      });
      upRes.on('end', () => {
        if (overflow || res.writableEnded) return;
        let html = Buffer.concat(chunks).toString('utf8');
        if (!html.includes('desktop-project:scroll-nav')) {
          if (/<\/body>/i.test(html)) html = html.replace(/<\/body>/i, `${KASM_NAV_BAR_SNIPPET}</body>`);
          else html += KASM_NAV_BAR_SNIPPET;
        }
        const outBuf = Buffer.from(html, 'utf8');
        const outHeaders = { ...upRes.headers };
        delete outHeaders['content-encoding'];
        delete outHeaders['transfer-encoding'];
        delete outHeaders['content-security-policy'];
        outHeaders['content-length'] = String(outBuf.length);
        res.writeHead(upRes.statusCode || 200, outHeaders);
        res.end(outBuf);
      });
      return;
    }
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
  });
  const abortUpstream = () => { if (!res.writableEnded) upstream.destroy(); };
  req.on('aborted', abortUpstream);
  res.on('close', abortUpstream);
  upstream.on('error', (err) => {
    if (res.headersSent) { res.destroy(); return; }
    if (state.phase === 'installing' || state.phase === 'starting') {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '5' });
      res.end(landingHtml());
    } else {
      sendJson(res, 502, { error: `KasmVNC internal tidak terjangkau: ${err.message}` });
    }
  });
  req.pipe(upstream);
}

function handleUpgrade(req, socket, head) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const p = stripPrefix(url.pathname);
    if (p !== '/websockify' && !p.startsWith('/websockify/')) { socket.destroy(); return; }
    const upstream = net.connect(settings.internalPort, '127.0.0.1', () => {
      upstream.setTimeout(0);
      const lines = [`GET ${p}${url.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]; const v = req.rawHeaders[i + 1];
        lines.push(k.toLowerCase() === 'host' ? `Host: 127.0.0.1:${settings.internalPort}` : `${k}: ${v}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.setTimeout(10000, () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  } catch { socket.destroy(); }
}

async function handleHttp(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const rawPath = url.pathname || '/';
  const p = stripPrefix(rawPath);

  if (req.method === 'GET' && (p === '/__healthz' || p === '/healthz')) {
    return sendJson(res, 200, { status: 'ok', phase: state.phase, ready: state.ready, project: PROJECT, time: nowIso() });
  }
  if (req.method === 'GET' && p === '/__status') {
    if (!isAuthorized(req)) {
      return sendJson(res, 200, {
        project: PROJECT,
        phase: state.phase,
        step: state.step || '',
        ready: state.ready,
        time: nowIso(),
      });
    }
    return sendJson(res, 200, statusPayload());
  }
  if (p === '/__settings' && req.method === 'GET') {
    // Navigasi browser (tanpa header token) mendapat halaman form;
    // fetch/API dengan header Authorization mendapat JSON settings.
    const hasAuthHeader = Boolean(req.headers.authorization || req.headers['x-access-token']);
    if (!hasAuthHeader) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(SETTINGS_HTML);
    }
    if (!isAuthorized(req)) return sendJson(res, 401, { error: 'token tidak valid / tidak diberikan' });
    return sendJson(res, 200, { settings: publicSettings() });
  }
  if (p === '/__settings' && (req.method === 'PUT' || req.method === 'POST')) {
    if (!isAuthorized(req)) return sendJson(res, 401, { error: 'token tidak valid / tidak diberikan' });
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); } catch (err) {
      return sendJson(res, 400, { error: `JSON tidak valid: ${err.message}` });
    }
    try {
      settings = sanitizeSettings(body, settings);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    saveSettings();
    log('settings disimpan lewat API — me-restart KasmVNC saja');
    const applied = { settings: publicSettings() };
    if (state.kasmChild || state.phase === 'ready') {
      await restartKasm('settings berubah');
      applied.restartedKasm = true;
    } else {
      applied.restartedKasm = false;
      applied.note = 'KasmVNC sedang tidak jalan; settings dipakai pada start berikutnya';
    }
    return sendJson(res, 200, applied);
  }
  if (p === '/__settings') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(SETTINGS_HTML);
  }
  if (req.method === 'POST' && p === '/__firefox-backup') {
    if (!isAuthorized(req)) return sendJson(res, 401, { error: 'token tidak valid / tidak diberikan' });
    try {
      const r = await snapshotFirefox('manual');
      return sendJson(res, 200, { ...r, firefoxBackup: ffBackupStatus() });
    } catch (err) {
      return sendJson(res, err.code === 'NO_PROFILE' ? 409 : 500, { error: err.message, firefoxBackup: ffBackupStatus() });
    }
  }
  if (req.method === 'POST' && p === '/__restart') {
    if (!isAuthorized(req)) return sendJson(res, 401, { error: 'token tidak valid / tidak diberikan' });
    await restartKasm('manual via /__restart');
    return sendJson(res, 200, statusPayload());
  }

  if (req.method === 'GET' && p === '/') {
    if (!state.ready) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(landingHtml());
    }
    res.writeHead(302, {
      Location: `vnc.html?autoconnect=1&path=${encodeURIComponent(kasmWebsocketPath())}`,
      'Content-Length': '0',
    });
    return res.end();
  }

  if (req.method === 'GET' && (p === '/vnc.html' || p === '/screen.html') && !url.searchParams.has('path')) {
    // Klien KasmVNC hanya benar di balik /desktop bila path=.../websockify ada.
    const q = new URLSearchParams(url.search);
    q.delete('password'); // jangan memantul password lewat URL redirect berkali-kali
    q.set('path', kasmWebsocketPath());
    if (!q.has('autoconnect') && p === '/vnc.html') q.set('autoconnect', '1');
    const file = p.slice(1);
    res.writeHead(302, { Location: `${file}?${q.toString()}`, 'Content-Length': '0' });
    return res.end();
  }

  return proxyToKasm(req, res, p + url.search);
}

async function serve() {
  loadSettings();
  ensureDirs();
  const port = Number(process.env.PORT || 5059) || 5059;
  if (settings.internalPort === port) throw new Error('internalPort sama dengan PORT wrapper');
  if (!authToken()) {
    log(process.env.ALLOW_NO_AUTH === '1'
      ? 'CATATAN: token auth kosong dan ALLOW_NO_AUTH=1 — endpoint __settings/__restart terbuka.'
      : 'PERINGATAN: token auth kosong — endpoint __settings/__restart/__firefox-backup dikunci (set DESKTOP_TOKEN/SERVER_TOKEN atau ALLOW_NO_AUTH=1).');
  }
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      log(`error HTTP: ${err.stack || err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: String(err.message || err) });
      else res.destroy();
    });
  });
  server.on('upgrade', handleUpgrade);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  log(`wrapper listen 127.0.0.1:${port} (rute publik /${settings.publicPrefix || ''}) -> KasmVNC 127.0.0.1:${settings.internalPort}, settings ${SETTINGS_FILE}`);
  writeStatusFile();
  setPhase('starting', 'wrapper siap, menyiapkan KasmVNC/XFCE');

  const shutdown = async (sig) => {
    if (state.shuttingDown) return;
    state.shuttingDown = true;
    log(`menerima ${sig}, menghentikan KasmVNC/XFCE ...`);
    try { server.close(); } catch {}
    cleanupFFAskpass();
    try { await stopKasm('shutdown'); } catch {}
    writeStatusFile();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  loadFFBackupState();
  backupState.nextAt = Date.now() + 30000; // snapshot pertama ~30d setelah start, lalu per interval
  void manageLoop();
  void healthLoop();
  void backupLoop();
}

async function cmdStatus() {
  const port = Number(process.env.PORT || 5059) || 5059;
  try {
    const body = await new Promise((resolve, reject) => {
      const tok = authToken();
      const reqHeaders = tok ? { Authorization: `Bearer ${tok}` } : {};
      const req = http.get({ host: '127.0.0.1', port, path: '/__status', timeout: 3000, headers: reqHeaders }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(new Error('timeout')); });
    });
    console.log(body);
    return;
  } catch {}
  try {
    console.log(fs.readFileSync(STATUS_FILE, 'utf8'));
  } catch {
    console.error(`[desktop] wrapper tidak menjawab di 127.0.0.1:${port} dan ${STATUS_FILE} tidak ada`);
    process.exit(1);
  }
}

async function main() {
  const cmd = process.argv[2] || 'serve';
  if (cmd === 'serve' || cmd === 'start') return serve();
  if (cmd === 'status') return cmdStatus();
  console.error(`Perintah tidak dikenal: ${cmd}\nPakai: serve | status`);
  process.exit(1);
}

main().catch((err) => {
  console.error(`[desktop] FATAL: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
