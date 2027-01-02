#!/usr/bin/env node
'use strict';

/* ============================================================================
 * Host Tunnel — pengganti Pinggy di host ini (zero dependencies, Node >= 18)
 *
 * Dulu project ini memakai layanan eksternal Pinggy: setiap tunnel adalah
 * proses `ssh -R 0:<lokal> tcp@a.pinggy.io` dan alamat publiknya diberikan
 * Pinggy. Sekarang TIDAK ada lagi Pinggy eksternal — endpoint publiknya
 * adalah HOST INI sendiri, dengan logika yang menyerupai Pinggy:
 *
 *   1) Mode --serve (Web UI + API, di host ini):
 *      TunnelManager men-listen langsung di host ini pada port publik
 *      teralokasi (bind TUNNEL_BIND_HOST, default 0.0.0.0) lalu meneruskan
 *      byte TCP masuk ke host:port lokal target. Hasilnya sama seperti
 *      Pinggy: buat tunnel -> dapat `tcp://<host>:<port>` / `http://...`
 *      + connect hint, lalu start/stop/restart/logs/auto-start persisten.
 *      Tidak ada proses ssh, tidak ada koneksi keluar ke a.pinggy.io.
 *
 *   2) Mode CLI (di Termux / mesin remote lain):
 *      Reverse tunnel SSH-nya diarahkan ke sshd HOST INI (bukan Pinggy):
 *        ssh -p 22 -R 0:127.0.0.1:8022 root@<host-ini>
 *      Port teralokasi dibaca dari output `Allocated port ...` ssh.
 *
 * Server lama Pinggy yang tersimpan di tunnels.json (a.pinggy.io:443)
 * dimigrasi otomatis ke host ini saat dimuat.
 *
 * Mode pakai:
 *   1) Web UI + API (untuk system-server / akses browser):
 *      node pingy.js --serve --listen 0.0.0.0:5056
 *
 *   2) CLI langsung (mis. di Termux / terminal):
 *      node pingy.js termux [port]
 *      node pingy.js expose <port> [--host 127.0.0.1] [--mode tcp|http|tls]
 *                                  [--server <host-ini>] [--ssh-port 22]
 *                                  [--remote-port N] [--ssh-user root]
 *                                  [--reconnect]
 *
 * Env host ini:
 *   TUNNEL_PUBLIC_HOST   Host publik yang ditampilkan pada URL tunnel
 *                        (default: TUNNEL_HOST / PUBLIC_HOST, terakhir
 *                        systemsrv-j6yixq6f.manus.space — URL publish host
 *                        ini). Override per-deployment boleh diisi IP/domain
 *                        host lain. Penggantian host publik juga bisa lewat
 *                        PUT /api/settings (tersimpan di
 *                        <dataDir>/settings.json): langsung berlaku untuk
 *                        tunnel berjalan dan tetap berlaku setelah cukup
 *                        `npm run restart -- pingy` — tanpa restart container.
 *   TUNNEL_BIND_HOST     Interface listen port publik (default 0.0.0.0;
 *                        set 127.0.0.1 bila hanya untuk akses lokal).
 *   TUNNEL_SSH_PORT      Port sshd host ini untuk mode CLI (default 22,
 *                        atau 2222 pada mapping Docker host).
 *   TUNNEL_SSH_USER      User sshd host ini untuk mode CLI (default root).
 * ============================================================================ */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { URL } = require('url');

const VERSION = '3.0.0';
const STARTED_AT = new Date().toISOString();
const BIND_HOST = process.env.TUNNEL_BIND_HOST || '0.0.0.0';
// Host publik bawaan host ini (URL publish https://systemsrv-j6yixq6f.manus.space/).
// Di-override env TUNNEL_PUBLIC_HOST/TUNNEL_HOST/PUBLIC_HOST, atau runtime
// settings (PUT /api/settings) yang tersimpan di data dir — lihat
// TunnelManager.effectivePublicHost(). Mengubah env di compose butuh
// restart container; mengubah settings/API cukup restart node pingy saja.
const DEFAULT_PUBLIC_HOST = 'systemsrv-j6yixq6f.manus.space';
const ENV_PUBLIC_HOST = envPublicHost();
const DEFAULT_SERVER = ENV_PUBLIC_HOST || DEFAULT_PUBLIC_HOST;
const DEFAULT_SSH_PORT =
  toPort(process.env.TUNNEL_SSH_PORT) || toPort(process.env.PINGY_SSH_PORT) || 22;
const DEFAULT_SSH_USER = process.env.TUNNEL_SSH_USER || 'root';
const DEFAULT_TERMUX_PORT = 8022;
const MAX_LOGS_PER_TUNNEL = 200;

function isPinggyServer(server) {
  return /(^|\.)pinggy\.(io|link)$/i.test(String(server || '').trim());
}

function isLoopbackHost(server) {
  const s = String(server || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === 'localhost' || s === '0.0.0.0' || s === '::1';
}

function resolvePublicHost(server) {
  const s = String(server || '').trim();
  // Kosong / Pinggy lama / loopback bawaan lama semuanya dianggap
  // "belum disetel" dan dimigrasi ke host publik host ini.
  if (!s || isPinggyServer(s) || isLoopbackHost(s)) return DEFAULT_SERVER;
  return s;
}

function envPublicHost() {
  const raw =
    process.env.TUNNEL_PUBLIC_HOST || process.env.TUNNEL_HOST ||
    process.env.PUBLIC_HOST || process.env.PINGY_SERVER || '';
  const s = String(raw).trim();
  if (!s || isPinggyServer(s)) return '';
  return s;
}

const VALID_MODES = new Set(['tcp', 'http', 'tls']);
const HOST_RE = /^[a-zA-Z0-9._:-]+$/;
const SERVER_RE = /^[a-zA-Z0-9.-]+$/;
const AUTH_TOKEN_RE = /^[a-zA-Z0-9._-]+$/;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '').replace(/\r/g, '');
}

function toPort(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function resolveDataDir() {
  if (process.env.TUNNEL_DATA_DIR) return process.env.TUNNEL_DATA_DIR;
  if (process.env.PINGY_DATA_DIR) return process.env.PINGY_DATA_DIR;
  try {
    fs.accessSync('/data', fs.constants.W_OK);
    return '/data/pingy';
  } catch {
    return path.join(__dirname, 'data');
  }
}

function detectSshBinary() {
  const res = spawnSync('which', ['ssh'], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  for (const cand of ['/usr/bin/ssh', '/data/data/com.termux/files/usr/bin/ssh', '/bin/ssh']) {
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    } catch {}
  }
  return null;
}

const SSH_BIN = detectSshBinary();

function validateTunnelInput(raw, existing = null) {
  const nameRaw = raw.name != null ? String(raw.name).trim() : (existing ? existing.name : '');
  const mode = String(raw.mode || (existing ? existing.mode : 'tcp')).trim().toLowerCase();
  if (!VALID_MODES.has(mode)) throw new Error('mode harus tcp, http, atau tls');

  const host = String(raw.host || (existing ? existing.host : '127.0.0.1')).trim();
  if (!host || host.startsWith('-') || !HOST_RE.test(host)) {
    throw new Error('host lokal tidak valid');
  }

  const localPort = toPort(raw.localPort != null ? raw.localPort : (raw.port != null ? raw.port : (existing ? existing.localPort : null)));
  if (!localPort) throw new Error('port lokal harus 1-65535');

  // Server: host publik tunnel = host ini. Nilai lama Pinggy
  // (a.pinggy.io / free.pinggy.io) dimigrasi ke host ini.
  const rawServer = String(raw.server || (existing ? existing.server : DEFAULT_SERVER)).trim();
  const server = resolvePublicHost(rawServer);
  if (!server || server.startsWith('-') || !SERVER_RE.test(server)) {
    throw new Error('host publik tunnel tidak valid');
  }

  // Port SSH: hanya dipakai mode CLI (ssh -R ke sshd host ini). Migrasi
  // dari konfigurasi Pinggy lama: sshPort 443 + server Pinggy -> host ini.
  let sshPort = toPort(raw.sshPort != null ? raw.sshPort : (existing ? existing.sshPort : DEFAULT_SSH_PORT));
  if (sshPort === 443 && isPinggyServer(rawServer)) sshPort = DEFAULT_SSH_PORT;
  if (!sshPort) throw new Error('port SSH host ini harus 1-65535');

  // Port publik teralokasi di host ini. 0/kosong = pilih bebas saat start
  // (seperti `ssh -R 0:` di Pinggy), lalu alokasi terakhir dipakai ulang.
  const rawRemotePort = raw.remotePort != null ? raw.remotePort
    : (raw.publicPort != null ? raw.publicPort : (existing ? existing.remotePort : 0));
  let remotePort = 0;
  if (rawRemotePort != null && String(rawRemotePort).trim() !== '') {
    if (Number(rawRemotePort) === 0) remotePort = 0;
    else {
      remotePort = toPort(rawRemotePort);
      if (!remotePort) throw new Error('port publik tunnel harus 0 (acak) atau 1-65535');
    }
  }

  const sshUserRaw = String(
    raw.sshUser != null && String(raw.sshUser).trim() !== '' ? raw.sshUser
      : (existing && existing.sshUser ? existing.sshUser : DEFAULT_SSH_USER)
  ).trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(sshUserRaw)) throw new Error('user SSH host ini tidak valid');

  // authToken: dipertahankan untuk kompatibilitas API/data lama, tapi sudah
  // tidak dipakai (mode --serve listen langsung; mode CLI memakai kredensial
  // ssh mesin itu sendiri). Token Pinggy lama cukup dikosongkan.
  let authToken = existing ? (existing.authToken || '') : '';
  if (Object.prototype.hasOwnProperty.call(raw, 'authToken')) {
    const t = String(raw.authToken || '').trim();
    if (t) authToken = t;
  }
  if (isPinggyServer(rawServer)) {
    // Data/input hasil migrasi dari Pinggy: token akun Pinggy tidak relevan lagi.
    authToken = '';
  }

  const reconnect = raw.reconnect != null ? Boolean(raw.reconnect) : (existing ? Boolean(existing.reconnect) : true);
  const autoStart = raw.autoStart != null ? Boolean(raw.autoStart) : (existing ? Boolean(existing.autoStart) : false);
  const name = (nameRaw || `${mode}-${localPort}`).slice(0, 60);

  return { name, mode, host, localPort, server, sshPort, sshUser: sshUserRaw, remotePort, authToken, reconnect, autoStart };
}

// Mode CLI: user sshd di host ini (bukan user khusus Pinggy seperti
// `tcp@a.pinggy.io` / `<token>+tcp@...`).
function buildSshUser(cfg) {
  return cfg.sshUser || DEFAULT_SSH_USER;
}

function forwardTarget(cfg) {
  return cfg.host.includes(':') ? `[${cfg.host}]:${cfg.localPort}` : `${cfg.host}:${cfg.localPort}`;
}

function buildSshArgs(cfg) {
  const dest = `${buildSshUser(cfg)}@${cfg.server}`;
  const remotePort = cfg.remotePort || 0;
  const args = [
    '-p', String(cfg.sshPort),
    '-T',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
  ];
  // ssh hanya mencetak "Allocated port ..." untuk `-R 0:` bila verbose.
  if (!remotePort) args.push('-v');
  args.push('-R', `${remotePort}:${forwardTarget(cfg)}`, dest);
  return args;
}

function formatDisplayCommand(cfg) {
  const dest = `${buildSshUser(cfg)}@${cfg.server}`;
  return `ssh -p ${cfg.sshPort} -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R ${cfg.remotePort || 0}:${forwardTarget(cfg)} ${dest}`;
}

// Port teralokasi dari output ssh ke sshd host ini, mis.
// "Allocated port 54321 for remote forward to 127.0.0.1:8022".
function parseAllocatedPort(text) {
  const clean = stripAnsi(text);
  const m = /\bAllocated port (\d{2,5})\b/i.exec(clean);
  if (m) {
    const p = toPort(m[1]);
    if (p) return p;
  }
  return null;
}

function parseTunnelUrls(text, mode) {
  const clean = stripAnsi(text);
  const found = new Set();
  let m;

  const tcpRe = /\b(tcp|tls):\/\/([a-zA-Z0-9.-]+):(\d{2,5})\b/gi;
  while ((m = tcpRe.exec(clean)) !== null) {
    found.add(`${m[1].toLowerCase()}://${m[2]}:${m[3]}`);
  }

  // URL http hanya diakui bila membawa port eksplisit: banner/MOTD sshd
  // host ini memuat URL https://help.ubuntu.com dsb. tanpa port yang
  // bukan alamat tunnel.
  const httpRe = /\b(https?):\/\/([a-zA-Z0-9.-]+:\d{2,5})\b/gi;
  while ((m = httpRe.exec(clean)) !== null) {
    found.add(`${m[1].toLowerCase()}://${m[2]}`);
  }

  return [...found];
}

function buildTunnelUrls(cfg, allocatedPort) {
  const port = allocatedPort || cfg.remotePort || 0;
  if (!port) return [];
  if (cfg.mode === 'http') return [`http://${cfg.server}:${port}`];
  return [`${cfg.mode}://${cfg.server}:${port}`];
}

function buildConnectHint(urls, mode) {
  if (!urls || urls.length === 0) return '';
  if (mode === 'tcp') {
    for (const u of urls) {
      const m = /^tcp:\/\/([^:/]+):(\d+)$/i.exec(u);
      if (m) return `ssh -p ${m[2]} <USER>@${m[1]}`;
    }
  }
  if (mode === 'http') {
    return urls.find((u) => u.startsWith('https://')) || urls[0];
  }
  return urls[0];
}

function pushLog(entry, line) {
  const clean = stripAnsi(line).trimEnd();
  if (!clean) return;
  entry.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${clean}`);
  if (entry.logs.length > MAX_LOGS_PER_TUNNEL) {
    entry.logs.splice(0, entry.logs.length - MAX_LOGS_PER_TUNNEL);
  }
}

/* ---------------- Tunnel Manager ---------------- */
class TunnelManager {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.storeFile = path.join(dataDir, 'tunnels.json');
    this.settingsFile = path.join(dataDir, 'settings.json');
    this.settingsPublicHost = '';
    this.tunnels = new Map(); // id -> entry
    this.shuttingDown = false;
  }

  // Host publik efektif, urutan menang:
  //   1. runtime settings (PUT /api/settings, tersimpan di data dir) —
  //      bisa diganti tanpa restart container, cukup restart node;
  //   2. env TUNNEL_PUBLIC_HOST/TUNNEL_HOST/PUBLIC_HOST;
  //   3. server tersimpan per-tunnel bila bukan loopback/Pinggy;
  //   4. DEFAULT_SERVER (bawaan: DEFAULT_PUBLIC_HOST).
  effectivePublicHost(entry = null) {
    if (this.settingsPublicHost) return this.settingsPublicHost;
    if (ENV_PUBLIC_HOST) return ENV_PUBLIC_HOST;
    if (entry && entry.cfg.server && !isLoopbackHost(entry.cfg.server) && !isPinggyServer(entry.cfg.server)) {
      return entry.cfg.server;
    }
    return DEFAULT_SERVER;
  }

  loadSettings() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      const host = String((raw && raw.publicHost) || '').trim();
      if (host && SERVER_RE.test(host) && !host.startsWith('-')) {
        this.settingsPublicHost = host;
      }
    } catch {}
  }

  saveSettings() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.settingsFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ publicHost: this.settingsPublicHost }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.settingsFile);
    } catch (err) {
      console.error(`[host-tunnel] gagal menyimpan settings.json: ${err && err.message ? err.message : err}`);
    }
  }

  setPublicHost(rawHost) {
    const host = String(rawHost || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (!host || host.startsWith('-') || !SERVER_RE.test(host)) {
      throw new Error('host publik tidak valid (isi IP/domain host ini, tanpa port/path)');
    }
    if (isPinggyServer(host)) throw new Error('host publik bukan lagi Pinggy — isi host ini');
    this.settingsPublicHost = host;
    this.saveSettings();
    for (const entry of this.tunnels.values()) {
      entry.cfg.server = this.effectivePublicHost(entry);
      if (entry.status === 'running' && entry.allocatedPort) {
        entry.urls = buildTunnelUrls(entry.cfg, entry.allocatedPort);
        entry.connectHint = buildConnectHint(entry.urls, entry.cfg.mode);
      }
      pushLog(entry, `Host publik diganti ke ${host} (tanpa restart container)`);
    }
    this.save();
    return this.settingsView();
  }

  settingsView() {
    return {
      publicHost: this.effectivePublicHost(),
      settingsPublicHost: this.settingsPublicHost || null,
      envPublicHost: ENV_PUBLIC_HOST || null,
      defaultServer: DEFAULT_SERVER,
      defaultPublicHost: DEFAULT_PUBLIC_HOST,
      bindHost: BIND_HOST,
      via: 'host',
    };
  }

  load() {
    try {
      if (!fs.existsSync(this.storeFile)) return;
      const arr = JSON.parse(fs.readFileSync(this.storeFile, 'utf8'));
      if (!Array.isArray(arr)) return;
      for (const raw of arr) {
        try {
          const cfg = validateTunnelInput(raw);
          const id = /^[a-z0-9_-]{3,40}$/.test(String(raw.id || ''))
            ? String(raw.id)
            : crypto.randomBytes(6).toString('hex');
          this.tunnels.set(id, this._makeEntry(id, cfg));
        } catch {}
      }
    } catch {}
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const data = [...this.tunnels.values()].map((e) => ({
        id: e.id,
        ...e.cfg,
      }));
      const tmp = `${this.storeFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.storeFile);
    } catch (err) {
      console.error(`[host-tunnel] gagal menyimpan tunnels.json: ${err && err.message ? err.message : err}`);
    }
  }

  _makeEntry(id, cfg) {
    return {
      id,
      cfg,
      status: 'stopped', // stopped | connecting | running | reconnecting | error
      pid: null,
      listener: null,
      sockets: new Set(),
      allocatedPort: cfg.remotePort || null,
      urls: [],
      connectHint: '',
      startedAt: null,
      lastError: null,
      restarts: 0,
      wantRunning: false,
      retryTimer: null,
      logs: [],
    };
  }

  publicView(entry) {
    const publicHost = this.effectivePublicHost(entry);
    return {
      id: entry.id,
      name: entry.cfg.name,
      mode: entry.cfg.mode,
      host: entry.cfg.host,
      localPort: entry.cfg.localPort,
      server: publicHost,
      publicHost,
      sshPort: entry.cfg.sshPort,
      sshUser: entry.cfg.sshUser || DEFAULT_SSH_USER,
      remotePort: entry.cfg.remotePort || 0,
      allocatedPort: entry.allocatedPort,
      bindHost: BIND_HOST,
      via: 'host',
      hasToken: Boolean(entry.cfg.authToken),
      reconnect: entry.cfg.reconnect,
      autoStart: entry.cfg.autoStart,
      status: entry.status,
      pid: entry.pid,
      urls: entry.urls,
      connectHint: entry.connectHint,
      sshCommand: formatDisplayCommand({ ...entry.cfg, server: publicHost }),
      startedAt: entry.startedAt,
      lastError: entry.lastError,
      restarts: entry.restarts,
    };
  }

  list() {
    return [...this.tunnels.values()].map((e) => this.publicView(e));
  }

  getLogs(id, lines = 100) {
    const e = this.tunnels.get(id);
    if (!e) return null;
    const n = Math.max(1, Math.min(200, Number(lines) || 100));
    return e.logs.slice(-n);
  }

  create(raw, startNow = true) {
    const cfg = validateTunnelInput(raw);
    const id = crypto.randomBytes(6).toString('hex');
    const entry = this._makeEntry(id, cfg);
    this.tunnels.set(id, entry);
    this.save();
    if (startNow) this.start(id);
    return this.publicView(entry);
  }

  update(id, raw) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    const wasRunning = entry.wantRunning;
    const cfg = validateTunnelInput(raw, entry.cfg);
    entry.cfg = cfg;
    this.save();
    if (wasRunning) {
      this.restart(id);
    }
    return this.publicView(entry);
  }

  startAutoTunnels() {
    // Env auto-expose shortcut (mis. TUNNEL_AUTO_EXPOSE_PORT=8022;
    // nama lama PINGY_AUTO_EXPOSE_* masih diterima).
    const envPort = toPort(process.env.TUNNEL_AUTO_EXPOSE_PORT) || toPort(process.env.PINGY_AUTO_EXPOSE_PORT);
    if (envPort) {
      const envMode = String(process.env.TUNNEL_AUTO_EXPOSE_MODE || process.env.PINGY_AUTO_EXPOSE_MODE || 'tcp').toLowerCase();
      const envHost = process.env.TUNNEL_AUTO_EXPOSE_HOST || process.env.PINGY_AUTO_EXPOSE_HOST || '127.0.0.1';
      const exists = [...this.tunnels.values()].some(
        (e) => e.cfg.localPort === envPort && e.cfg.mode === envMode && e.cfg.host === envHost
      );
      if (!exists) {
        try {
          this.create({
            name: `auto-${envMode}-${envPort}`,
            mode: envMode,
            host: envHost,
            localPort: envPort,
            server: this.effectivePublicHost(),
            sshPort: DEFAULT_SSH_PORT,
            sshUser: DEFAULT_SSH_USER,
            remotePort: toPort(process.env.TUNNEL_AUTO_EXPOSE_REMOTE_PORT) || 0,
            reconnect: true,
            autoStart: true,
          }, true);
        } catch {}
      }
    }

    for (const entry of this.tunnels.values()) {
      if (entry.cfg.autoStart && !entry.wantRunning) {
        this.start(entry.id);
      }
    }
  }

  start(id) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (entry.listener) return this.publicView(entry);

    entry.wantRunning = true;
    this._listen(entry);
    return this.publicView(entry);
  }

  // Pengganti spawn ssh ke Pinggy: listen langsung di host ini.
  _listen(entry) {
    const wantPort = entry.cfg.remotePort || entry.allocatedPort || 0;
    entry.status = 'connecting';
    entry.urls = [];
    entry.connectHint = '';
    entry.lastError = null;
    entry.startedAt = new Date().toISOString();
    pushLog(
      entry,
      `Membuka tunnel di host ini: ${BIND_HOST}:${wantPort || '(acak)'} (${entry.cfg.mode.toUpperCase()}) ` +
      `-> ${entry.cfg.host}:${entry.cfg.localPort}`
    );

    const listener = net.createServer((socket) => this._handleConnection(entry, socket));
    entry.listener = listener;

    listener.once('error', (err) => {
      if (entry.listener !== listener) return;
      entry.listener = null;
      entry.pid = null;
      entry.urls = [];
      entry.connectHint = '';
      entry.allocatedPort = entry.cfg.remotePort || null;
      entry.lastError = err.message;
      pushLog(entry, `Gagal listen di host ini: ${err.message}`);
      this._scheduleRetry(entry, `listen port ${wantPort || '(acak)'} gagal`);
    });

    listener.listen(wantPort, BIND_HOST, () => {
      if (entry.listener !== listener) return;
      const addr = listener.address();
      entry.allocatedPort = addr && typeof addr === 'object' ? addr.port : wantPort;
      entry.pid = process.pid;
      entry.urls = buildTunnelUrls({ ...entry.cfg, server: this.effectivePublicHost(entry) }, entry.allocatedPort);
      entry.connectHint = buildConnectHint(entry.urls, entry.cfg.mode);
      entry.status = 'running';
      entry.restarts = 0;
      pushLog(
        entry,
        `Tunnel aktif di host ini: ${entry.urls.join(' | ')} -> ${entry.cfg.host}:${entry.cfg.localPort}`
      );
      this.save();
    });
  }

  _handleConnection(entry, socket) {
    const upstream = net.connect(entry.cfg.localPort, entry.cfg.host);
    entry.sockets.add(socket);
    entry.sockets.add(upstream);
    const cleanup = () => {
      entry.sockets.delete(socket);
      entry.sockets.delete(upstream);
    };
    upstream.once('error', (err) => {
      pushLog(entry, `Koneksi ke target ${entry.cfg.host}:${entry.cfg.localPort} gagal: ${err.message}`);
      cleanup();
      try { socket.destroy(); } catch {}
    });
    socket.once('error', () => {
      cleanup();
      try { upstream.destroy(); } catch {}
    });
    upstream.once('close', () => { cleanup(); try { socket.end(); } catch {} });
    socket.once('close', () => { cleanup(); try { upstream.end(); } catch {} });
    socket.pipe(upstream);
    upstream.pipe(socket);
  }

  _scheduleRetry(entry, reason) {
    if (!entry.wantRunning || this.shuttingDown || !entry.cfg.reconnect) {
      entry.wantRunning = false;
      entry.status = 'error';
      return;
    }
    entry.restarts += 1;
    const waitSec = Math.min(60, Math.max(3, entry.restarts * 5));
    entry.status = 'reconnecting';
    pushLog(entry, `${reason}; reconnect #${entry.restarts} dalam ${waitSec} detik ...`);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (entry.wantRunning && !this.shuttingDown && !entry.listener) this._listen(entry);
    }, waitSec * 1000);
    if (entry.retryTimer.unref) entry.retryTimer.unref();
  }

  _closeListener(entry) {
    return new Promise((resolve) => {
      const listener = entry.listener;
      for (const s of entry.sockets) {
        try { s.destroy(); } catch {}
      }
      entry.sockets.clear();
      if (!listener) {
        entry.pid = null;
        resolve();
        return;
      }
      entry.listener = null;
      entry.pid = null;
      try {
        listener.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  stop(id) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    entry.wantRunning = false;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    const hadListener = Boolean(entry.listener);
    entry.status = 'stopped';
    entry.urls = [];
    entry.connectHint = '';
    this._closeListener(entry).then(() => {
      if (hadListener) pushLog(entry, 'Tunnel dihentikan');
    });
    return this.publicView(entry);
  }

  restart(id) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    entry.wantRunning = true;
    this._closeListener(entry).then(() => {
      if (entry.wantRunning && !this.shuttingDown && !entry.listener) this._listen(entry);
    });
    return this.publicView(entry);
  }

  remove(id) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    entry.wantRunning = false;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    this._closeListener(entry);
    this.tunnels.delete(id);
    this.save();
  }

  stopAll() {
    this.shuttingDown = true;
    for (const entry of this.tunnels.values()) {
      entry.wantRunning = false;
      if (entry.retryTimer) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
      }
      this._closeListener(entry);
    }
  }
}

/* ---------------- Auth helpers ---------------- */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sessionValue(tok) {
  return crypto.createHash('sha256').update(`ssh-pingy:v1:${tok}`).digest('hex');
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const raw = part.slice(i + 1).trim();
    try {
      out[k] = decodeURIComponent(raw);
    } catch {
      out[k] = raw;
    }
  }
  return out;
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body terlalu besar'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ---------------- HTML pages ---------------- */
const BASE_STYLE = `
*{box-sizing:border-box}
body{font:14px/1.5 system-ui,-apple-system,sans-serif;margin:0;background:#f1f5f9;color:#0f172a}
header{background:#0f172a;color:#fff;padding:18px 20px}
header h1{margin:0;font-size:20px}
header p{margin:4px 0 0;color:#cbd5e1;font-size:13px}
main{max-width:960px;margin:0 auto;padding:16px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin-bottom:14px}
h2{margin:0 0 10px;font-size:15px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
label{display:block;font-size:12px;color:#475569;margin-bottom:3px;font-weight:600}
input,select{width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:7px;font:inherit;background:#fff}
button,.btn{background:#2563eb;color:#fff;border:0;border-radius:7px;padding:8px 13px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block}
button:hover,.btn:hover{background:#1d4ed8}
button.sec{background:#e2e8f0;color:#0f172a}
button.sec:hover{background:#cbd5e1}
button.danger{background:#dc2626}
button.danger:hover{background:#b91c1c}
button.sm{padding:5px 9px;font-size:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.presets{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;text-transform:uppercase}
.st-running{background:#dcfce7;color:#166534}
.st-connecting,.st-reconnecting{background:#fef3c7;color:#92400e}
.st-error{background:#fee2e2;color:#991b1b}
.st-stopped{background:#e2e8f0;color:#475569}
pre,code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;font-size:12px;margin:8px 0 0;max-height:300px;white-space:pre-wrap;word-break:break-all}
.tunnel{border:1px solid #e2e8f0;border-radius:8px;padding:12px;margin-bottom:10px;background:#f8fafc}
.tunnel-url{background:#ecfdf5;border:1px solid #a7f3d0;border-radius:7px;padding:8px 10px;margin-top:8px;font-size:13px;word-break:break-all}
.muted{color:#64748b;font-size:12px}
table{width:100%;border-collapse:collapse;font-size:13px}
td,th{text-align:left;padding:6px 8px;border-bottom:1px solid #e2e8f0;vertical-align:top}
.chk{display:flex;gap:6px;align-items:center;font-size:13px;font-weight:500;margin-top:6px;color:#0f172a}
.chk input{width:auto}
a{color:#2563eb}
`;

function loginPage(msg = '') {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Host Tunnel — Login</title><style>${BASE_STYLE}main{max-width:420px;margin-top:40px}</style></head>
<body><main><div class="card"><h1>Host Tunnel</h1>
<p class="muted">Masukkan <code>PINGY_TOKEN</code> / token server untuk mengelola tunnel di host ini.</p>
${msg ? `<p style="color:#b91c1c;font-weight:600">${escHtml(msg)}</p>` : ''}
<form method="post" action="./login">
<label>Password / PINGY_TOKEN</label><input type="password" name="password" required autofocus>
<div style="margin-top:12px"><button type="submit">Masuk</button> <a class="muted" style="margin-left:10px" href="./help">Panduan</a></div>
</form></div></main></body></html>`;
}

const HELP_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Host Tunnel — Panduan</title><style>${BASE_STYLE}</style></head>
<body><header><h1>Host Tunnel — Panduan Expose via Host Ini</h1><p>Pengganti Pinggy: endpoint publiknya host ini sendiri, bukan <code>a.pinggy.io</code>. Logikanya menyerupai Pinggy (buat tunnel, dapat alamat publik, start/stop/restart/log), hanya servernya lokal.</p></header>
<main>
<div class="card"><h2>1. Expose layanan yang berjalan DI HOST INI (Web UI / API)</h2>
<p class="muted">Manager men-listen langsung di host ini pada port publik teralokasi lalu meneruskan koneksi ke host:port lokal target — tanpa proses ssh ke Pinggy. Isi form di dashboard (nama, mode tcp/http/tls, host lokal, port lokal; port publik kosong/0 = acak), tunnel langsung aktif dan URL-nya tampil, mis. <code>tcp://&lt;host-ini&gt;:54321</code> atau <code>http://&lt;host-ini&gt;:54321</code>. Untuk SSH/Termux-style target, konek dari luar dengan connect hint yang ditampilkan.</p>
<p class="muted">Catatan: port publik bind di interface host (<code>TUNNEL_BIND_HOST</code>, default 0.0.0.0) dan ditampilkan sebagai <code>TUNNEL_PUBLIC_HOST</code>. Pada deployment Docker bridge/Manus satu-port-publish, port teralokasi ini hanya terjangkau lokal sampai port publish/firewall host dibuka (lihat README project).</p>
</div>
<div class="card"><h2>2. Expose Termux SSH ke host ini (langsung pakai ssh dari Termux)</h2>
<p class="muted">Di Termux HP Android, tunnel diarahkan ke sshd host ini (bukan Pinggy):</p>
<pre>pkg update && pkg install -y openssh
passwd            # set password SSH Termux
sshd              # default listen di port 8022
whoami            # catat username Termux (mis. u0_a123)

# Tunnel TCP 8022 Termux -> port acak di host ini (port SSH host ini = 22,
# pada mapping Docker host umumnya 2222; user default root):
ssh -p 22 -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:8022 root@&lt;HOST-INI&gt;</pre>
<p class="muted" style="margin-top:8px">sshd host ini membalas misalnya <code>Allocated port 54321 for remote forward to 127.0.0.1:8022</code>. Dari laptop/PC cukup konek ke host ini pada port tersebut:</p>
<pre>ssh -p 54321 u0_a123@&lt;HOST-INI&gt;</pre>
<p class="muted">(Syarat di host ini: sshd dengan <code>AllowTcpForwarding yes</code>; port teralokasi hanya terjangkau dari luar bila firewall/publish host membukanya dan <code>GatewayPorts</code> sshd mengizinkan bind non-localhost.)</p>
</div>
<div class="card"><h2>3. Pakai CLI Node.js (pingy.js) di Termux / mesin remote</h2>
<pre>pkg install -y nodejs openssh
# TUNNEL_PUBLIC_HOST = IP/domain host ini (server default CLI)
export TUNNEL_PUBLIC_HOST=&lt;HOST-INI&gt;
export TUNNEL_SSH_PORT=22     # 2222 bila lewat mapping Docker host
node pingy.js termux              # expose 127.0.0.1:8022 ke host ini + auto-reconnect
node pingy.js expose 8080 --mode http --reconnect
node pingy.js --serve --listen 0.0.0.0:5056   # Web UI/API di host ini</pre>
</div>
<div class="card"><h2>4. REST API Web Server</h2>
<table>
<tr><th>Endpoint</th><th>Keterangan</th></tr>
<tr><td><code>GET ./healthz</code></td><td>Status proses, host publik &amp; bind host ini (publik)</td></tr>
<tr><td><code>GET ./api/settings</code></td><td>Host publik efektif (runtime settings / env / bawaan) — tanpa restart container</td></tr>
<tr><td><code>PUT ./api/settings</code></td><td>Ganti host publik (JSON: <code>{publicHost}</code>); tersimpan di data dir, langsung berlaku, cukup restart node bila perlu</td></tr>
<tr><td><code>GET ./api/tunnels</code></td><td>Daftar semua tunnel host ini</td></tr>
<tr><td><code>POST ./api/tunnels</code></td><td>Buat + jalankan tunnel baru (JSON: <code>name, mode, host, localPort, server, remotePort, sshUser, reconnect, autoStart</code>; field lama <code>sshPort/authToken</code> diterima tapi tidak dipakai mode serve)</td></tr>
<tr><td><code>POST ./api/tunnels/:id/start|stop|restart</code></td><td>Kontrol tunnel</td></tr>
<tr><td><code>DELETE ./api/tunnels/:id</code></td><td>Hentikan &amp; hapus tunnel</td></tr>
<tr><td><code>GET ./api/tunnels/:id/logs</code></td><td>Log tunnel</td></tr>
</table>
<p style="margin-top:10px"><a href="./">← Kembali ke Dashboard</a></p>
</div>
</main></body></html>`;

const INDEX_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Host Tunnel — Pengganti Pinggy</title><style>${BASE_STYLE}</style></head>
<body>
<header>
  <div class="row" style="justify-content:space-between;max-width:960px;margin:0 auto">
    <div>
      <h1>Host Tunnel</h1>
      <p>Expose TCP, HTTP, atau TLS langsung dari host ini — pengganti Pinggy (tanpa <code>a.pinggy.io</code>), logika tunnel sama seperti Pinggy. <span id="who"></span></p>
    </div>
    <div class="row">
      <a class="btn sec sm" href="./help" style="background:#334155;color:#fff">Panduan</a>
      <form method="post" action="./logout" style="margin:0"><button type="submit" class="sm" style="background:#1d4ed8">Logout</button></form>
    </div>
  </div>
</header>
<main>
  <div class="card">
    <h2>Buat / Jalankan Tunnel Baru</h2>
    <div class="presets">
      <button type="button" class="sec sm" onclick="preset('termux')">Preset: Termux SSH (:8022)</button>
      <button type="button" class="sec sm" onclick="preset('ssh')">Preset: Server SSH (:22)</button>
      <button type="button" class="sec sm" onclick="preset('web')">Preset: Web Lokal (:8080)</button>
      <button type="button" class="sec sm" onclick="preset('sys')">Preset: System Server (:8000)</button>
    </div>
    <form id="createForm">
      <div class="grid">
        <div><label>Nama Tunnel</label><input id="fName" placeholder="termux-ssh" value="termux-ssh"></div>
        <div><label>Mode</label><select id="fMode"><option value="tcp">TCP (SSH / Termux / DB)</option><option value="http">HTTP / HTTPS (Web)</option><option value="tls">TLS Passthrough</option></select></div>
        <div><label>Host Lokal</label><input id="fHost" value="127.0.0.1" required></div>
        <div><label>Port Lokal</label><input id="fPort" type="number" min="1" max="65535" value="8022" required></div>
        <div><label>Host Publik (host ini)</label><input id="fServer" required></div>
        <div><label>Port Publik (0/kosong = acak)</label><input id="fRemotePort" type="number" min="0" max="65535" value="0"></div>
        <div><label>User SSH host ini (CLI Termux saja)</label><input id="fSshUser" value="root"></div>
      </div>
      <div class="row" style="justify-content:space-between;margin-top:10px">
        <div class="row">
          <label class="chk"><input id="fReconnect" type="checkbox" checked> Auto-reconnect</label>
          <label class="chk"><input id="fAutoStart" type="checkbox"> Auto-start saat server boot</label>
        </div>
        <button type="submit">Buat &amp; Jalankan Tunnel</button>
      </div>
      <div id="formErr" style="color:#b91c1c;font-size:13px;margin-top:8px"></div>
    </form>
  </div>

  <div class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:8px">
      <h2 style="margin:0">Tunnel Aktif &amp; Tersimpan</h2>
      <button type="button" class="sec sm" onclick="loadTunnels()">Refresh</button>
    </div>
    <div id="tunnelsList"><p class="muted">Memuat...</p></div>
  </div>

  <div class="card" id="logCard" style="display:none">
    <div class="row" style="justify-content:space-between">
      <h2 style="margin:0" id="logTitle">Log Tunnel</h2>
      <div class="row">
        <button type="button" class="sec sm" onclick="refreshLog()">Refresh Log</button>
        <button type="button" class="sec sm" onclick="closeLog()">Tutup</button>
      </div>
    </div>
    <pre id="logOut"></pre>
  </div>

  <div class="card">
    <h2>Generator Perintah Expose Termux (One-Liner)</h2>
    <p class="muted" style="margin:0 0 8px">Salin &amp; jalankan langsung di HP Android (Termux) untuk tunnel SSH/web HP kamu ke host ini (bukan Pinggy):</p>
    <div class="grid">
      <div><label>Mode</label><select id="gMode" onchange="updateGen()"><option value="tcp">TCP (SSH Termux)</option><option value="http">HTTP (Web Termux)</option><option value="tls">TLS</option></select></div>
      <div><label>Port Termux</label><input id="gPort" type="number" value="8022" oninput="updateGen()"></div>
      <div><label>Host Ini (IP/domain)</label><input id="gServer" oninput="updateGen()"></div>
      <div><label>Port SSH Host Ini</label><input id="gSshPort" type="number" min="1" max="65535" value="22" oninput="updateGen()"></div>
      <div><label>User SSH Host Ini</label><input id="gSshUser" value="root" oninput="updateGen()"></div>
      <div><label>User SSH Termux (untuk contoh konek)</label><input id="gUser" value="u0_a123" oninput="updateGen()"></div>
    </div>
    <label class="chk"><input id="gLoop" type="checkbox" checked onchange="updateGen()"> Loop auto-reconnect di Termux</label>
    <div style="margin-top:8px" class="row"><button type="button" class="sec sm" onclick="copyText(document.getElementById('genCmd').textContent, this)">Salin Perintah Termux</button></div>
    <pre id="genCmd"></pre>
  </div>

  <div class="card">
    <h2>Host Publik (tanpa restart container)</h2>
    <p class="muted" style="margin:0 0 8px">Host pada URL tunnel. Perubahan tersimpan di server dan langsung berlaku — cukup restart node ini bila perlu, <b>tanpa restart container</b>. Bawaan: <code>systemsrv-j6yixq6f.manus.space</code>.</p>
    <form id="settingsForm">
      <div class="grid">
        <div><label>Host Publik / IP</label><input id="sPublicHost" required placeholder="systemsrv-j6yixq6f.manus.space"></div>
      </div>
      <div class="row" style="margin-top:10px"><button type="submit">Simpan Host Publik</button></div>
      <div id="settingsErr" style="color:#b91c1c;font-size:13px;margin-top:8px"></div>
      <div id="settingsOk" style="color:#166534;font-size:13px;margin-top:8px"></div>
    </form>
  </div>

  <div class="card">
    <h2>Info Sistem</h2>
    <pre id="sysinfo" style="max-height:160px">Memuat...</pre>
  </div>
</main>
<script>
const BASE = location.pathname.endsWith('/') ? location.pathname : location.pathname + '/';
let activeLogId = '';

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function copyText(txt, btn) {
  navigator.clipboard.writeText(txt).then(() => {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = 'Tersalin!';
    setTimeout(() => { btn.textContent = old; }, 1200);
  }).catch(() => {});
}

function preset(p) {
  const m = {
    termux: ['termux-ssh', 'tcp', '127.0.0.1', 8022],
    ssh: ['server-ssh', 'tcp', '127.0.0.1', 22],
    web: ['local-web', 'http', '127.0.0.1', 8080],
    sys: ['system-server', 'http', '127.0.0.1', 8000],
  }[p];
  if (!m) return;
  document.getElementById('fName').value = m[0];
  document.getElementById('fMode').value = m[1];
  document.getElementById('fHost').value = m[2];
  document.getElementById('fPort').value = m[3];
}

function updateGen() {
  const mode = document.getElementById('gMode').value;
  const port = Number(document.getElementById('gPort').value) || 8022;
  const server = (document.getElementById('gServer').value || '<HOST_INI>').trim();
  const sshPort = Number(document.getElementById('gSshPort').value) || 22;
  const sshUser = (document.getElementById('gSshUser').value || 'root').trim();
  const user = (document.getElementById('gUser').value || 'u0_a123').trim();
  const loop = document.getElementById('gLoop').checked;
  const sshCmd = 'ssh -p ' + sshPort + ' -v -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:' + port + ' ' + sshUser + '@' + server;
  const lines = [];
  if (mode === 'tcp' && port === 8022) {
    lines.push('# 1) Setup SSH di Termux (sekali saja):');
    lines.push('pkg install -y openssh && passwd && sshd && whoami');
    lines.push('');
  }
  lines.push('# 2) Jalankan tunnel ke host ini di Termux (cari "Allocated port ..." di output):');
  if (loop) {
    lines.push('while true; do ' + sshCmd + '; sleep 3; done');
  } else {
    lines.push(sshCmd);
  }
  if (mode === 'tcp') {
    lines.push('');
    lines.push('# 3) Konek dari komputer ke host ini pada port teralokasi (Allocated port):');
    lines.push('ssh -p <PORT_TERALOKASI> ' + user + '@' + server);
  }
  document.getElementById('genCmd').textContent = lines.join('\\n');
}

async function api(path, opts) {
  const r = await fetch(BASE + path, Object.assign({ headers: {'Content-Type': 'application/json'} }, opts || {}));
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
  return data;
}

async function loadTunnels() {
  const el = document.getElementById('tunnelsList');
  try {
    const data = await api('api/tunnels');
    const items = data.tunnels || [];
    if (items.length === 0) {
      el.innerHTML = '<p class="muted">Belum ada tunnel. Klik preset atau isi form di atas untuk membuat tunnel di host ini.</p>';
      return;
    }
    el.innerHTML = items.map((t) => {
      const urlsHtml = (t.urls || []).map((u) =>
        '<div class="tunnel-url"><b>Public (host ini):</b> <code>' + esc(u) + '</code> ' +
        '<button type="button" class="sec sm" onclick="copyText(' + JSON.stringify(u) + ', this)">Salin</button></div>'
      ).join('');
      const hintHtml = (t.connectHint && t.mode === 'tcp')
        ? '<div class="tunnel-url" style="background:#eff6ff;border-color:#bfdbfe"><b>Konek SSH:</b> <code>' + esc(t.connectHint) + '</code> ' +
          '<button type="button" class="sec sm" onclick="copyText(' + JSON.stringify(t.connectHint) + ', this)">Salin</button></div>'
        : '';
      const errHtml = t.lastError ? '<div style="color:#b91c1c;font-size:12px;margin-top:6px">' + esc(t.lastError) + '</div>' : '';
      return '<div class="tunnel">' +
        '<div class="row" style="justify-content:space-between">' +
          '<div><b>' + esc(t.name) + '</b> <span class="badge st-' + esc(t.status) + '">' + esc(t.status) + '</span> ' +
          '<span class="muted">' + esc(t.mode.toUpperCase()) + ' &rarr; ' + esc(t.host) + ':' + esc(t.localPort) + '</span></div>' +
          '<div class="row">' +
            (t.status === 'stopped' || t.status === 'error'
              ? '<button type="button" class="sm" onclick="act(\\'' + esc(t.id) + '\\', \\'start\\')">Start</button>'
              : '<button type="button" class="sec sm" onclick="act(\\'' + esc(t.id) + '\\', \\'stop\\')">Stop</button>') +
            '<button type="button" class="sec sm" onclick="act(\\'' + esc(t.id) + '\\', \\'restart\\')">Restart</button>' +
            '<button type="button" class="sec sm" onclick="openLog(\\'' + esc(t.id) + '\\', ' + JSON.stringify(t.name) + ')">Log</button>' +
            '<button type="button" class="danger sm" onclick="delTunnel(\\'' + esc(t.id) + '\\')">Hapus</button>' +
          '</div>' +
        '</div>' +
        '<div class="muted" style="margin-top:4px">PID: ' + esc(t.pid || '-') + ' &middot; Publik: ' + esc(t.server) + ':' + esc(t.allocatedPort || t.remotePort || '-') +
          ' &middot; Bind: ' + esc(t.bindHost || '-') +
          (t.autoStart ? ' &middot; Auto-start' : '') + '</div>' +
        urlsHtml + hintHtml + errHtml +
      '</div>';
    }).join('');
  } catch (e) {
    el.innerHTML = '<p style="color:#b91c1c">Gagal memuat: ' + esc(e.message) + '</p>';
  }
}

async function act(id, action) {
  try { await api('api/tunnels/' + id + '/' + action, { method: 'POST', body: '{}' }); loadTunnels(); if (activeLogId === id) refreshLog(); }
  catch (e) { alert(e.message); }
}

async function delTunnel(id) {
  if (!confirm('Hentikan dan hapus tunnel ini?')) return;
  try { await api('api/tunnels/' + id, { method: 'DELETE' }); if (activeLogId === id) closeLog(); loadTunnels(); }
  catch (e) { alert(e.message); }
}

async function openLog(id, name) {
  activeLogId = id;
  document.getElementById('logCard').style.display = 'block';
  document.getElementById('logTitle').textContent = 'Log Tunnel: ' + name;
  refreshLog();
}

function closeLog() {
  activeLogId = '';
  document.getElementById('logCard').style.display = 'none';
}

async function refreshLog() {
  if (!activeLogId) return;
  try {
    const data = await api('api/tunnels/' + activeLogId + '/logs?lines=120');
    document.getElementById('logOut').textContent = (data.logs || []).join('\\n') || '(belum ada log)';
  } catch (e) {
    document.getElementById('logOut').textContent = 'Error: ' + e.message;
  }
}

document.getElementById('createForm').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('formErr');
  errEl.textContent = '';
  try {
    await api('api/tunnels', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('fName').value.trim(),
        mode: document.getElementById('fMode').value,
        host: document.getElementById('fHost').value.trim(),
        localPort: Number(document.getElementById('fPort').value),
        server: document.getElementById('fServer').value.trim(),
        remotePort: Number(document.getElementById('fRemotePort').value) || 0,
        sshUser: document.getElementById('fSshUser').value.trim() || 'root',
        reconnect: document.getElementById('fReconnect').checked,
        autoStart: document.getElementById('fAutoStart').checked,
      }),
    });
    loadTunnels();
  } catch (err) {
    errEl.textContent = err.message;
  }
};

function loadHealth() {
  fetch(BASE + 'healthz').then(r => r.json()).then(j => {
    document.getElementById('who').textContent = 'Host: ' + j.hostname + ' · v' + j.version;
    const fServer = document.getElementById('fServer');
    if (fServer && !fServer.value) fServer.value = j.publicHost || j.hostname || '';
    const gServer = document.getElementById('gServer');
    if (gServer && !gServer.value) gServer.value = j.publicHost || '';
    const sHost = document.getElementById('sPublicHost');
    if (sHost && document.activeElement !== sHost) sHost.value = j.publicHost || '';
    updateGen();
    const up = j.uptime || 0;
    const fmt = (s) => Math.floor(s/3600) + 'j ' + Math.floor(s%3600/60) + 'm ' + (s%60) + 'd';
    document.getElementById('sysinfo').textContent = [
      'Host      : ' + j.hostname,
      'Platform  : ' + j.platform + '/' + j.arch + ' · Node ' + j.node + ' · host-tunnel v' + j.version,
      'Via       : ' + (j.via || 'host') + ' (langsung host ini, tanpa Pinggy)',
      'Publik    : ' + (j.publicHost || '-') + ' · Bind ' + (j.bindHost || '-'),
      'SSH Bin   : ' + (j.sshBinary || 'tidak ada (hanya perlu untuk CLI Termux: pkg install openssh)'),
      'Data Dir  : ' + (j.dataDir || '-'),
      'Uptime    : ' + fmt(up) + ' · PID ' + j.pid,
      'Tunnel    : ' + (j.tunnelCount || 0) + ' tersimpan',
      'Memori    : RSS ' + (j.memory ? j.memory.rssMB : '-') + ' MB · Heap ' + (j.memory ? j.memory.heapUsedMB : '-') + ' MB',
    ].join('\\n');
  }).catch(() => {});
}

document.getElementById('settingsForm').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('settingsErr');
  const okEl = document.getElementById('settingsOk');
  errEl.textContent = ''; okEl.textContent = '';
  try {
    const data = await api('api/settings', {
      method: 'PUT',
      body: JSON.stringify({ publicHost: document.getElementById('sPublicHost').value.trim() }),
    });
    okEl.textContent = 'Host publik disimpan: ' + (data.settings ? data.settings.publicHost : '-');
    loadHealth();
    loadTunnels();
  } catch (err) {
    errEl.textContent = err.message;
  }
};

updateGen();
loadHealth();
loadTunnels();
setInterval(() => { loadTunnels(); if (activeLogId) refreshLog(); }, 4000);
</script>
</body></html>`;

/* ---------------- HTTP Server ---------------- */
function parseListen(s, defPort = 5056) {
  if (!s) return { host: process.env.PINGY_HOST || '0.0.0.0', port: defPort };
  const idx = s.lastIndexOf(':');
  if (idx > 0 && !s.startsWith('[')) {
    const h = s.slice(0, idx);
    const p = toPort(s.slice(idx + 1));
    if (p) return { host: h || '0.0.0.0', port: p };
  }
  const p = toPort(s);
  if (p) return { host: '0.0.0.0', port: p };
  return { host: s, port: defPort };
}

async function serve(opts) {
  const token = process.env.TUNNEL_TOKEN || process.env.PINGY_TOKEN || '';
  const dataDir = resolveDataDir();
  const manager = new TunnelManager(dataDir);
  manager.load();
  manager.loadSettings();
  manager.startAutoTunnels();

  const attempts = new Map(); // ip -> { count, resetAt }
  const { host, port } = parseListen(opts.listen, toPort(process.env.PINGY_PORT) || toPort(process.env.PORT) || 5056);

  function send(res, status, body, ct = 'application/json', extraHeaders = {}) {
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': ct.includes('charset') ? ct : `${ct}; charset=utf-8`,
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(payload);
  }

  function redirect(res, loc, cookie) {
    const headers = { Location: loc, 'Cache-Control': 'no-store' };
    if (cookie) headers['Set-Cookie'] = cookie;
    res.writeHead(302, headers);
    res.end();
  }

  function sessionCookie(req, val, maxAge = 604800) {
    const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    const sec = proto === 'https' ? '; Secure' : '';
    return `pingy_session=${encodeURIComponent(val)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${sec}`;
  }

  function authed(req) {
    if (!token) return process.env.ALLOW_NO_AUTH === '1';
    const hdr = String(req.headers['x-tunnel-token'] || req.headers['x-pingy-token'] || '');
    if (hdr && safeEqual(hdr, token)) return true;
    const auth = String(req.headers.authorization || '');
    if (/^bearer\s+/i.test(auth)) {
      const b = auth.replace(/^bearer\s+/i, '').trim();
      if (b && safeEqual(b, token)) return true;
    }
    const c = parseCookies(req).pingy_session;
    if (c && safeEqual(c, sessionValue(token))) return true;
    return false;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const p = u.pathname;

      if (req.method === 'GET' && p === '/healthz') {
        const base = {
          ok: true,
          name: 'host-tunnel',
          version: VERSION,
          uptime: Math.round(process.uptime()),
        };
        if (!authed(req)) return send(res, 200, base);
        return send(res, 200, {
          ...base,
          via: 'host',
          previouslyPinggy: true,
          publicHost: manager.effectivePublicHost(),
          settingsPublicHost: manager.settingsPublicHost || null,
          envPublicHost: ENV_PUBLIC_HOST || null,
          bindHost: BIND_HOST,
          hostname: os.hostname(),
          platform: process.platform,
          arch: os.arch(),
          node: process.version,
          pid: process.pid,
          sshBinary: SSH_BIN,
          dataDir,
          tunnelCount: manager.tunnels.size,
          startedAt: STARTED_AT,
          memory: {
            rssMB: Math.round(process.memoryUsage().rss / 1048576),
            heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1048576),
            heapTotalMB: Math.round(process.memoryUsage().heapTotal / 1048576),
          },
        });
      }

      if (req.method === 'GET' && p === '/help') {
        return send(res, 200, HELP_PAGE, 'text/html');
      }

      if (p === '/login') {
        if (req.method === 'GET') {
          if (authed(req)) return redirect(res, './');
          return send(res, 200, loginPage(), 'text/html');
        }
        if (req.method === 'POST') {
          const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
          const now = Date.now();
          if (attempts.size > 100) {
            for (const [k, v] of attempts) {
              if (!v || v.resetAt < now) attempts.delete(k);
            }
          }
          let st = attempts.get(ip);
          if (!st || st.resetAt < now) { st = { count: 0, resetAt: now + 60000 }; attempts.set(ip, st); }
          if (st.count >= 10) return send(res, 429, loginPage('Terlalu banyak percobaan. Tunggu 1 menit.'), 'text/html');
          const raw = await readBody(req, 4096);
          const pw = new URLSearchParams(raw).get('password') || '';
          if (token && safeEqual(pw, token)) {
            attempts.delete(ip);
            return redirect(res, './', sessionCookie(req, sessionValue(token)));
          }
          st.count += 1;
          return send(res, 401, loginPage('Password / PINGY_TOKEN salah.'), 'text/html');
        }
      }

      if (req.method === 'POST' && p === '/logout') {
        return redirect(res, './login', sessionCookie(req, '', 0));
      }

      if (req.method === 'GET' && p === '/') {
        if (!authed(req)) return redirect(res, './login');
        return send(res, 200, INDEX_PAGE, 'text/html');
      }

      if (p.startsWith('/api/')) {
        if (!authed(req)) {
          return send(res, 401, { error: 'login required — buka /login atau kirim header x-tunnel-token (x-pingy-token lama masih diterima)' });
        }

        if (p === '/api/settings') {
          if (req.method === 'GET') {
            return send(res, 200, { settings: manager.settingsView(), sshBinary: SSH_BIN });
          }
          if (req.method === 'PUT' || req.method === 'POST' || req.method === 'PATCH') {
            const raw = await readBody(req);
            const body = raw ? JSON.parse(raw) : {};
            const settings = manager.setPublicHost(body.publicHost);
            return send(res, 200, { settings });
          }
        }

        if (req.method === 'GET' && p === '/api/tunnels') {
          return send(res, 200, { via: 'host', publicHost: manager.effectivePublicHost(), bindHost: BIND_HOST, sshBinary: SSH_BIN, tunnels: manager.list() });
        }

        if (req.method === 'POST' && p === '/api/tunnels') {
          const raw = await readBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const created = manager.create(body, body.start !== false);
          return send(res, 201, { tunnel: created });
        }

        const mLogs = /^\/api\/tunnels\/([a-z0-9_-]+)\/logs$/.exec(p);
        if (req.method === 'GET' && mLogs) {
          const logs = manager.getLogs(mLogs[1], u.searchParams.get('lines') || 100);
          if (!logs) return send(res, 404, { error: 'tunnel tidak ditemukan' });
          return send(res, 200, { id: mLogs[1], logs });
        }

        const mAct = /^\/api\/tunnels\/([a-z0-9_-]+)\/(start|stop|restart)$/.exec(p);
        if (req.method === 'POST' && mAct) {
          const t = manager[mAct[2]](mAct[1]);
          return send(res, 200, { tunnel: t });
        }

        const mItem = /^\/api\/tunnels\/([a-z0-9_-]+)$/.exec(p);
        if (mItem) {
          if (req.method === 'PUT' || req.method === 'PATCH') {
            const raw = await readBody(req);
            const body = raw ? JSON.parse(raw) : {};
            return send(res, 200, { tunnel: manager.update(mItem[1], body) });
          }
          if (req.method === 'DELETE') {
            manager.remove(mItem[1]);
            return send(res, 200, { ok: true });
          }
        }
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 400, { error: err && err.message ? err.message : 'bad request' });
    }
  });

  const shutdown = () => {
    manager.stopAll();
    try { server.close(); } catch {}
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log(`Host Tunnel ${VERSION} listening on http://${host}:${port} (via host ini, publik=${DEFAULT_SERVER}, bind=${BIND_HOST}, data=${dataDir})`);
}

/* ---------------- CLI Expose / Termux ---------------- */
function runCliExpose(cfg) {
  if (!SSH_BIN) {
    console.error('ERROR: binary ssh tidak ditemukan. Di Termux jalankan: pkg install openssh');
    return Promise.resolve(1);
  }
  let stopping = false;
  let activeChild = null;
  let retries = 0;

  process.on('SIGINT', () => {
    stopping = true;
    console.log('\n[host-tunnel] Menghentikan tunnel...');
    if (activeChild) try { activeChild.kill('SIGTERM'); } catch {}
    setTimeout(() => process.exit(0), 300).unref();
  });
  process.on('SIGTERM', () => {
    stopping = true;
    if (activeChild) try { activeChild.kill('SIGTERM'); } catch {}
    setTimeout(() => process.exit(0), 300).unref();
  });

  return new Promise((resolve) => {
    const launch = () => {
      const args = buildSshArgs(cfg);
      console.log(`[host-tunnel] Expose ${cfg.host}:${cfg.localPort} (${cfg.mode.toUpperCase()}) -> ${cfg.server}:${cfg.sshPort} (host ini)`);
      console.log(`[host-tunnel] Command: ${formatDisplayCommand(cfg)}`);
      const child = spawn(SSH_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      activeChild = child;
      let printedHint = false;

      const onData = (chunk) => {
        const text = stripAnsi(chunk.toString('utf8'));
        process.stdout.write(text);
        if (!printedHint) {
          const allocated = parseAllocatedPort(text);
          const urls = allocated
            ? buildTunnelUrls(cfg, allocated)
            : (cfg.remotePort ? buildTunnelUrls(cfg, cfg.remotePort) : parseTunnelUrls(text, cfg.mode));
          if (urls.length > 0) {
            printedHint = true;
            retries = 0;
            const hint = buildConnectHint(urls, cfg.mode);
            console.log(`\n[host-tunnel] TUNNEL AKTIF: ${urls.join(' | ')}`);
            if (cfg.mode === 'tcp' && hint) {
              console.log(`[host-tunnel] Contoh konek: ${hint}\n`);
            }
          }
        }
      };

      child.stdout.on('data', onData);
      child.stderr.on('data', onData);

      child.on('error', (err) => {
        console.error(`[host-tunnel] SSH error: ${err.message}`);
      });

      child.on('close', (code) => {
        activeChild = null;
        if (stopping || !cfg.reconnect) return resolve(code || 0);
        retries += 1;
        const waitSec = Math.min(60, Math.max(3, retries * 5));
        console.log(`[host-tunnel] Tunnel terputus (code=${code}), reconnect #${retries} dalam ${waitSec}d...`);
        setTimeout(() => { if (!stopping) launch(); }, waitSec * 1000);
      });
    };

    launch();
  });
}

/* ---------------- Arg Parser ---------------- */
const HELP = `Host Tunnel v${VERSION} — Pengganti Pinggy di host ini (Termux SSH / TCP / HTTP / TLS)

Pemakaian:
  node pingy.js termux [port]                  Shortcut tunnel Termux SSH ke host ini (default port 8022, TCP + auto-reconnect)
  node pingy.js expose <port> [opsi]           Tunnel port lokal lewat ssh -R ke sshd host ini
  node pingy.js --serve --listen HOST:PORT     Jalankan Web UI + REST API di host ini (default 0.0.0.0:5056)

Opsi expose:
  --host HOST          Host lokal (default 127.0.0.1)
  --mode MODE          tcp | http | tls (default tcp)
  --server HOST        Host ini / IP publik host ini (default TUNNEL_PUBLIC_HOST, terakhir systemsrv-j6yixq6f.manus.space)
  --ssh-port PORT      Port SSH sshd host ini (default 22, atau 2222 via mapping Docker host)
  --remote-port PORT   Port publik yang diminta di host ini (default 0 = acak dari sshd)
  --ssh-user USER      User sshd host ini (default root)
  --token TOKEN        Diterima untuk kompatibilitas lama, tidak dipakai lagi
  --reconnect          Auto-reconnect saat tunnel putus

Env:
  TUNNEL_PUBLIC_HOST      Host publik tunnel: IP/domain host ini (mode serve & CLI; default bawaan systemsrv-j6yixq6f.manus.space. Bisa juga diganti runtime via PUT /api/settings — tersimpan di data dir, cukup restart node, tanpa restart container)
  TUNNEL_BIND_HOST        Interface listen port publik mode serve (default 0.0.0.0)
  TUNNEL_SSH_PORT         Port sshd host ini untuk CLI (default 22)
  TUNNEL_SSH_USER         User sshd host ini untuk CLI (default root)
  PINGY_PORT              Port Web UI (default 5056)
  PINGY_TOKEN             Password login Web UI / API header x-tunnel-token (x-pingy-token lama diterima)
  PINGY_DATA_DIR          Folder simpan konfigurasi tunnel (default /data/pingy)
  TUNNEL_AUTO_EXPOSE_PORT Auto-expose port ini saat server start (mis. 8022; nama lama PINGY_AUTO_EXPOSE_* diterima)
`;

function parseArgs(argv) {
  const o = {
    cmd: '',
    positional: [],
    serve: false,
    listen: null,
    host: '127.0.0.1',
    mode: 'tcp',
    server: DEFAULT_SERVER,
    sshPort: DEFAULT_SSH_PORT,
    sshUser: DEFAULT_SSH_USER,
    remotePort: 0,
    authToken: '',
    reconnect: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const nxt = () => argv[++i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--serve') o.serve = true;
    else if (a === '--reconnect') o.reconnect = true;
    else if (a === '--listen') o.listen = nxt();
    else if (a === '--host') o.host = nxt();
    else if (a === '--mode') o.mode = nxt();
    else if (a === '--server') o.server = nxt();
    else if (a === '--ssh-port') o.sshPort = nxt();
    else if (a === '--ssh-user' || a === '--user') o.sshUser = nxt();
    else if (a === '--remote-port' || a === '--public-port') o.remotePort = nxt();
    else if (a === '--token') o.authToken = nxt();
    else if (a.startsWith('--')) throw new Error('opsi tidak dikenal: ' + a);
    else if (!o.cmd && (a === 'termux' || a === 'expose')) o.cmd = a;
    else o.positional.push(a);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    console.log(HELP);
    return 0;
  }
  if (o.serve) {
    await serve(o);
    await new Promise(() => {});
    return 0;
  }
  if (o.cmd === 'termux') {
    const port = toPort(o.positional[0]) || DEFAULT_TERMUX_PORT;
    const cfg = validateTunnelInput({
      name: `termux-${port}`,
      mode: 'tcp',
      host: o.host,
      localPort: port,
      server: o.server,
      sshPort: o.sshPort,
      sshUser: o.sshUser,
      remotePort: o.remotePort,
      reconnect: true,
    });
    return runCliExpose(cfg);
  }
  if (o.cmd === 'expose') {
    const port = toPort(o.positional[0]);
    if (!port) {
      console.error('Error: sebutkan port lokal, contoh: node pingy.js expose 8022 --mode tcp --reconnect');
      return 2;
    }
    const cfg = validateTunnelInput({
      name: `cli-${o.mode}-${port}`,
      mode: o.mode,
      host: o.host,
      localPort: port,
      server: o.server,
      sshPort: o.sshPort,
      sshUser: o.sshUser,
      remotePort: o.remotePort,
      reconnect: o.reconnect,
    });
    return runCliExpose(cfg);
  }
  console.error(HELP);
  return 2;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code ?? 0))
    .catch((err) => {
      console.error('Error: ' + err.message);
      process.exit(2);
    });
}

module.exports = {
  TunnelManager, validateTunnelInput, buildSshArgs, parseTunnelUrls,
  parseAllocatedPort, buildTunnelUrls, buildConnectHint,
  isPinggyServer, isLoopbackHost, resolvePublicHost,
  DEFAULT_SERVER, DEFAULT_PUBLIC_HOST, ENV_PUBLIC_HOST, BIND_HOST,
};
