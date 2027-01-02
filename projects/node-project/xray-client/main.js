#!/usr/bin/env node
'use strict';

/* ============================================================================
 * xray-client — klien Xray lokal: HTTP/SOCKS proxy loopback -> server Xray
 *
 * Project ini menjalankan SATU proses xray (binary dari toolchain bersama
 * project xray server) sebagai KLIEN: listen HTTP proxy + SOCKS di
 * loopback (default 127.0.0.1:18080 / 127.0.0.1:18082) dan meneruskan
 * semua request keluar lewat server Xray (VLESS+REALITY) milik project
 * `xray`. Project/tools lain di host yang sama tinggal memakai proxy
 * ini, mis.:
 *
 *   HTTPS_PROXY=http://127.0.0.1:18080            (curl, git, npm, ...)
 *   ALL_PROXY=socks5h://127.0.0.1:18082           (mendukung DNS remote)
 *
 * Sumber link klien: vless:// pertama di ${XRAY_DATA_DIR:-/data/xray}/
 * client.txt (dibuat project xray server), atau XRAY_CLIENT_URI.
 * Host placeholder (<SERVER_IP_OR_DOMAIN>) wajib diganti di file itu
 * atau lewat XRAY_CLIENT_HOST (env/settings.json) — di deployment
 * server-nya satu host, 127.0.0.1 sahih sebagai host upstream.
 *
 * Config hasil generate ditulis ke $XRAY_CLIENT_DIR/config.json (mode
 * 600, berisi UUID/REALITY key — tidak pernah di repo). File sumber &
 * settings.json dipantau tiap XRAY_CLIENT_WATCH_SEC detik: perubahan
 * otomatis me-restart proses xray anak saja. Status HTTP-nya sendiri
 * hanya bind loopback di $PORT (default 5058, tanpa ROUTE front-proxy).
 * ============================================================================ */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PROJECT = 'xray-client';
const PRIVATE_CIDRS = [
  '0.0.0.0/8', '10.0.0.0/8', '127.0.0.0/8', '172.16.0.0/12',
  '192.168.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10',
];

// --- Util -------------------------------------------------------------------

function log(msg) {
  try { process.stderr.write(`[${PROJECT}] ${msg}\n`); } catch {}
}

function nowIso() { return new Date().toISOString(); }

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function execAsync(cmd, args, opts = {}) {
  const { cwd, env, timeoutMs = 60000 } = opts;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String((err && err.message) || err) });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000).unref?.();
    }, timeoutMs);
    const cap = (s) => (s.length > 10 * 1024 * 1024 ? s.slice(-10 * 1024 * 1024) : s);
    child.stdout.on('data', (d) => { out = cap(out + d); });
    child.stderr.on('data', (d) => { err = cap(err + d); });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    child.on('error', (e) => { err += String((e && e.message) || e); finish(-1); });
    child.on('close', (code) => finish(code === null ? -1 : code));
  });
}

function sha256String(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z';
  } catch {}
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function pidCmdlineIncludes(pid, needle) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmd.includes(needle);
  } catch {
    return false;
  }
}

function portListening(port) {
  const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const suffix = `:${hex}`;
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 4 && cols[1].endsWith(suffix) && cols[3] === '0A') return true;
      }
    } catch {}
  }
  return false;
}

function tail(str, n = 4) {
  return String(str || '').trim().split('\n').slice(-n).join(' ');
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

// --- Konfigurasi ------------------------------------------------------------
// Prioritas: env proses > $XRAY_CLIENT_DIR/settings.json > default.
// settings.json dibaca ulang tiap reconcile agar bisa diubah runtime.

function clientDir() {
  return process.env.XRAY_CLIENT_DIR || '/data/xray-client';
}

function loadSettings() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(clientDir(), 'settings.json'), 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

function cfg(key, fallback) {
  if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
  const s = loadSettings();
  if (s[key] !== undefined && s[key] !== '') return String(s[key]);
  return fallback;
}

function cfgPort(key, fallback) {
  const n = Number(cfg(key, String(fallback)));
  if (!Number.isFinite(n) || n < 0 || n > 65535) return fallback;
  return Math.floor(n);
}

function httpPort() { return cfgPort('XRAY_CLIENT_HTTP_PORT', 18080); }
function socksPort() { return cfgPort('XRAY_CLIENT_SOCKS_PORT', 18082); }
function bindAddr() { return cfg('XRAY_CLIENT_BIND', '127.0.0.1'); }
function watchSec() {
  const n = Number(cfg('XRAY_CLIENT_WATCH_SEC', '10'));
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 10;
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === 'localhost';
}

function sourcePath() {
  if (cfg('XRAY_CLIENT_SOURCE', '')) return cfg('XRAY_CLIENT_SOURCE', '');
  if (process.env.XRAY_DATA_DIR) return path.join(process.env.XRAY_DATA_DIR, 'client.txt');
  return '/data/xray/client.txt';
}

function toolchainDir() {
  return process.env.TOOLCHAIN_DIR || '/data/toolchains';
}

function authToken() {
  return process.env.XRAY_CLIENT_TOKEN || process.env.SERVER_TOKEN || '';
}

// --- Sumber link + parsing ---------------------------------------------------

function loadSourceUri() {
  const override = cfg('XRAY_CLIENT_URI', '').trim();
  if (override) {
    return {
      uri: override,
      from: 'XRAY_CLIENT_URI (env/settings)',
      via: process.env.XRAY_CLIENT_URI ? 'env' : 'settings',
    };
  }
  const p = sourcePath();
  let text = '';
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch {
    return { error: `file sumber tidak ditemukan: ${p} — jalankan project xray (server) dulu, atau set XRAY_CLIENT_URI` };
  }
  const m = text.match(/vless:\/\/[^\s"']+/);
  if (!m) {
    const m2 = text.match(/(vmess|trojan|ss|hysteria2?):\/\/[^\s"']+/);
    if (m2) return { error: `skema ${m2[1]}:// tidak didukung (project ini hanya membaca vless:// dari project xray server)` };
    return { error: `tidak ada URI vless:// di ${p}` };
  }
  return { uri: m[0], from: p, via: 'file' };
}

function parseVless(uri) {
  const m = String(uri).match(/^vless:\/\/([^@]+)@(\[[^\]]+\]|[^:/?#\s]+):(\d+)\??([^#\s]*)/);
  if (!m) throw new Error('URI vless tidak valid (format vless://uuid@host:port?...)');
  const q = new URLSearchParams(m[4] || '');
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  const decodedHost = dec(m[2]);
  const rawHost = decodedHost.startsWith('[') && decodedHost.endsWith(']')
    ? decodedHost.slice(1, -1)
    : decodedHost;
  const placeholder = !rawHost || rawHost.startsWith('<') || /SERVER_IP_OR_DOMAIN/i.test(rawHost);
  const hostOverride = cfg('XRAY_CLIENT_HOST', '').trim();
  // Override host HANYA untuk placeholder: link dengan host asli
  // (mis. yang ditempel dari dashboard) dipakai apa adanya, tidak
  // boleh ditimpa override lama dari settings/env.
  const host = placeholder && hostOverride ? hostOverride : rawHost;
  return {
    uuid: dec(m[1]),
    host,
    rawHost,
    placeholder: placeholder && !hostOverride,
    port: Number(m[3]) || 443,
    encryption: q.get('encryption') || 'none',
    flow: q.get('flow') || '',
    security: (q.get('security') || '').toLowerCase(),
    sni: q.get('sni') || host,
    pbk: q.get('pbk') || '',
    sid: q.get('sid') || '',
    fp: q.get('fp') || 'chrome',
    type: (q.get('type') || 'tcp').toLowerCase(),
    wsPath: q.get('path') || '/',
    wsHost: q.get('host') || '',
    serviceName: q.get('serviceName') || q.get('path') || '',
  };
}

function buildConfig(parsed) {
  const bind = bindAddr();
  const inbounds = [];
  if (httpPort() > 0) {
    inbounds.push({ tag: 'http-in', listen: bind, port: httpPort(), protocol: 'http', settings: {} });
  }
  if (socksPort() > 0) {
    inbounds.push({
      tag: 'socks-in', listen: bind, port: socksPort(), protocol: 'socks',
      settings: { udp: true, auth: 'noauth' },
    });
  }
  if (inbounds.length === 0) throw new Error('tidak ada inbound aktif (XRAY_CLIENT_HTTP_PORT & XRAY_CLIENT_SOCKS_PORT keduanya 0)');
  if (httpPort() > 0 && socksPort() > 0 && httpPort() === socksPort()) {
    throw new Error(`port HTTP dan SOCKS sama (${httpPort()}) — tentukan port berbeda`);
  }

  const stream = { network: parsed.type === 'tcp' ? 'tcp' : parsed.type };
  if (parsed.security === 'reality') {
    if (!parsed.pbk) throw new Error('parameter pbk (publicKey) wajib diisi untuk security=reality');
    stream.security = 'reality';
    stream.realitySettings = {
      fingerprint: parsed.fp,
      serverName: parsed.sni,
      publicKey: parsed.pbk,
      shortId: parsed.sid,
    };
  } else if (parsed.security === 'tls') {
    stream.security = 'tls';
    stream.tlsSettings = { fingerprint: parsed.fp, serverName: parsed.sni, allowInsecure: false };
  } else {
    stream.security = 'none';
  }
  if (parsed.type === 'ws') {
    stream.wsSettings = { path: parsed.wsPath };
    if (parsed.wsHost) stream.wsSettings.headers = { Host: parsed.wsHost };
  } else if (parsed.type === 'grpc') {
    stream.grpcSettings = { serviceName: parsed.serviceName };
  }

  // Xray >= v25/26: outbound VLESS memakai settings FLAT
  // (address/port/id/encryption/flow langsung di "settings");
  // bentuk lama settings.vnext sudah dihapus binary-nya.
  const outboundSettings = {
    address: parsed.host,
    port: parsed.port,
    id: parsed.uuid,
    encryption: parsed.encryption,
  };
  if (parsed.flow) outboundSettings.flow = parsed.flow;

  return {
    log: { loglevel: 'warning' },
    inbounds,
    outbounds: [
      {
        tag: 'proxy',
        protocol: 'vless',
        settings: outboundSettings,
        streamSettings: stream,
      },
      { tag: 'direct', protocol: 'freedom' },
      { tag: 'blocked', protocol: 'blackhole', settings: { response: { type: 'http' } } },
    ],
    routing: {
      domainStrategy: 'AsIs',
      rules: [
        { type: 'field', outboundTag: 'direct', domain: ['localhost'] },
        { type: 'field', outboundTag: 'direct', ip: PRIVATE_CIDRS },
        // Catch-all wajib punya field kondisi di Xray v26 (rule kosong ditolak).
        { type: 'field', outboundTag: 'proxy', ip: ['0.0.0.0/0', '::/0'] },
      ],
    },
  };
}

function publicSummary(parsed, from) {
  return {
    host: parsed.host,
    port: parsed.port,
    security: parsed.security || 'none',
    type: parsed.type,
    sni: parsed.sni,
    source: from,
  };
}

// --- Binary Xray (toolchain bersama project xray server) ---------------------

function findBinary() {
  const envBin = cfg('XRAY_BIN', '');
  if (envBin && isExecutable(envBin)) return envBin;
  // $TOOLCHAIN_DIR/xray/<tag>/xray — ambil urutan terakhir (versi tertinggi).
  try {
    const base = path.join(toolchainDir(), 'xray');
    const tags = fs.readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(base, d.name, 'xray'))
      .filter((p) => isExecutable(p))
      .sort();
    if (tags.length > 0) return tags[tags.length - 1];
  } catch {}
  for (const cand of [path.join(__dirname, 'xray', 'xray'), '/usr/local/bin/xray']) {
    if (isExecutable(cand)) return cand;
  }
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const cand = path.join(dir, 'xray');
    if (isExecutable(cand)) return cand;
  }
  return null;
}

async function ensureBinary() {
  const found = findBinary();
  if (found) return found;
  const arch = osArchAsset();
  if (!arch) throw new Error(`arsitektur tidak didukung untuk unduhan Xray: ${process.arch}`);
  const destDir = path.join(toolchainDir(), 'xray', 'latest');
  const destBin = path.join(destDir, 'xray');
  fs.mkdirSync(destDir, { recursive: true });
  const zip = path.join(destDir, '.download.zip');
  const url = `https://github.com/XTLS/Xray-core/releases/latest/download/${arch}`;
  log(`binary xray tidak ditemukan di toolchain — mengunduh ${arch}...`);
  let r = await execAsync('curl', ['-fsSL', '--retry', '3', '-o', zip, url], { timeoutMs: 180000 });
  if (r.code !== 0) {
    r = await execAsync('python3', ['-c', [
      'import shutil,sys,urllib.request',
      'req=urllib.request.Request(sys.argv[1],headers={"User-Agent":"xray-client"})',
      'with urllib.request.urlopen(req) as resp, open(sys.argv[2],"wb") as f: shutil.copyfileobj(resp,f)',
    ].join('\n'), url, zip], { timeoutMs: 180000 });
  }
  if (r.code !== 0) throw new Error(`gagal mengunduh Xray: ${tail(r.stderr)}`);
  const extracted = path.join(destDir, '.extracted');
  fs.mkdirSync(extracted, { recursive: true });
  const ex = await execAsync('python3', ['-m', 'zipfile', '-e', zip, extracted], { timeoutMs: 60000 });
  if (ex.code !== 0) throw new Error(`gagal ekstrak Xray: ${tail(ex.stderr)}`);
  const srcBin = path.join(extracted, 'xray');
  if (!fs.existsSync(srcBin)) throw new Error('binary xray tidak ada di dalam zip unduhan');
  fs.copyFileSync(srcBin, destBin);
  fs.chmodSync(destBin, 0o755);
  for (const asset of ['geoip.dat', 'geosite.dat']) {
    try { fs.copyFileSync(path.join(extracted, asset), path.join(destDir, asset)); } catch {}
  }
  try { fs.unlinkSync(zip); } catch {}
  fs.rmSync(extracted, { recursive: true, force: true });
  log(`Xray terinstall di ${destBin}`);
  return destBin;
}

function osArchAsset() {
  switch (process.arch) {
    case 'x64': return 'Xray-linux-64.zip';
    case 'arm64': return 'Xray-linux-arm64-v8a.zip';
    default: return null;
  }
}

function xrayEnv(bin) {
  const env = { ...process.env };
  const binDir = path.dirname(bin);
  if (fs.existsSync(path.join(binDir, 'geoip.dat'))) {
    env.XRAY_LOCATION_ASSET = binDir;
  }
  return env;
}

let _binaryVersion;
async function binaryVersion(bin) {
  if (_binaryVersion !== undefined) return _binaryVersion;
  _binaryVersion = null;
  try {
    const r = await execAsync(bin, ['version'], { timeoutMs: 5000 });
    _binaryVersion = (r.stdout || r.stderr).trim().split('\n')[0] || null;
  } catch {}
  return _binaryVersion;
}

// --- Supervisor proses anak ----------------------------------------------------

const state = {
  child: null,
  childPid: 0,
  configHash: null,
  binary: null,
  startedAt: null,
  restarts: 0,
  intentionalStop: false,
  notConfigured: null,
  lastError: null,
  upstream: null,
  bindWarningLogged: false,
  startedAtMs: 0,
  routingInProgress: false,
  lastRoutingCycleAt: 0,
  ocPid: 0,
  childDownSince: 0,
  lastDesiredActive: false,
  consecutiveExits: 0,
  exitRestartTimer: null,
};

// Toggle on/off dari dashboard, persisten di state.json (mode default
// awal dari XRAY_CLIENT_ENABLED bila state.json belum ada).
let _enabled;
function enabled() {
  if (_enabled !== undefined) return _enabled;
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(path.join(clientDir(), 'state.json'), 'utf8'));
  } catch {}
  _enabled = saved && typeof saved.enabled === 'boolean'
    ? saved.enabled
    : cfg('XRAY_CLIENT_ENABLED', '1') !== '0';
  return _enabled;
}

function setEnabled(v) {
  _enabled = Boolean(v);
  try {
    const dir = clientDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const p = path.join(dir, 'state.json');
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ enabled: _enabled, updatedAt: nowIso() }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, p);
  } catch (err) {
    log(`gagal menyimpan state toggle: ${err.message}`);
  }
}

function writeSettings(obj) {
  const dir = clientDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = path.join(dir, 'settings.json');
  const tmp = `${p}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(obj, null, 2)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, p);
  try { fs.chmodSync(p, 0o600); } catch {}
}

let reconciling = false;
let reconcilePending = false;
let shuttingDown = false;

function writeConfigFile(configObj) {
  const dir = clientDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfgPath = path.join(dir, 'config.json');
  const tmp = `${cfgPath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(configObj, null, 2)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, cfgPath);
  try { fs.chmodSync(cfgPath, 0o600); } catch {}
  return cfgPath;
}

function clearExitRestartTimer() {
  if (state.exitRestartTimer) {
    clearTimeout(state.exitRestartTimer);
    state.exitRestartTimer = null;
  }
}

async function stopChild() {
  clearExitRestartTimer();
  const child = state.child;
  if (!child) return;
  child._intentionalStop = true;
  state.intentionalStop = true;
  const pid = state.childPid;
  try { child.kill('SIGTERM'); } catch {}
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && pid && isPidAlive(pid)) await sleepMs(100);
  if (pid && isPidAlive(pid)) {
    try { child.kill('SIGKILL'); } catch {}
  }
  state.child = null;
  state.childPid = 0;
  state.intentionalStop = false;
}

async function reconcile(reason = 'watch') {
  if (reconciling) { reconcilePending = true; return; }
  reconciling = true;
  try {
    do {
      reconcilePending = false;
      await reconcileOnce(reason);
    } while (reconcilePending && !shuttingDown);
  } finally {
    reconciling = false;
  }
}

async function reconcileOnce(reason) {
  const src = loadSourceUri();
  if (src.error) {
    if (state.child) await stopChild();
    state.notConfigured = src.error;
    state.lastError = src.error;
    state.upstream = null;
    if (state._lastNotCfgLog !== src.error) {
      state._lastNotCfgLog = src.error;
      log(`belum terkonfigurasi: ${src.error}`);
    }
    return;
  }

  let parsed;
  try {
    parsed = parseVless(src.uri);
  } catch (err) {
    if (state.child) await stopChild();
    state.notConfigured = err.message;
    state.lastError = err.message;
    log(`belum terkonfigurasi: ${err.message}`);
    return;
  }
  if (parsed.placeholder) {
    const msg = `host upstream masih placeholder (${parsed.rawHost}) — ganti dengan IP/domain server di file sumber, atau set XRAY_CLIENT_HOST di env/settings.json`;
    if (state.child) await stopChild();
    state.notConfigured = msg;
    state.lastError = msg;
    state.upstream = null;
    if (state._lastNotCfgLog !== msg) {
      state._lastNotCfgLog = msg;
      log(`belum terkonfigurasi: ${msg}`);
    }
    return;
  }

  state.notConfigured = null;
  state._lastNotCfgLog = null;
  state.upstream = publicSummary(parsed, src.from);

  if (!enabled()) {
    if (state.child) await stopChild();
    state.lastError = null;
    state.consecutiveExits = 0;
    return;
  }

  const bind = bindAddr();
  if (!isLoopback(bind) && !state.bindWarningLogged) {
    state.bindWarningLogged = true;
    log(`PERINGATAN: XRAY_CLIENT_BIND=${bind} bukan loopback — proxy HTTP/SOCKS terbuka untuk host lain (open relay). Hanya lanjut karena dikonfigurasi eksplisit.`);
  }

  let configObj;
  try {
    configObj = buildConfig(parsed);
  } catch (err) {
    state.lastError = err.message;
    log(`config tidak valid: ${err.message}`);
    return;
  }
  const hash = sha256String(JSON.stringify(configObj));

  let bin;
  try {
    bin = await ensureBinary();
  } catch (err) {
    state.lastError = err.message;
    log(`binary tidak tersedia: ${err.message}`);
    return;
  }
  state.binary = bin;

  const childAlive = state.child && state.childPid && isPidAlive(state.childPid);
  if (childAlive && state.configHash === hash) {
    state.upstream = publicSummary(parsed, src.from);
    return;
  }

  const cfgPath = writeConfigFile(configObj);
  const childEnv = xrayEnv(bin);

  const test = await execAsync(bin, ['run', '-test', '-c', cfgPath], { env: childEnv, timeoutMs: 20000 });
  if (test.code !== 0) {
    state.lastError = `xray run -test gagal: ${tail(test.stderr || test.stdout)}`;
    log(`config baru ditolak xray (${reason}): ${state.lastError} — proses lama tetap berjalan bila ada`);
    return;
  }

  if (state.child) await stopChild();
  clearExitRestartTimer();

  const child = spawn(bin, ['run', '-c', cfgPath], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.child = child;
  state.childPid = child.pid || 0;
  state.configHash = hash;
  state.startedAt = nowIso();
  state.startedAtMs = Date.now();
  state.upstream = publicSummary(parsed, src.from);
  state.lastError = null;
  if (state._hadChild) state.restarts += 1;
  state._hadChild = true;

  const forward = (stream, prefix) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (line.trim()) log(`${prefix}${line.trim()}`);
      }
    });
  };
  forward(child.stdout, 'xray: ');
  forward(child.stderr, 'xray: ');

  const spawnedAtMs = Date.now();
  child.on('exit', (code, signal) => {
    if (state.child === child) {
      state.child = null;
      state.childPid = 0;
    }
    if (shuttingDown || child._intentionalStop) return;
    if (Date.now() - spawnedAtMs > 15000) state.consecutiveExits = 0;
    const delayMs = Math.min(60000, 3000 * Math.pow(2, Math.min(state.consecutiveExits, 4)));
    state.consecutiveExits += 1;
    clearExitRestartTimer();
    log(`proses xray berhenti (code=${code} signal=${signal || '-'}), mencoba lagi dalam ${Math.round(delayMs / 1000)}s...`);
    state.exitRestartTimer = setTimeout(() => {
      state.exitRestartTimer = null;
      void reconcile('child-exit');
    }, delayMs);
    state.exitRestartTimer.unref?.();
  });
  child.on('error', (err) => log(`spawn xray error: ${err.message}`));

  log(`xray client jalan (pid ${state.childPid}) -> ${parsed.host}:${parsed.port} `
    + `security=${parsed.security || 'none'} type=${parsed.type} `
    + `http=${httpPort() || '-'} socks=${socksPort() || '-'} bind=${bind} (${reason})`);
}

function inboundStatus() {
  const bind = bindAddr();
  const list = [];
  if (httpPort() > 0) list.push({ tag: 'http-in', protocol: 'http', bind, port: httpPort(), listening: portListening(httpPort()) });
  if (socksPort() > 0) list.push({ tag: 'socks-in', protocol: 'socks', bind, port: socksPort(), listening: portListening(socksPort()) });
  return list;
}

// --- Routing request OpenCode lewat proxy (supervisor env) -------------------
// Req: "selalu lewatkan request OpenCode jika config client xray aktif".
// Env proxy hanya dibaca proses saat start, jadi penyesuaian dilakukan
// dengan me-cycle proses OpenCode (bukan container) dari spec /proc
// yang sama persis (argv/cwd/environ) ± env proxy. Dipicu hanya bila
// env aktual OpenCode tidak cocok dengan kondisi aktif/tidak xray.

const PROXY_ENV_KEYS = [
  'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
];

function ocPidFilePath() {
  return process.env.OPENCODE_PID_FILE
    || path.join(process.env.OPENCODE_HOME || '/data/opencode', 'opencode.pid');
}

function ocPort() {
  return Number(cfg('OPENCODE_PORT', '4096')) || 4096;
}

function readOcPid() {
  const pid = readRawOcPid();
  return pid > 0 && isPidAlive(pid) && pidCmdlineIncludes(pid, 'opencode') ? pid : 0;
}

function readRawOcPid() {
  let raw = '';
  try { raw = fs.readFileSync(ocPidFilePath(), 'utf8'); } catch { return 0; }
  const pid = Number.parseInt(raw, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

// Cari pid pemilik listener di port tertentu via inode socket di /proc.
// Dipakai mengadopsi instance OpenCode yang benar-benar listen bila
// pidfile ditimpa watchdog dengan pid spawn yang sudah mati.
function findListenerPid(port) {
  const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(1)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length >= 10 && cols[1].endsWith(`:${hex}`) && cols[3] === '0A') {
          inodes.add(cols[9]);
        }
      }
    } catch {}
  }
  if (inodes.size === 0) return 0;
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        let link = '';
        try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        const m = link.match(/^socket:\[(\d+)\]$/);
        if (!m || !inodes.has(m[1])) continue;
        if (pidCmdlineIncludes(pid, 'opencode')) return pid;
      }
    } catch {}
  }
  return 0;
}

function readEnviron(pid) {
  const env = {};
  try {
    for (const part of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      if (!part) continue;
      const i = part.indexOf('=');
      if (i > 0) env[part.slice(0, i)] = part.slice(i + 1);
    }
  } catch {}
  return env;
}

function captureLaunchSpec(pid) {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (argv.length === 0) return null;
    let cwd = '/tmp';
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`) || cwd; } catch {}
    return { argv, cwd, env: readEnviron(pid) };
  } catch {
    return null;
  }
}

function desiredProxyEnv() {
  const out = {};
  if (httpPort() > 0) {
    const url = `http://127.0.0.1:${httpPort()}`;
    out.HTTP_PROXY = url;
    out.HTTPS_PROXY = url;
    out.http_proxy = url;
    out.https_proxy = url;
  }
  if (socksPort() > 0) {
    const url = `socks5h://127.0.0.1:${socksPort()}`;
    out.ALL_PROXY = url;
    out.all_proxy = url;
  }
  if (Object.keys(out).length > 0) {
    out.NO_PROXY = '127.0.0.1,localhost,::1';
    out.no_proxy = '127.0.0.1,localhost,::1';
  }
  return out;
}

// Status aktif untuk routing: enabled + terkonfigurasi + child hidup.
// Child yang baru start (mis. tepat sesudah wrapper restart) tetap
// dihitung aktif — syarat "stabil 5 dtk" dulu membuat startup salah
// menilai nonaktif lalu mencabut proxy dari OpenCode (cycle boros).
// Child mati terus-menerus >30 dtk baru dinyatakan nonaktif (self-heal
// ke direct); toggle off / sumber hilang adalah nonaktif seketika.
function routingDesiredActive() {
  if (!enabled()) {
    state.lastDesiredActive = false;
    state.childDownSince = 0;
    return false;
  }
  if (!effectiveSummary().configured) {
    state.lastDesiredActive = false;
    state.childDownSince = 0;
    return false;
  }
  const alive = state.child && state.childPid && isPidAlive(state.childPid);
  if (alive) {
    state.childDownSince = 0;
    state.lastDesiredActive = true;
    return true;
  }
  if (!state.childDownSince) state.childDownSince = Date.now();
  if (Date.now() - state.childDownSince > 30000) {
    state.lastDesiredActive = false;
    return false;
  }
  return state.lastDesiredActive;
}

async function stopPidGracefully(pid) {
  try { process.kill(pid, 'SIGTERM'); } catch {}
  const t = Number(cfg('OPENCODE_SHUTDOWN_TIMEOUT', '8')) || 8;
  const deadline = Date.now() + Math.min(30, Math.max(1, t)) * 1000;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleepMs(100);
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  const deadline2 = Date.now() + 2000;
  while (Date.now() < deadline2) {
    if (!isPidAlive(pid)) return true;
    await sleepMs(100);
  }
  return !isPidAlive(pid);
}

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (portListening(port)) return true;
    await sleepMs(200);
  }
  return portListening(port);
}

async function reconcileOpencodeRouting(reason = 'watch') {
  if (state.routingInProgress || shuttingDown) return;
  state.routingInProgress = true;
  try {
    // Resolusi pid OpenCode yang sedang melayani: pidfile bisa ditimpa
    // watchdog entrypoint dengan pid spawn gagal-bind (mati hitungan
    // detik) — bila begitu, adopsi pemilik listener port yang sebenarnya.
    let pid = readOcPid();
    if (!pid && portListening(ocPort())) {
      const lp = findListenerPid(ocPort());
      if (lp) pid = lp;
    }
    if (!pid && state.ocPid && isPidAlive(state.ocPid) && pidCmdlineIncludes(state.ocPid, 'opencode') && portListening(ocPort())) {
      pid = state.ocPid;
    }
    if (!pid) return;

    const active = routingDesiredActive();
    const desired = active ? desiredProxyEnv() : {};
    const currentEnv = readEnviron(pid);
    const keys = new Set([...PROXY_ENV_KEYS, ...Object.keys(desired)]);
    let mismatch = false;
    for (const k of keys) {
      if ((currentEnv[k] || '') !== (desired[k] || '')) { mismatch = true; break; }
    }
    if (!mismatch) {
      // Instance yang melayani sudah sesuai — adopsi sebagai instance
      // resmi kita dan pastikan pidfile menunjuk ke dia.
      const adopted = state.ocPid !== pid;
      state.ocPid = pid;
      if (readRawOcPid() !== pid) {
        try { fs.writeFileSync(ocPidFilePath(), `${pid}\n`); } catch {}
        log(`pidfile OpenCode diperbaiki ke instance yang listen (pid ${pid})${adopted ? ' [adopsi]' : ''}`);
      }
      return;
    }

    const now = Date.now();
    const cooldownSec = Number(cfg('OPENCODE_ROUTING_COOLDOWN_SEC', '15'));
    const cooldownMs = (Number.isFinite(cooldownSec) && cooldownSec >= 0 ? cooldownSec : 15) * 1000;
    if (now - state.lastRoutingCycleAt < cooldownMs) {
      log(`routing opencode (${reason}): env belum selaras, tunggu jeda siklus anti-flap...`);
      return;
    }
    state.lastRoutingCycleAt = now;

    const spec = captureLaunchSpec(pid);
    if (!spec) {
      log(`routing opencode (${reason}) GAGAL: spec proses OpenCode (pid ${pid}) tidak terbaca dari /proc — tidak di-cycle`);
      return;
    }
    for (const k of PROXY_ENV_KEYS) delete spec.env[k];
    Object.assign(spec.env, desired);

    log(`routing opencode (${reason}): ${active ? 'mengaktifkan' : 'menonaktifkan'} proxy pada OpenCode (pid ${pid}) — cycle proses OpenCode saja...`);
    const stopped = await stopPidGracefully(pid);
    if (!stopped) {
      log(`routing opencode GAGAL: OpenCode (pid ${pid}) tidak berhenti setelah SIGTERM+SIGKILL`);
      return;
    }
    const guardPid = readOcPid();
    if (portListening(ocPort()) || guardPid) {
      log('routing opencode dibatalkan: OpenCode sudah start lagi oleh watchdog sebelum relaunch kami — evaluasi ulang tick berikutnya');
      return;
    }

    const logPath = path.join(clientDir(), 'opencode-relaunched.log');
    let logFd = null;
    try {
      fs.mkdirSync(clientDir(), { recursive: true });
      logFd = fs.openSync(logPath, 'a');
    } catch {}
    let child;
    try {
      child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: spec.env,
        detached: true,
        stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
      });
    } catch (err) {
      if (logFd !== null) { try { fs.closeSync(logFd); } catch {} }
      log(`routing opencode GAGAL spawn: ${err.message} — watchdog entrypoint akan men-start OpenCode (tanpa perubahan env)`);
      return;
    }
    if (logFd !== null) { try { fs.closeSync(logFd); } catch {} }
    const newPid = child.pid || 0;
    child.on('error', (err) => log(`relaunch OpenCode error: ${err.message}`));
    if (newPid) {
      child.unref();
      state.ocPid = newPid;
      try { fs.writeFileSync(ocPidFilePath(), `${newPid}\n`); } catch {}
    }
    const ok = newPid && (await waitForPort(ocPort(), 30000));
    log(ok
      ? `routing opencode selesai: OpenCode jalan lagi (pid ${newPid}) dengan proxy ${active ? 'aktif (127.0.0.1)' : 'nonaktif (direct)'}`
      : `PERINGATAN: relaunch OpenCode (pid ${newPid || '-'}) belum listen di port ${ocPort()} dalam 30s — watchdog entrypoint adalah jaring pengaman start berikutnya`);
  } catch (err) {
    log(`routing opencode error (${reason}): ${err.message}`);
  } finally {
    state.routingInProgress = false;
  }
}

// --- HTTP status (loopback saja) ----------------------------------------------

function isAuthorized(req) {
  const token = authToken();
  if (!token) return process.env.ALLOW_NO_AUTH === '1';
  const header = req.headers.authorization || req.headers['x-access-token'] || '';
  const given = header.replace(/^Bearer\s+/i, '').trim();
  return Boolean(given) && timingSafeEq(given, token);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const INDEX_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Xray Client (proxy lokal)</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:760px;padding:0 1rem;color:#17212b}
code{background:#eef2f7;padding:1px 5px;border-radius:4px;word-break:break-all}
button{padding:.5rem 1rem;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;margin-right:.5rem;margin-top:.4rem}
button.danger{background:#b91c1c}
button:disabled{opacity:.6;cursor:wait}
input[type=password],input[type=text]{padding:.5rem;border:1px solid #cbd5e1;border-radius:6px;box-sizing:border-box}
#tok{min-width:280px}
#linkInput{width:100%;margin-top:.3rem;font-family:ui-monospace,monospace;font-size:13px}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;white-space:pre-wrap;overflow:auto}
.card{border:1px solid #e2e8f0;border-radius:10px;padding:1rem 1.1rem;margin:1rem 0}
table{width:100%;border-collapse:collapse}
td,th{text-align:left;padding:.3rem .4rem;vertical-align:top}
th{color:#475569;font-weight:600;width:150px}
.badge{display:inline-block;padding:.1rem .5rem;border-radius:999px;font-size:12px;background:#e2e8f0}
.badge.on{background:#dcfce7;color:#166534}
.badge.off{background:#fee2e2;color:#991b1b}
.switch{position:relative;display:inline-block;width:56px;height:30px;vertical-align:middle}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;inset:0;background:#cbd5e1;border-radius:999px;transition:.2s;cursor:pointer}
.slider:before{content:"";position:absolute;width:24px;height:24px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s}
.switch input:checked + .slider{background:#16a34a}
.switch input:checked + .slider:before{transform:translateX(26px)}
.warn{background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:.6rem .9rem}
</style></head><body>
<h1>Xray Client — proxy lokal ke server Xray</h1>
<p>HTTP proxy <code>127.0.0.1:${httpPort()}</code> &middot; SOCKS <code>127.0.0.1:${socksPort()}</code>.
Pakai dari project lain: <code>HTTPS_PROXY=http://127.0.0.1:${httpPort()}</code>.</p>
<p class="warn">Halaman ini lewat rute publik <code>/client-xray/</code> — semua aksi di bawah butuh token. Token hanya dipakai browser tab ini (sessionStorage), tidak pernah tersimpan di server.</p>
<label>Token<br><input id="tok" type="password" autocomplete="current-password"></label>
<div class="card">
<h2 style="margin-top:0">Status</h2>
<table>
<tr><th>Client</th><td><label class="switch"><input id="enabledToggle" type="checkbox"><span class="slider"></span></label> <span id="fEnabled" class="badge">…</span></td></tr>
<tr><th>Proses xray</th><td id="fProc">…</td></tr>
<tr><th>Upstream</th><td id="fUpstream">…</td></tr>
<tr><th>Link aktif</th><td id="fLink">…</td></tr>
<tr><th>Inbound</th><td id="fInbound">…</td></tr>
<tr><th>Binary</th><td id="fBinary">…</td></tr>
<tr><th>Error</th><td id="fError">…</td></tr>
</table>
<p><button id="btnStatus">Muat status</button><button id="btnReload">Muat ulang config</button></p>
</div>
<div class="card">
<h2 style="margin-top:0">Link Xray (vless://…)</h2>
<p>Link disimpan di <code>/data/xray-client/settings.json</code> (mode 600, bukan repo) dan menang atas <code>/data/xray/client.txt</code>. Link divalidasi dulu (<code>xray run -test</code>) — yang buruk tidak disimpan dan tidak mengganggu proses yang sedang jalan. Mengosongkan/menghapus link mengembalikan sumber ke <code>client.txt</code>.</p>
<input id="linkInput" type="text" placeholder="vless://uuid@host:port?encryption=none&amp;flow=xtls-rprx-vision&amp;security=reality&amp;sni=…&amp;fp=chrome&amp;pbk=…&amp;sid=…&amp;type=tcp" autocomplete="off" spellcheck="false">
<button id="btnSaveLink">Simpan link</button>
<button id="btnClearLink" class="danger">Hapus link tersimpan</button>
</div>
<pre id="out">Belum ada output. Isi token lalu klik Muat status.</pre>
<script>
const out=document.getElementById('out'), tok=document.getElementById('tok');
try{ const saved=sessionStorage.getItem('xray-client-token'); if(saved) tok.value=saved; }catch(e){}
tok.addEventListener('input',()=>{ try{ sessionStorage.setItem('xray-client-token', tok.value); }catch(e){} });
function show(t){ out.textContent=t; }
async function api(method,path,body){
  const r=await fetch(path,{method:method,headers:{'Authorization':'Bearer '+tok.value,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  const text=await r.text();
  let json=null; try{ json=JSON.parse(text); }catch(e){}
  return {status:r.status, ok:r.ok, text:text, json:json};
}
async function busy(btn,fn){ btn.disabled=true; try{ return await fn(); }catch(e){ show('Gagal: '+e.message); return null; } finally{ btn.disabled=false; } }
function render(j){
  if(!j){ return; }
  const up=j.upstream||{};
  document.getElementById('enabledToggle').checked=!!j.enabled;
  const eb=document.getElementById('fEnabled');
  eb.textContent=j.enabled?'AKTIF':'NONAKTIF';
  eb.className='badge '+(j.enabled?'on':'off');
  document.getElementById('fProc').textContent=j.child&&j.child.running
    ? 'jalan (pid '+j.child.pid+', start '+j.child.startedAt+', restart '+j.child.restarts+'×)'
    : (j.enabled?'berhenti / belum terkonfigurasi':'dimatikan via toggle');
  document.getElementById('fUpstream').textContent=j.configured
    ? (up.host+':'+up.port+' · '+up.security+'/'+up.type+' · sni '+up.sni)
    : 'belum terkonfigurasi — '+(j.notConfiguredReason||'-');
  document.getElementById('fLink').textContent=(j.linkMasked||'-')+' · sumber: '+(j.linkSource||'-');
  document.getElementById('fInbound').textContent=(j.inbounds||[]).map(function(i){ return i.protocol+' '+i.bind+':'+i.port+' '+(i.listening?'listen':'tidak listen'); }).join(' · ');
  document.getElementById('fBinary').textContent=(j.binaryVersion||j.binary||'-');
  document.getElementById('fError').textContent=j.lastError||'-';
  show(JSON.stringify(j,null,2));
}
async function refresh(btn){
  const r=await busy(btn||document.getElementById('btnStatus'),async()=>api('GET','status'));
  if(!r) return;
  if(!r.ok){ show('HTTP '+r.status+'\\n'+r.text); return; }
  render(r.json);
}
document.getElementById('btnStatus').onclick=(e)=>refresh(e.target);
document.getElementById('btnReload').onclick=async(e)=>{
  const r=await busy(e.target,async()=>api('POST','reload'));
  if(r){ if(r.ok) render(r.json); else show('HTTP '+r.status+'\\n'+r.text); }
};
document.getElementById('enabledToggle').addEventListener('change',async(e)=>{
  const on=e.target.checked;
  if(!on && !confirm('Matikan xray client? Proxy lokal 127.0.0.1 berhenti; project lain tidak bisa lewat proxy sampai dinyalakan lagi.')){ e.target.checked=true; return; }
  const r=await busy(e.target,async()=>api('POST','toggle',{enabled:on}));
  if(r){ if(r.ok) render(r.json); else { show('HTTP '+r.status+'\\n'+r.text); refresh(e.target); } }
});
document.getElementById('btnSaveLink').onclick=async(e)=>{
  const uri=document.getElementById('linkInput').value.trim();
  if(!uri){ show('Isi link vless:// dulu.'); return; }
  if(!confirm('Simpan link xray ini? Link divalidasi, lalu proses xray restart ke upstream baru.')) return;
  const r=await busy(e.target,async()=>api('POST','link',{uri:uri}));
  document.getElementById('linkInput').value='';
  if(r){ if(r.ok) render(r.json); else show('HTTP '+r.status+'\\n'+r.text); }
};
document.getElementById('btnClearLink').onclick=async(e)=>{
  if(!confirm('Hapus link tersimpan dari settings? Client kembali memakai /data/xray/client.txt.')) return;
  const r=await busy(e.target,async()=>api('POST','link',{uri:''}));
  if(r){ if(r.ok) render(r.json); else show('HTTP '+r.status+'\\n'+r.text); }
};
</script>
</body></html>`;

// Ringkasan efektif dari sumber saat ini TANPA nilai rahasia
// (tidak pernah memuat uuid/pbk/sid), untuk status/UI.
function effectiveSummary() {
  const src = loadSourceUri();
  if (src.error) {
    return { configured: false, reason: src.error, upstream: null, linkSource: null, linkMasked: null };
  }
  let parsed;
  try {
    parsed = parseVless(src.uri);
  } catch (err) {
    return { configured: false, reason: err.message, upstream: null, linkSource: src.from, linkMasked: null };
  }
  const hostDisp = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host;
  const linkMasked = `vless://••••@${hostDisp}:${parsed.port}`;
  if (parsed.placeholder) {
    return {
      configured: false,
      reason: `host upstream masih placeholder (${parsed.rawHost}) — ganti dengan IP/domain server di link, atau set XRAY_CLIENT_HOST`,
      upstream: publicSummary(parsed, src.from),
      linkSource: src.from,
      linkMasked,
    };
  }
  return {
    configured: true,
    reason: null,
    upstream: publicSummary(parsed, src.from),
    linkSource: src.via === 'settings' ? 'settings.json (link dari dashboard)'
      : src.via === 'env' ? 'env XRAY_CLIENT_URI'
        : src.from,
    linkMasked,
  };
}

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => {
      data += d;
      if (data.length > 65536) { req.destroy(); reject(new Error('body terlalu besar')); }
    });
    req.on('end', () => {
      if (!data.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(data)); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

async function statusPayload() {
  const sum = effectiveSummary();
  const bin = state.binary || findBinary();
  return {
    project: PROJECT,
    enabled: enabled(),
    configured: sum.configured,
    notConfiguredReason: sum.reason,
    upstream: state.upstream || sum.upstream,
    linkSource: sum.linkSource,
    linkMasked: sum.linkMasked,
    inbounds: inboundStatus(),
    binary: bin,
    binaryVersion: bin ? await binaryVersion(bin) : null,
    child: {
      running: Boolean(state.child && state.childPid && isPidAlive(state.childPid)),
      pid: state.childPid || null,
      startedAt: state.startedAt,
      restarts: state.restarts,
    },
    lastError: state.lastError,
    routing: (() => {
      const pid = readOcPid();
      const e = pid ? readEnviron(pid) : {};
      return {
        opencodePid: pid || null,
        opencodeHasProxyEnv: PROXY_ENV_KEYS.some((k) => Boolean(e[k])),
        desiredProxyActive: routingDesiredActive(),
        lastCycleAt: state.lastRoutingCycleAt ? new Date(state.lastRoutingCycleAt).toISOString() : null,
      };
    })(),
    watchSec: watchSec(),
    time: nowIso(),
  };
}

async function startServer() {
  const port = Number(process.env.PORT || 5058) || 5058;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const p = url.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && p === '/healthz') {
        sendJson(res, 200, {
          status: 'ok', project: PROJECT,
          configured: !state.notConfigured,
          running: Boolean(state.child && state.childPid && isPidAlive(state.childPid)),
          time: nowIso(),
        });
        return;
      }
      if (req.method === 'GET' && p === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(INDEX_HTML);
        return;
      }
      if (!isAuthorized(req)) {
        sendJson(res, 401, { error: 'token tidak valid / tidak diberikan' });
        return;
      }
      if (req.method === 'GET' && p === '/status') {
        sendJson(res, 200, await statusPayload());
        return;
      }
      if (req.method === 'POST' && p === '/reload') {
        await reconcile('http');
        await reconcileOpencodeRouting('reload');
        sendJson(res, 200, await statusPayload());
        return;
      }
      if (req.method === 'POST' && p === '/toggle') {
        const body = await readBodyJson(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'field "enabled" (boolean) wajib diisi' });
          return;
        }
        setEnabled(body.enabled);
        log(`toggle dashboard: client ${body.enabled ? 'DIAKTIFKAN' : 'DIMATIKAN'}`);
        await reconcile('toggle');
        await reconcileOpencodeRouting('toggle');
        sendJson(res, 200, await statusPayload());
        return;
      }
      if (req.method === 'POST' && p === '/link') {
        const body = await readBodyJson(req);
        if (typeof body.uri !== 'string') {
          sendJson(res, 400, { error: 'field "uri" (string vless://...) wajib diisi; kosongkan untuk menghapus link tersimpan' });
          return;
        }
        const uri = body.uri.trim();
        const settings = loadSettings();
        if (!uri) {
          if (process.env.XRAY_CLIENT_URI) {
            sendJson(res, 409, { error: 'link dikunci env XRAY_CLIENT_URI pada proses ini — unset env dulu untuk kembali ke client.txt' });
            return;
          }
          delete settings.XRAY_CLIENT_URI;
          writeSettings(settings);
          log('link tersimpan dihapus via dashboard — kembali ke client.txt');
          await reconcile('link-clear');
          await reconcileOpencodeRouting('link-clear');
          sendJson(res, 200, await statusPayload());
          return;
        }
        if (process.env.XRAY_CLIENT_URI) {
          sendJson(res, 409, { error: 'link dikunci env XRAY_CLIENT_URI pada proses ini — unset env dulu sebelum menyimpan link baru dari dashboard' });
          return;
        }
        if (!/^vless:\/\//i.test(uri)) {
          sendJson(res, 400, { error: 'link harus diawali vless://' });
          return;
        }
        let parsed;
        try {
          parsed = parseVless(uri);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        if (parsed.placeholder) {
          sendJson(res, 400, { error: `host masih placeholder (${parsed.rawHost}) — isi IP/domain server asli di link, atau set XRAY_CLIENT_HOST dulu` });
          return;
        }
        let bin;
        try {
          bin = await ensureBinary();
        } catch (err) {
          sendJson(res, 502, { error: `binary xray tidak tersedia: ${err.message}` });
          return;
        }
        let candObj;
        try {
          candObj = buildConfig(parsed);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        // Validasi dulu dengan xray run -test pada config kandidat;
        // link buruk tidak pernah disimpan dan tidak mengganggu proses jalan.
        const tmpCfg = path.join(clientDir(), `.linktest-${process.pid}.json`);
        fs.mkdirSync(clientDir(), { recursive: true, mode: 0o700 });
        const fd = fs.openSync(tmpCfg, 'w', 0o600);
        try { fs.writeSync(fd, `${JSON.stringify(candObj, null, 2)}\n`); } finally { fs.closeSync(fd); }
        const test = await execAsync(bin, ['run', '-test', '-c', tmpCfg], { env: xrayEnv(bin), timeoutMs: 20000 });
        try { fs.unlinkSync(tmpCfg); } catch {}
        if (test.code !== 0) {
          sendJson(res, 400, { error: `link ditolak xray: ${tail(test.stderr || test.stdout)}` });
          return;
        }
        settings.XRAY_CLIENT_URI = uri;
        writeSettings(settings);
        log(`link baru disimpan via dashboard -> ${parsed.host}:${parsed.port} security=${parsed.security || 'none'}`);
        await reconcile('link');
        await reconcileOpencodeRouting('link');
        sendJson(res, 200, await statusPayload());
        return;
      }
      sendJson(res, 404, { error: `route tidak ditemukan: ${req.method} ${p}` });
    } catch (err) {
      sendJson(res, 500, { error: String((err && err.message) || err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  log(`status HTTP listen http://127.0.0.1:${port}/ (bind loopback; rute publik /client-xray/ via front-proxy bila ROUTE=1 — endpoint status/toggle/link/reload butuh token, enabled=${enabled()})`);
  if (!authToken()) {
    log(process.env.ALLOW_NO_AUTH === '1'
      ? 'CATATAN: token HTTP kosong dan ALLOW_NO_AUTH=1 — endpoint terbuka.'
      : 'PERINGATAN: token HTTP kosong — endpoint /status, /toggle, /link, /reload dikunci (set XRAY_CLIENT_TOKEN/SERVER_TOKEN atau ALLOW_NO_AUTH=1).');
  }
  if (!isLoopback(bindAddr())) {
    log(`PERINGATAN: inbound proxy bind ke ${bindAddr()} (bukan loopback)`);
  }

  const watch = setInterval(() => {
    void reconcile('watch').then(() => reconcileOpencodeRouting('watch'));
  }, watchSec() * 1000);
  // Guard pidfile: watchdog entrypoint menimpa pidfile dengan pid spawn
  // gagal-bind tiap beberapa detik; kembalikan ke instance ber-proxy
  // kami (hanya tulis bila berbeda — diam agar tidak spam log).
  const pidfileGuard = setInterval(() => {
    if (shuttingDown || !state.ocPid || !isPidAlive(state.ocPid) || !pidCmdlineIncludes(state.ocPid, 'opencode')) return;
    if (readRawOcPid() !== state.ocPid && portListening(ocPort())) {
      try { fs.writeFileSync(ocPidFilePath(), `${state.ocPid}\n`); } catch {}
    }
  }, 2000);
  void reconcile('startup').then(() => reconcileOpencodeRouting('startup'));

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(watch);
    clearInterval(pidfileGuard);
    await stopChild();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref?.();
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
  return new Promise(() => {});
}

// --- CLI -----------------------------------------------------------------------

async function run(argv) {
  const cmd = argv[0] || 'serve';
  if (cmd === 'serve') {
    await startServer();
    return 0;
  }
  if (cmd === 'status' || cmd === 'gen') {
    const src = loadSourceUri();
    if (src.error) {
      console.log(JSON.stringify({ configured: false, error: src.error }, null, 2));
      return 1;
    }
    let parsed;
    try {
      parsed = parseVless(src.uri);
    } catch (err) {
      console.log(JSON.stringify({ configured: false, error: err.message }, null, 2));
      return 1;
    }
    if (parsed.placeholder) {
      console.log(JSON.stringify({
        configured: false,
        error: `host upstream masih placeholder (${parsed.rawHost}) — ganti di file sumber atau set XRAY_CLIENT_HOST`,
      }, null, 2));
      return 1;
    }
    const configObj = buildConfig(parsed);
    let configPath = path.join(clientDir(), 'config.json');
    if (cmd === 'gen') configPath = writeConfigFile(configObj);
    const bin = findBinary();
    console.log(JSON.stringify({
      configured: true,
      upstream: publicSummary(parsed, src.from),
      inbounds: inboundStatus(),
      binary: bin,
      binaryVersion: bin ? await binaryVersion(bin) : null,
      configPath: cmd === 'gen' ? configPath : '(belum ditulis — mode gen untuk menulis)',
      bindWarning: !isLoopback(bindAddr()) ? `bind ${bindAddr()} bukan loopback (open relay)` : null,
    }, null, 2));
    return 0;
  }
  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log([
      'Pakai: node main.js <serve|status|gen>',
      '  serve   HTTP status loopback + proses xray client (default, via npm start)',
      '  status  Tampilkan ringkasan konfigurasi efektif (tanpa secret)',
      '  gen     Generate config.json dari sumber saat ini, lalu tampilkan ringkasan',
    ].join('\n'));
    return 0;
  }
  console.error(`Perintah tidak dikenal: ${cmd}`);
  return 2;
}

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(`[${PROJECT}] FATAL: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
}

module.exports = { run, buildConfig, parseVless };
