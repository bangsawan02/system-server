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
  if (override) return { uri: override, from: 'XRAY_CLIENT_URI (env/settings)' };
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
  return { uri: m[0], from: p };
}

function parseVless(uri) {
  const m = String(uri).match(/^vless:\/\/([^@]+)@([^:/?#\s]+):(\d+)\??([^#\s]*)/);
  if (!m) throw new Error('URI vless tidak valid (format vless://uuid@host:port?...)');
  const q = new URLSearchParams(m[4] || '');
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  const rawHost = dec(m[2]);
  const placeholder = !rawHost || rawHost.startsWith('<') || /SERVER_IP_OR_DOMAIN/i.test(rawHost);
  const hostOverride = cfg('XRAY_CLIENT_HOST', '').trim();
  const host = hostOverride || rawHost;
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
};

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

async function stopChild() {
  const child = state.child;
  if (!child) return;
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
  const binDir = path.dirname(bin);
  const childEnv = { ...process.env };
  if (fs.existsSync(path.join(binDir, 'geoip.dat'))) {
    childEnv.XRAY_LOCATION_ASSET = binDir;
  }

  const test = await execAsync(bin, ['run', '-test', '-c', cfgPath], { env: childEnv, timeoutMs: 20000 });
  if (test.code !== 0) {
    state.lastError = `xray run -test gagal: ${tail(test.stderr || test.stdout)}`;
    log(`config baru ditolak xray (${reason}): ${state.lastError} — proses lama tetap berjalan bila ada`);
    return;
  }

  if (state.child) await stopChild();

  const child = spawn(bin, ['run', '-c', cfgPath], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.child = child;
  state.childPid = child.pid || 0;
  state.configHash = hash;
  state.startedAt = nowIso();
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

  child.on('exit', (code, signal) => {
    if (state.child === child) {
      state.child = null;
      state.childPid = 0;
    }
    if (shuttingDown || state.intentionalStop) return;
    log(`proses xray berhenti (code=${code} signal=${signal || '-'}), mencoba lagi dalam 3s...`);
    setTimeout(() => { void reconcile('child-exit'); }, 3000).unref?.();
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

// --- HTTP status (loopback saja) ----------------------------------------------

function isAuthorized(req) {
  const token = authToken();
  if (!token) return true;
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
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:720px;padding:0 1rem;color:#17212b}
code{background:#eef2f7;padding:1px 5px;border-radius:4px}
button{padding:.5rem 1rem;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;margin-right:.5rem}
input{padding:.45rem;border:1px solid #cbd5e1;border-radius:6px;min-width:280px}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;white-space:pre-wrap;overflow:auto}
</style></head><body>
<h1>Xray Client — proxy lokal ke server Xray</h1>
<p>HTTP proxy <code>127.0.0.1:${18080}</code> &middot; SOCKS <code>127.0.0.1:18082</code>
(port mengikuti XRAY_CLIENT_HTTP_PORT/SOCKS_PORT). Pakai dari project lain:
<code>HTTPS_PROXY=http://127.0.0.1:18080</code>.</p>
<label>Token (bila SERVER_TOKEN diatur)<br><input id="tok" type="password"></label>
<p><button id="btnStatus">Muat status</button><button id="btnReload">Muat ulang dari client.txt</button></p>
<pre id="out">Belum ada output.</pre>
<script>
const out=document.getElementById('out'), tok=document.getElementById('tok');
async function call(m,p){ const r=await fetch(p,{method:m,headers:{'Authorization':'Bearer '+tok.value}}); return r.status+' '+await r.text(); }
async function busy(b,f){ b.disabled=true; try{ out.textContent=await f(); }catch(e){ out.textContent='Gagal: '+e.message; } b.disabled=false; }
document.getElementById('btnStatus').onclick=(e)=>busy(e.target,()=>call('GET','status'));
document.getElementById('btnReload').onclick=(e)=>busy(e.target,()=>call('POST','reload'));
</script>
</body></html>`;

async function statusPayload() {
  return {
    project: PROJECT,
    configured: !state.notConfigured,
    notConfiguredReason: state.notConfigured,
    upstream: state.upstream,
    inbounds: inboundStatus(),
    binary: state.binary,
    binaryVersion: state.binary ? await binaryVersion(state.binary) : null,
    child: {
      running: Boolean(state.child && state.childPid && isPidAlive(state.childPid)),
      pid: state.childPid || null,
      startedAt: state.startedAt,
      restarts: state.restarts,
    },
    lastError: state.lastError,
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
  log(`status HTTP listen http://127.0.0.1:${port}/ (loopback saja, tanpa route front-proxy)`);
  if (!authToken()) {
    log('CATATAN: token HTTP kosong — di bawah manager, NEED_TOKEN=1 mengisinya dari SERVER_TOKEN.');
  }
  if (!isLoopback(bindAddr())) {
    log(`PERINGATAN: inbound proxy bind ke ${bindAddr()} (bukan loopback)`);
  }

  const watch = setInterval(() => { void reconcile('watch'); }, watchSec() * 1000);
  void reconcile('startup');

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(watch);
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
