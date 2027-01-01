#!/usr/bin/env node
'use strict';

/* ============================================================================
 * Node SSH Pinggy — Tunnel Manager & CLI (zero dependencies, Node >= 18)
 *
 * Expose layanan lokal (mis. Termux SSH :8022, OpenSSH :22, HTTP :8080) lewat
 * reverse SSH tunnel Pinggy (a.pinggy.io / free.pinggy.io).
 *
 * Mode pakai:
 *   1) Web UI + API (untuk system-server / akses browser):
 *      node pingy.js --serve --listen 0.0.0.0:5056
 *
 *   2) CLI langsung (mis. di Termux / terminal):
 *      node pingy.js termux [port]
 *      node pingy.js expose <port> [--host 127.0.0.1] [--mode tcp|http|tls]
 *                                  [--server a.pinggy.io] [--ssh-port 443]
 *                                  [--token TOKEN] [--reconnect]
 * ============================================================================ */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { URL } = require('url');

const VERSION = '2.0.0';
const STARTED_AT = new Date().toISOString();
const DEFAULT_SERVER = process.env.PINGY_SERVER || 'a.pinggy.io';
const DEFAULT_SSH_PORT = toPort(process.env.PINGY_SSH_PORT) || 443;
const DEFAULT_TERMUX_PORT = 8022;
const MAX_LOGS_PER_TUNNEL = 200;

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

  const server = String(raw.server || (existing ? existing.server : DEFAULT_SERVER)).trim();
  if (!server || server.startsWith('-') || !SERVER_RE.test(server)) {
    throw new Error('server Pinggy tidak valid');
  }

  const sshPort = toPort(raw.sshPort != null ? raw.sshPort : (existing ? existing.sshPort : DEFAULT_SSH_PORT));
  if (!sshPort) throw new Error('port SSH Pinggy harus 1-65535');

  let authToken = existing ? (existing.authToken || '') : '';
  if (Object.prototype.hasOwnProperty.call(raw, 'authToken')) {
    const t = String(raw.authToken || '').trim();
    if (t && !AUTH_TOKEN_RE.test(t)) {
      throw new Error('token Pinggy hanya boleh berisi huruf, angka, titik, _, atau -');
    }
    authToken = t;
  }

  const reconnect = raw.reconnect != null ? Boolean(raw.reconnect) : (existing ? Boolean(existing.reconnect) : true);
  const autoStart = raw.autoStart != null ? Boolean(raw.autoStart) : (existing ? Boolean(existing.autoStart) : false);
  const name = (nameRaw || `${mode}-${localPort}`).slice(0, 60);

  return { name, mode, host, localPort, server, sshPort, authToken, reconnect, autoStart };
}

function buildSshUser(mode, authToken) {
  const parts = [];
  if (authToken) parts.push(authToken);
  if (mode === 'tcp' || mode === 'tls') parts.push(mode);
  return parts.join('+');
}

function buildSshArgs(cfg) {
  const user = buildSshUser(cfg.mode, cfg.authToken);
  const dest = user ? `${user}@${cfg.server}` : cfg.server;
  const forwardTarget = cfg.host.includes(':') ? `[${cfg.host}]:${cfg.localPort}` : `${cfg.host}:${cfg.localPort}`;
  return [
    '-p', String(cfg.sshPort),
    '-T',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    '-R', `0:${forwardTarget}`,
    dest,
  ];
}

function formatDisplayCommand(cfg) {
  const user = buildSshUser(cfg.mode, cfg.authToken ? '<TOKEN>' : '');
  const dest = user ? `${user}@${cfg.server}` : cfg.server;
  const target = cfg.host.includes(':') ? `[${cfg.host}]:${cfg.localPort}` : `${cfg.host}:${cfg.localPort}`;
  return `ssh -p ${cfg.sshPort} -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:${target} ${dest}`;
}

function parseTunnelUrls(text, mode) {
  const clean = stripAnsi(text);
  const found = new Set();
  let m;

  const tcpRe = /\b(tcp|tls):\/\/([a-zA-Z0-9.-]+):(\d{2,5})\b/gi;
  while ((m = tcpRe.exec(clean)) !== null) {
    found.add(`${m[1].toLowerCase()}://${m[2]}:${m[3]}`);
  }

  const httpRe = /\b(https?):\/\/([a-zA-Z0-9.-]+\.(?:pinggy\.(?:link|io)|free\.pinggy\.link)(?::\d{2,5})?)/gi;
  while ((m = httpRe.exec(clean)) !== null) {
    found.add(`${m[1].toLowerCase()}://${m[2]}`);
  }

  if (found.size === 0 && (mode === 'tcp' || mode === 'tls')) {
    const bareRe = /\b([a-zA-Z0-9-]+\.[a-zA-Z0-9.-]*pinggy\.(?:link|io)):(\d{2,5})\b/gi;
    while ((m = bareRe.exec(clean)) !== null) {
      found.add(`${mode}://${m[1]}:${m[2]}`);
    }
  }

  return [...found];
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
    this.tunnels = new Map(); // id -> entry
    this.shuttingDown = false;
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
    } catch {}
  }

  _makeEntry(id, cfg) {
    return {
      id,
      cfg,
      status: 'stopped', // stopped | connecting | running | reconnecting | error
      pid: null,
      child: null,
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
    return {
      id: entry.id,
      name: entry.cfg.name,
      mode: entry.cfg.mode,
      host: entry.cfg.host,
      localPort: entry.cfg.localPort,
      server: entry.cfg.server,
      sshPort: entry.cfg.sshPort,
      hasToken: Boolean(entry.cfg.authToken),
      reconnect: entry.cfg.reconnect,
      autoStart: entry.cfg.autoStart,
      status: entry.status,
      pid: entry.pid,
      urls: entry.urls,
      connectHint: entry.connectHint,
      sshCommand: formatDisplayCommand(entry.cfg),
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
    // Env auto-expose shortcut (mis. PINGY_AUTO_EXPOSE_PORT=8022)
    const envPort = toPort(process.env.PINGY_AUTO_EXPOSE_PORT);
    if (envPort) {
      const envMode = String(process.env.PINGY_AUTO_EXPOSE_MODE || 'tcp').toLowerCase();
      const envHost = process.env.PINGY_AUTO_EXPOSE_HOST || '127.0.0.1';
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
            server: DEFAULT_SERVER,
            sshPort: DEFAULT_SSH_PORT,
            authToken: process.env.PINGY_AUTH_TOKEN || '',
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
    if (!SSH_BIN) {
      entry.status = 'error';
      entry.lastError = 'binary ssh tidak ditemukan (pasang openssh-client / pkg install openssh)';
      pushLog(entry, `ERROR: ${entry.lastError}`);
      return this.publicView(entry);
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (entry.child) return this.publicView(entry);

    entry.wantRunning = true;
    this._spawnChild(entry);
    return this.publicView(entry);
  }

  _spawnChild(entry) {
    const args = buildSshArgs(entry.cfg);
    entry.status = 'connecting';
    entry.urls = [];
    entry.connectHint = '';
    entry.lastError = null;
    entry.startedAt = new Date().toISOString();
    pushLog(entry, `Menghubungkan: ${formatDisplayCommand(entry.cfg)}`);

    let child;
    try {
      child = spawn(SSH_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      entry.status = 'error';
      entry.lastError = err.message;
      pushLog(entry, `Gagal spawn ssh: ${err.message}`);
      return;
    }

    entry.child = child;
    entry.pid = child.pid || null;

    const handleChunk = (chunk) => {
      const text = stripAnsi(chunk.toString('utf8'));
      const lines = text.split('\n');
      for (const line of lines) {
        if (line.trim()) pushLog(entry, line);
      }
      const urls = parseTunnelUrls(text, entry.cfg.mode);
      if (urls.length > 0) {
        const merged = new Set([...entry.urls, ...urls]);
        entry.urls = [...merged];
        entry.connectHint = buildConnectHint(entry.urls, entry.cfg.mode);
        entry.status = 'running';
        entry.restarts = 0;
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.on('error', (err) => {
      if (entry.child !== child) return;
      entry.lastError = err.message;
      entry.status = 'error';
      pushLog(entry, `SSH error: ${err.message}`);
    });

    child.on('close', (code, signal) => {
      if (entry.child !== child) return;
      entry.child = null;
      entry.pid = null;
      const stoppedIntentionally = !entry.wantRunning || this.shuttingDown;
      if (stoppedIntentionally) {
        entry.status = 'stopped';
        entry.urls = [];
        entry.connectHint = '';
        pushLog(entry, `Tunnel dihentikan (code=${code}, signal=${signal || '-'})`);
        return;
      }
      entry.urls = [];
      entry.connectHint = '';
      entry.lastError = `SSH terputus (code=${code}, signal=${signal || '-'})`;
      pushLog(entry, entry.lastError);

      if (entry.cfg.reconnect) {
        entry.restarts += 1;
        const waitSec = Math.min(60, Math.max(3, entry.restarts * 5));
        entry.status = 'reconnecting';
        pushLog(entry, `Reconnect #${entry.restarts} dalam ${waitSec} detik ...`);
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = null;
          if (entry.wantRunning && !this.shuttingDown) this._spawnChild(entry);
        }, waitSec * 1000);
      } else {
        entry.wantRunning = false;
        entry.status = 'error';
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
    if (entry.child) {
      const child = entry.child;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (entry.child === child) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 2500).unref();
    } else {
      entry.status = 'stopped';
      entry.urls = [];
      entry.connectHint = '';
    }
    return this.publicView(entry);
  }

  restart(id) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    const oldChild = entry.child;
    entry.wantRunning = true;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (oldChild) {
      entry.child = null;
      entry.pid = null;
      try { oldChild.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { oldChild.kill('SIGKILL'); } catch {}
      }, 1500).unref();
    }
    setTimeout(() => {
      if (entry.wantRunning && !this.shuttingDown && !entry.child) {
        this._spawnChild(entry);
      }
    }, 350);
    return this.publicView(entry);
  }

  remove(id) {
    const entry = this.tunnels.get(id);
    if (!entry) throw new Error('tunnel tidak ditemukan');
    this.stop(id);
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
      if (entry.child) {
        try { entry.child.kill('SIGTERM'); } catch {}
      }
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
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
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
<title>Node SSH Pinggy — Login</title><style>${BASE_STYLE}main{max-width:420px;margin-top:40px}</style></head>
<body><main><div class="card"><h1>Node SSH Pinggy</h1>
<p class="muted">Masukkan <code>PINGY_TOKEN</code> / token server untuk mengelola SSH tunnel Pinggy.</p>
${msg ? `<p style="color:#b91c1c;font-weight:600">${escHtml(msg)}</p>` : ''}
<form method="post" action="./login">
<label>Password / PINGY_TOKEN</label><input type="password" name="password" required autofocus>
<div style="margin-top:12px"><button type="submit">Masuk</button> <a class="muted" style="margin-left:10px" href="./help">Panduan Termux</a></div>
</form></div></main></body></html>`;
}

const HELP_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Node SSH Pinggy — Panduan Termux</title><style>${BASE_STYLE}</style></head>
<body><header><h1>Node SSH Pinggy — Panduan Expose Termux</h1><p>Expose SSH Termux, web lokal, atau service TCP lewat reverse SSH Pinggy tanpa ngrok/binary tambahan.</p></header>
<main>
<div class="card"><h2>1. Expose Termux SSH (langsung pakai ssh)</h2>
<p class="muted">Di Termux HP Android:</p>
<pre>pkg update && pkg install -y openssh
passwd            # set password SSH Termux
sshd              # default listen di port 8022
whoami            # catat username Termux (mis. u0_a123)

# Jalankan tunnel Pinggy TCP untuk port 8022:
ssh -p 443 -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:8022 tcp@a.pinggy.io</pre>
<p class="muted" style="margin-top:8px">Pinggy akan menampilkan alamat seperti <code>tcp://rnxxx.a.free.pinggy.link:43210</code>. Dari laptop/PC cukup konek:</p>
<pre>ssh -p 43210 u0_a123@rnxxx.a.free.pinggy.link</pre>
</div>
<div class="card"><h2>2. Pakai CLI Node.js (pingy.js) di Termux / Server</h2>
<pre>pkg install -y nodejs openssh
node pingy.js termux              # auto expose 127.0.0.1:8022 + auto-reconnect
node pingy.js expose 8080 --mode http --reconnect
node pingy.js expose 22 --mode tcp --token TOKEN_PINGGY --reconnect
node pingy.js --serve --listen 0.0.0.0:5056</pre>
</div>
<div class="card"><h2>3. REST API Web Server</h2>
<table>
<tr><th>Endpoint</th><th>Keterangan</th></tr>
<tr><td><code>GET ./healthz</code></td><td>Status proses &amp; ketersediaan binary <code>ssh</code> (publik)</td></tr>
<tr><td><code>GET ./api/tunnels</code></td><td>Daftar semua tunnel SSH Pinggy</td></tr>
<tr><td><code>POST ./api/tunnels</code></td><td>Buat + jalankan tunnel baru (JSON: <code>name, mode, host, localPort, server, sshPort, authToken, reconnect, autoStart</code>)</td></tr>
<tr><td><code>POST ./api/tunnels/:id/start|stop|restart</code></td><td>Kontrol tunnel</td></tr>
<tr><td><code>DELETE ./api/tunnels/:id</code></td><td>Hentikan &amp; hapus tunnel</td></tr>
<tr><td><code>GET ./api/tunnels/:id/logs</code></td><td>Log tunnel (ANSI-cleaned)</td></tr>
</table>
<p style="margin-top:10px"><a href="./">← Kembali ke Dashboard</a></p>
</div>
</main></body></html>`;

const INDEX_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Node SSH Pinggy</title><style>${BASE_STYLE}</style></head>
<body>
<header>
  <div class="row" style="justify-content:space-between;max-width:960px;margin:0 auto">
    <div>
      <h1>Node SSH Pinggy</h1>
      <p>Expose SSH Termux, TCP, HTTP, atau TLS via SSH reverse tunnel Pinggy. <span id="who"></span></p>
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
        <div><label>Server Pinggy</label><input id="fServer" value="a.pinggy.io" required></div>
        <div><label>Port SSH Pinggy</label><input id="fSshPort" type="number" min="1" max="65535" value="443" required></div>
        <div><label>Token Pinggy (opsional)</label><input id="fToken" type="password" placeholder="Kosong = free tier"></div>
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
    <p class="muted" style="margin:0 0 8px">Salin &amp; jalankan langsung di HP Android (Termux) untuk expose SSH/web HP kamu ke internet lewat Pinggy:</p>
    <div class="grid">
      <div><label>Mode</label><select id="gMode" onchange="updateGen()"><option value="tcp">TCP (SSH Termux)</option><option value="http">HTTP (Web Termux)</option><option value="tls">TLS</option></select></div>
      <div><label>Port Termux</label><input id="gPort" type="number" value="8022" oninput="updateGen()"></div>
      <div><label>Server</label><input id="gServer" value="a.pinggy.io" oninput="updateGen()"></div>
      <div><label>User SSH Termux (untuk contoh konek)</label><input id="gUser" value="u0_a123" oninput="updateGen()"></div>
    </div>
    <label class="chk"><input id="gLoop" type="checkbox" checked onchange="updateGen()"> Loop auto-reconnect di Termux</label>
    <div style="margin-top:8px" class="row"><button type="button" class="sec sm" onclick="copyText(document.getElementById('genCmd').textContent, this)">Salin Perintah Termux</button></div>
    <pre id="genCmd"></pre>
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
  const server = (document.getElementById('gServer').value || 'a.pinggy.io').trim();
  const user = (document.getElementById('gUser').value || 'u0_a123').trim();
  const loop = document.getElementById('gLoop').checked;
  const dest = (mode === 'tcp' || mode === 'tls') ? (mode + '@' + server) : server;
  const sshCmd = 'ssh -p 443 -T -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 0:127.0.0.1:' + port + ' ' + dest;
  const lines = [];
  if (mode === 'tcp' && port === 8022) {
    lines.push('# 1) Setup SSH di Termux (sekali saja):');
    lines.push('pkg install -y openssh && passwd && sshd && whoami');
    lines.push('');
  }
  lines.push('# 2) Jalankan tunnel Pinggy di Termux:');
  if (loop) {
    lines.push('while true; do ' + sshCmd + '; sleep 3; done');
  } else {
    lines.push(sshCmd);
  }
  if (mode === 'tcp') {
    lines.push('');
    lines.push('# 3) Konek dari komputer (ganti HOST dan PORT dari output Pinggy):');
    lines.push('ssh -p <PORT_PINGGY> ' + user + '@<HOST_PINGGY>');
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
      el.innerHTML = '<p class="muted">Belum ada tunnel. Klik preset atau isi form di atas untuk membuat tunnel SSH Pinggy.</p>';
      return;
    }
    el.innerHTML = items.map((t) => {
      const urlsHtml = (t.urls || []).map((u) =>
        '<div class="tunnel-url"><b>Public:</b> <code>' + esc(u) + '</code> ' +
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
        '<div class="muted" style="margin-top:4px">PID: ' + esc(t.pid || '-') + ' &middot; Server: ' + esc(t.server) + ':' + esc(t.sshPort) +
          (t.hasToken ? ' &middot; Token aktif' : ' &middot; Free tier') +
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
        sshPort: Number(document.getElementById('fSshPort').value),
        authToken: document.getElementById('fToken').value.trim(),
        reconnect: document.getElementById('fReconnect').checked,
        autoStart: document.getElementById('fAutoStart').checked,
      }),
    });
    document.getElementById('fToken').value = '';
    loadTunnels();
  } catch (err) {
    errEl.textContent = err.message;
  }
};

function loadHealth() {
  fetch(BASE + 'healthz').then(r => r.json()).then(j => {
    document.getElementById('who').textContent = 'Host: ' + j.hostname + ' · v' + j.version;
    const up = j.uptime || 0;
    const fmt = (s) => Math.floor(s/3600) + 'j ' + Math.floor(s%3600/60) + 'm ' + (s%60) + 'd';
    document.getElementById('sysinfo').textContent = [
      'Host      : ' + j.hostname,
      'Platform  : ' + j.platform + '/' + j.arch + ' · Node ' + j.node + ' · ssh-pingy v' + j.version,
      'SSH Bin   : ' + (j.sshBinary || 'TIDAK DITEMUKAN (install openssh-client / pkg install openssh)'),
      'Data Dir  : ' + (j.dataDir || '-'),
      'Uptime    : ' + fmt(up) + ' · PID ' + j.pid,
      'Tunnel    : ' + (j.tunnelCount || 0) + ' tersimpan',
      'Memori    : RSS ' + (j.memory ? j.memory.rssMB : '-') + ' MB · Heap ' + (j.memory ? j.memory.heapUsedMB : '-') + ' MB',
    ].join('\\n');
  }).catch(() => {});
}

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
  const token = process.env.PINGY_TOKEN || '';
  const dataDir = resolveDataDir();
  const manager = new TunnelManager(dataDir);
  manager.load();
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
    if (!token) return true;
    const hdr = String(req.headers['x-pingy-token'] || '');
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
        return send(res, 200, {
          ok: true,
          name: 'ssh-pingy',
          version: VERSION,
          hostname: os.hostname(),
          platform: process.platform,
          arch: os.arch(),
          node: process.version,
          pid: process.pid,
          sshBinary: SSH_BIN,
          dataDir,
          tunnelCount: manager.tunnels.size,
          uptime: Math.round(process.uptime()),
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
          if (!token || authed(req)) return redirect(res, './');
          return send(res, 200, loginPage(), 'text/html');
        }
        if (req.method === 'POST') {
          const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
          const now = Date.now();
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
        if (token && !authed(req)) return redirect(res, './login');
        return send(res, 200, INDEX_PAGE, 'text/html');
      }

      if (p.startsWith('/api/')) {
        if (token && !authed(req)) {
          return send(res, 401, { error: 'login required — buka /login atau kirim header x-pingy-token' });
        }

        if (req.method === 'GET' && p === '/api/tunnels') {
          return send(res, 200, { sshBinary: SSH_BIN, tunnels: manager.list() });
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
  console.log(`Node SSH Pinggy ${VERSION} listening on http://${host}:${port} (ssh=${SSH_BIN || 'MISSING'}, data=${dataDir})`);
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
    console.log('\n[ssh-pingy] Menghentikan tunnel...');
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
      console.log(`[ssh-pingy] Expose ${cfg.host}:${cfg.localPort} (${cfg.mode.toUpperCase()}) -> ${cfg.server}:${cfg.sshPort}`);
      console.log(`[ssh-pingy] Command: ${formatDisplayCommand(cfg)}`);
      const child = spawn(SSH_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      activeChild = child;
      let printedHint = false;

      const onData = (chunk) => {
        const text = stripAnsi(chunk.toString('utf8'));
        process.stdout.write(text);
        if (!printedHint) {
          const urls = parseTunnelUrls(text, cfg.mode);
          if (urls.length > 0) {
            printedHint = true;
            retries = 0;
            const hint = buildConnectHint(urls, cfg.mode);
            console.log(`\n[ssh-pingy] TUNNEL AKTIF: ${urls.join(' | ')}`);
            if (cfg.mode === 'tcp' && hint) {
              console.log(`[ssh-pingy] Contoh konek: ${hint}\n`);
            }
          }
        }
      };

      child.stdout.on('data', onData);
      child.stderr.on('data', onData);

      child.on('close', (code) => {
        activeChild = null;
        if (stopping || !cfg.reconnect) return resolve(code || 0);
        retries += 1;
        const waitSec = Math.min(60, Math.max(3, retries * 5));
        console.log(`[ssh-pingy] Tunnel terputus (code=${code}), reconnect #${retries} dalam ${waitSec}d...`);
        setTimeout(() => { if (!stopping) launch(); }, waitSec * 1000);
      });
    };

    launch();
  });
}

/* ---------------- Arg Parser ---------------- */
const HELP = `Node SSH Pinggy v${VERSION} — Expose layanan lokal (Termux SSH / TCP / HTTP / TLS)

Pemakaian:
  node pingy.js termux [port]                  Shortcut expose Termux SSH (default port 8022, TCP + auto-reconnect)
  node pingy.js expose <port> [opsi]           Expose port lokal lewat Pinggy SSH
  node pingy.js --serve --listen HOST:PORT     Jalankan Web UI + REST API (default 0.0.0.0:5056)

Opsi expose:
  --host HOST        Host lokal (default 127.0.0.1)
  --mode MODE        tcp | http | tls (default tcp)
  --server HOST      Server Pinggy (default a.pinggy.io)
  --ssh-port PORT    Port SSH Pinggy (default 443)
  --token TOKEN      Token akun Pinggy.io (opsional; bisa juga env PINGY_AUTH_TOKEN)
  --reconnect        Auto-reconnect saat tunnel putus

Env (mode --serve):
  PINGY_PORT              Port Web UI (default 5056)
  PINGY_TOKEN             Password login Web UI / API header x-pingy-token
  PINGY_DATA_DIR          Folder simpan konfigurasi tunnel (default /data/pingy)
  PINGY_AUTO_EXPOSE_PORT  Auto-expose port ini saat server start (mis. 8022)
  PINGY_AUTO_EXPOSE_MODE  Mode auto-expose (default tcp)
  PINGY_AUTH_TOKEN        Token akun Pinggy.io default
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
    authToken: process.env.PINGY_AUTH_TOKEN || '',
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
      authToken: o.authToken,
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
      authToken: o.authToken,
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

module.exports = { TunnelManager, validateTunnelInput, buildSshArgs, parseTunnelUrls, buildConnectHint };
