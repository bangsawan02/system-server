#!/usr/bin/env node
'use strict';

/* ============================================================================
 * node-project/manager.js — Process Manager Native (Node.js + npm)
 *
 * Menggantikan Podman + image bersama (Containerfile.shared / ss-shared.tar.gz).
 * Menjalankan semua subfolder di projects/node-project/ langsung sebagai proses
 * native (tanpa daemon container, tanpa pull/build/import image).
 *
 * Perintah:
 *   node manager.js start            Jalankan supervisor loop (default)
 *   node manager.js reload           Kirim SIGHUP agar langsung scan ulang
 *   node manager.js restart [nama]   Restart satu proyek (atau semua)
 *   node manager.js stop             Hentikan supervisor & semua proses anak
 *   node manager.js status [--json]  Tampilkan status proyek
 *   node manager.js logs [nama]      Tampilkan tail log proyek
 * ============================================================================ */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPT_DIR = __dirname;
const REPO_DIR = process.env.SYSTEM_REPO_DIR || path.resolve(SCRIPT_DIR, '..', '..');
const PROJECTS_DIR = path.join(REPO_DIR, 'projects', 'node-project');
const STATE_DIR = process.env.CONTAINER_STATE_DIR || '/data/container-runtime';
const TOOLCHAIN_DIR = process.env.TOOLCHAIN_DIR || '/data/toolchains';
const RUN_DIR = path.join(STATE_DIR, 'run');
const LOGS_DIR = path.join(STATE_DIR, 'logs');
const ROUTES_DIR = path.join(STATE_DIR, 'routes');
const ROUTES_FILE = path.join(ROUTES_DIR, 'routes.json');
const STATUS_FILE = path.join(STATE_DIR, 'status.json');
const MANAGER_PID_FILE = path.join(RUN_DIR, 'manager.pid');
const SUPERVISOR_HASH_FILE = path.join(STATE_DIR, 'run-supervisor.sha256');
const NATIVE_FP_PID_FILE = path.join(STATE_DIR, 'native-front-proxy.pid');
const NATIVE_FP_HASH_FILE = path.join(STATE_DIR, 'native-front-proxy.sha256');
const NATIVE_FP_PORT_FILE = path.join(STATE_DIR, 'native-front-proxy.port');
const OPENCODE_PID_FILE = process.env.OPENCODE_PID_FILE || '/data/opencode/opencode.pid';
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT || 4096) || 4096;
const PROTECTED_PROJECTS = new Set(['opencode']);
const CORE_PROXY_PROJECTS = new Set(['gateway', 'front-proxy']);
const SUPERVISOR_LOG_FILE = path.join(LOGS_DIR, 'manager.log');

const ENABLE_PROJECTS = (process.env.ENABLE_PROJECTS ?? process.env.ENABLE_PROJECT_CONTAINERS ?? '1') === '1';
const ENABLE_PINGY = (process.env.ENABLE_PINGY ?? '1') === '1';
const SCAN_INTERVAL_MS = Math.max(1000, Number(process.env.MANAGER_INTERVAL_MS || 5000) || 5000);
const MAX_HASH_FILE_SIZE = 10 * 1024 * 1024;
const PROJECT_NAME_RE = /^[a-z0-9_-]+$/;
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.cache', 'data', 'run', 'bin']);
const RESERVED_EXACT = new Set([
  '/oc', '/api', '/repo', '/files', '/exec', '/run', '/info',
  '/tools', '/health', '/healthz', '/login', '/logout', '/dashboard',
]);
const RESERVED_PREFIXES = ['/oc/', '/api/', '/repo/', '/files/'];

// Runtime state in supervisor process
const children = new Map(); // name -> { child, pid, port, route, spec, command, startedAt, restarts, failCount, nextRetryAt, lastError, external }
let shuttingDown = false;
let reloadRequested = false;
let scanning = false;

function ensureDirs() {
  for (const d of [STATE_DIR, RUN_DIR, LOGS_DIR, ROUTES_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch {}
  }
}

function log(msg) {
  const line = `[node-project] ${msg}\n`;
  try { process.stderr.write(line); } catch {}
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.appendFileSync(SUPERVISOR_LOG_FILE, `${new Date().toISOString()} ${line}`);
  } catch {}
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function readText(filePath) {
  try { return fs.readFileSync(filePath, 'utf8').trim(); } catch { return ''; }
}

function sha256String(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function sha256File(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return '';
  }
}

function writeSupervisorHash() {
  const parts = [];
  for (const rel of ['run.sh', 'manager.js', 'package.json']) {
    const p = path.join(PROJECTS_DIR, rel);
    if (fs.existsSync(p)) {
      const h = sha256File(p);
      if (h) parts.push(`${h}  ${p}\n`);
    }
  }
  if (parts.length > 0) {
    try { writeAtomic(SUPERVISOR_HASH_FILE, `${sha256String(parts.join(''))}\n`); } catch {}
  }
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const statPath = `/proc/${pid}/stat`;
    if (fs.existsSync(statPath)) {
      const s = fs.readFileSync(statPath, 'utf8');
      const idx = s.lastIndexOf(')');
      if (idx !== -1) {
        const state = s.slice(idx + 2, idx + 3);
        if (state === 'Z') return false;
      }
      return true;
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidCmdlineIncludes(pid, needle) {
  if (!isPidAlive(pid)) return false;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmd.includes(needle);
  } catch {
    return true;
  }
}

function readManagerPid() {
  const raw = readText(MANAGER_PID_FILE);
  const pid = Number.parseInt(raw, 10);
  if (Number.isInteger(pid) && pid > 0 && pidCmdlineIncludes(pid, 'manager.js')) {
    return pid;
  }
  return 0;
}

function isPortListening(port) {
  const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const suffix = `:${hex}`;
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].trim().split(/\s+/);
        if (cols.length >= 4 && cols[1].endsWith(suffix) && cols[3] === '0A') {
          return true;
        }
      }
    } catch {}
  }
  return false;
}

function isReservedRoute(rp) {
  if (RESERVED_EXACT.has(rp)) return true;
  return RESERVED_PREFIXES.some((p) => rp.startsWith(p));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function killProcessGroup(pid, graceMs = 5000) {
  if (!isPidAlive(pid)) return;
  try { process.kill(-pid, 'SIGTERM'); } catch {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(150);
  }
  if (!isPidAlive(pid)) return;
  try { process.kill(-pid, 'SIGKILL'); } catch {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline && isPidAlive(pid)) {
    await sleep(100);
  }
}

async function stopNativeFrontProxy() {
  const pid = Number.parseInt(readText(NATIVE_FP_PID_FILE), 10);
  if (Number.isInteger(pid) && pid > 0 && pidCmdlineIncludes(pid, 'front-proxy.py')) {
    log(`menghentikan front-proxy bootstrap (pid ${pid}) — digantikan versi repo terbaru`);
    try { process.kill(pid, 'SIGTERM'); } catch {}
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await sleep(150);
    }
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
  for (const f of [NATIVE_FP_PID_FILE, NATIVE_FP_HASH_FILE, NATIVE_FP_PORT_FILE]) {
    try { fs.unlinkSync(f); } catch {}
  }
}

function checkNativeFrontProxy(dir, desiredPort, forceRestart) {
  if (forceRestart) return 0;
  const pid = Number.parseInt(readText(NATIVE_FP_PID_FILE), 10);
  if (!Number.isInteger(pid) || pid <= 0 || !pidCmdlineIncludes(pid, 'front-proxy.py')) {
    return 0;
  }
  const runningHash = readText(NATIVE_FP_HASH_FILE);
  const runningPort = Number.parseInt(readText(NATIVE_FP_PORT_FILE), 10);
  const repoHash = sha256File(path.join(dir, 'front-proxy.py'));
  if (runningHash && repoHash && runningHash === repoHash && runningPort === desiredPort) {
    return pid;
  }
  return 0;
}

function readProjectMeta(dir) {
  const meta = {
    port: null,
    route: false,
    routePath: '',
    enable: true,
    needToken: false,
    command: '',
    npmInstall: true,
  };
  const envFile = path.join(dir, 'project.env');
  if (!fs.existsSync(envFile)) return meta;
  let content = '';
  try { content = fs.readFileSync(envFile, 'utf8'); } catch { return meta; }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    switch (k) {
      case 'PORT':
        if (/^\d+$/.test(v)) meta.port = Number(v);
        break;
      case 'ROUTE':
        meta.route = v === '1';
        break;
      case 'ROUTE_PATH':
        if (v.startsWith('/') && !/["\s\\]/.test(v)) meta.routePath = v;
        break;
      case 'ENABLE':
        if (v === '0') meta.enable = false;
        break;
      case 'NEED_TOKEN':
        if (v === '1') meta.needToken = true;
        break;
      case 'NPM_INSTALL':
        if (v === '0') meta.npmInstall = false;
        break;
      case 'COMMAND':
        meta.command = v;
        break;
    }
  }
  return meta;
}

function computeProjectHash(dir, rootDir = dir) {
  const files = [];
  function walk(cur) {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (EXCLUDED_DIRS.has(ent.name)) continue;
        if (rel === 'gateway/opencode' || rel === 'opencode') continue;
        walk(full);
      } else if (ent.isFile()) {
        if (ent.name.endsWith('.log') || ent.name.endsWith('.pyc') || ent.name.endsWith('.sock')) continue;
        if (rel === 'xray/xray' || rel === 'xray') continue;
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size >= MAX_HASH_FILE_SIZE) continue;
        files.push({ rel, full });
      }
    }
  }
  walk(dir);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    hash.update(`${f.rel}=${sha256File(f.full)}\n`);
  }
  return hash.digest('hex');
}

function findJsEntry(dir) {
  for (const cand of ['main.js', 'app.js', 'index.js', 'server.js']) {
    if (fs.existsSync(path.join(dir, cand))) return cand;
  }
  return '';
}

function findPyEntry(dir) {
  for (const cand of ['main.py', 'app.py', 'entry.py']) {
    if (fs.existsSync(path.join(dir, cand))) return cand;
  }
  try {
    const pyFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.py')).sort();
    if (pyFiles.length > 0) return pyFiles[0];
  } catch {}
  return '';
}

function resolveProjectCommand(name, dir, port, meta) {
  // Semua proyek dijalankan lewat npm start jika memiliki package.json
  // (termasuk front-proxy, gateway, pingy/host-tunnel, xray, dan proyek baru).
  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    let pkg = null;
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch {}
    if (pkg && pkg.scripts && pkg.scripts.start) {
      return { cmd: 'npm', args: ['start'], usesNpm: true };
    }
    const entry = findJsEntry(dir);
    if (entry) {
      return { cmd: process.execPath, args: [path.join(dir, entry)], usesNpm: true };
    }
  }
  if (meta.command) {
    return { cmd: 'sh', args: ['-c', meta.command], usesNpm: false };
  }
  if (name === 'front-proxy') {
    return { cmd: 'python3', args: [path.join(dir, 'front-proxy.py')], usesNpm: false };
  }
  if (name === 'gateway') {
    return { cmd: 'python3', args: [path.join(dir, 'main.py')], usesNpm: false };
  }
  if (name === 'pingy') {
    return { cmd: process.execPath, args: [path.join(dir, 'pingy.js'), '--serve', '--listen', `0.0.0.0:${port}`], usesNpm: false };
  }
  if (name === 'xray') {
    return { cmd: 'sh', args: [path.join(dir, 'run.sh')], usesNpm: false };
  }
  if (fs.existsSync(path.join(dir, 'run.sh'))) {
    const sh = fs.existsSync('/bin/bash') ? 'bash' : 'sh';
    return { cmd: sh, args: [path.join(dir, 'run.sh')], usesNpm: false };
  }
  const pyEntry = findPyEntry(dir);
  if (pyEntry) {
    return { cmd: 'python3', args: [path.join(dir, pyEntry)], usesNpm: false };
  }
  const jsEntry = findJsEntry(dir);
  if (jsEntry) {
    return { cmd: process.execPath, args: [path.join(dir, jsEntry)], usesNpm: false };
  }
  return null;
}

function resolvePort(name, meta) {
  const upper = name.toUpperCase().replace(/-/g, '_');
  const envPortRaw = process.env[`${upper}_PORT`] || '';
  if (/^\d+$/.test(envPortRaw)) return Number(envPortRaw);
  if (name === 'front-proxy' && /^\d+$/.test(process.env.PORT || '')) {
    return Number(process.env.PORT);
  }
  if (meta.port) return meta.port;
  switch (name) {
    case 'gateway': return 5055;
    case 'xray': return 443;
    case 'pingy': return 5056;
    case 'front-proxy': return 8000;
    default: return null;
  }
}

function buildProjectEnv(name, port, meta) {
  const upper = name.toUpperCase().replace(/-/g, '_');
  const env = { ...process.env };
  env.PORT = String(port);
  env[`${upper}_PORT`] = String(port);

  // Batasi penerusan token hanya untuk proyek yang membutuhkannya.
  let tokenVal = '';
  const tokenEnv = `${upper}_TOKEN`;
  if (name === 'pingy' || meta.needToken) {
    tokenVal = process.env[tokenEnv] || process.env.SERVER_TOKEN || '';
    env[tokenEnv] = tokenVal;
  }

  let extras = '';
  if (name === 'gateway') {
    env.OPENCODE_UPSTREAM = process.env.OPENCODE_UPSTREAM || 'http://127.0.0.1:4096';
    env.GATEWAY_SKIP_OPENCODE_DOWNLOAD = '1';
    extras = `OPENCODE_UPSTREAM=${env.OPENCODE_UPSTREAM} GATEWAY_SKIP_OPENCODE_DOWNLOAD=1`;
  } else if (name === 'xray') {
    const xrayDataDir = process.env.XRAY_DATA_DIR || '/data/xray';
    env.XRAY_DATA_DIR = xrayDataDir;
    env.TOOLCHAIN_DIR = TOOLCHAIN_DIR;
    try { fs.mkdirSync(xrayDataDir, { recursive: true }); } catch {}
    try { fs.mkdirSync(path.join(TOOLCHAIN_DIR, 'xray'), { recursive: true }); } catch {}
    extras = `XRAY_DATA_DIR=${xrayDataDir} TOOLCHAIN_DIR=${TOOLCHAIN_DIR}`;
  } else if (name === 'pingy') {
    // Endpoint publik tunnel pingy sekarang host ini sendiri
    // (TUNNEL_PUBLIC_HOST/TUNNEL_BIND_HOST), bukan a.pinggy.io. Sertakan
    // nilai yang benar-benar berubah dalam spec string (extras) agar
    // manager me-restart proyek ini saja bila diubah.
    const tun = [
      ['TUNNEL_PUBLIC_HOST', process.env.TUNNEL_PUBLIC_HOST || process.env.TUNNEL_HOST || process.env.PUBLIC_HOST || ''],
      ['TUNNEL_BIND_HOST', process.env.TUNNEL_BIND_HOST || ''],
      ['TUNNEL_SSH_PORT', process.env.TUNNEL_SSH_PORT || ''],
      ['TUNNEL_SSH_USER', process.env.TUNNEL_SSH_USER || ''],
    ].filter(([, v]) => v !== '');
    for (const [k, v] of tun) env[k] = v;
    extras = tun.map(([k, v]) => `${k}=${v}`).join(' ');
  } else if (name === 'front-proxy') {
    let xrayPort = process.env.XRAY_PORT || '';
    if (!/^\d+$/.test(xrayPort)) {
      const xMeta = readProjectMeta(path.join(PROJECTS_DIR, 'xray'));
      xrayPort = xMeta.port ? String(xMeta.port) : '443';
    }
    env.FRONT_PORT = String(port);
    env.GATEWAY_PORT = process.env.GATEWAY_PORT || '5055';
    env.SYSTEM_PORT = process.env.SYSTEM_PORT || '8001';
    env.ROUTES_FILE = ROUTES_FILE;
    env.XRAY_PORT = xrayPort;
    const fpHosts = [
      ['OPENCODE_HOSTS', process.env.OPENCODE_HOSTS || ''],
      ['HOME_HOSTS', process.env.HOME_HOSTS || ''],
      ['PROJECT_HOST_MAP', process.env.PROJECT_HOST_MAP || ''],
    ].filter(([, v]) => v !== '');
    for (const [k, v] of fpHosts) env[k] = v;
    const fpHostsText = fpHosts.map(([k, v]) => `${k}=${v}`).join(' ');
    extras = `FRONT_PORT=${port} GATEWAY_PORT=${env.GATEWAY_PORT} SYSTEM_PORT=${env.SYSTEM_PORT} ROUTES_FILE=${ROUTES_FILE} XRAY_PORT=${xrayPort}${fpHostsText ? ' ' + fpHostsText : ''}`;
  }

  const tokenHash = tokenVal ? sha256String(tokenVal) : '';
  return { env, extras, tokenHash };
}

function ensureNpmDeps(name, dir, logFile, env) {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return true;
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch { return true; }
  const hasDeps = (pkg.dependencies && Object.keys(pkg.dependencies).length > 0);
  if (!hasDeps) return true;

  const lockPath = path.join(dir, 'package-lock.json');
  const depHash = sha256String(
    sha256File(pkgPath) + '|' + (fs.existsSync(lockPath) ? sha256File(lockPath) : '')
  );
  const hashFile = path.join(STATE_DIR, `npm-hash-${name}`);
  const nodeModulesDir = path.join(dir, 'node_modules');
  if (fs.existsSync(nodeModulesDir) && readText(hashFile) === depHash) {
    return true;
  }

  log(`menjalankan npm install untuk ${name} ...`);
  try {
    fs.appendFileSync(logFile, `\n--- [${new Date().toISOString()}] npm install --omit=dev --no-audit --no-fund ---\n`);
  } catch {}
  const res = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 180000,
  });
  try {
    if (res.stdout) fs.appendFileSync(logFile, res.stdout);
    if (res.stderr) fs.appendFileSync(logFile, res.stderr);
  } catch {}
  if (res.status !== 0) {
    log(`npm install gagal untuk ${name} (exit ${res.status}), lihat ${logFile}`);
    return false;
  }
  try { writeAtomic(hashFile, `${depHash}\n`); } catch {}
  log(`npm install selesai untuk ${name}`);
  return true;
}

function consumeRestartFlags() {
  const restartAllFile = path.join(STATE_DIR, 'restart-all.flag');
  const restartProjectsFile = path.join(STATE_DIR, 'restart-projects.flag');
  let restartAll = false;
  let restartProjects = false;
  if (fs.existsSync(restartAllFile)) {
    restartAll = true;
    try { fs.unlinkSync(restartAllFile); } catch {}
  }
  if (fs.existsSync(restartProjectsFile)) {
    restartProjects = true;
    try { fs.unlinkSync(restartProjectsFile); } catch {}
  }
  const names = new Set();
  try {
    for (const f of fs.readdirSync(STATE_DIR)) {
      if (f.startsWith('restart-') && f.endsWith('.flag') && f !== 'restart-all.flag' && f !== 'restart-projects.flag') {
        names.add(f.slice('restart-'.length, -'.flag'.length));
        try { fs.unlinkSync(path.join(STATE_DIR, f)); } catch {}
      }
    }
  } catch {}
  return { restartAll, restartProjects, names };
}

function writeRoutesFile(routesObj) {
  const sorted = {};
  for (const k of Object.keys(routesObj).sort()) sorted[k] = routesObj[k];
  const json = JSON.stringify(sorted);
  if (readText(ROUTES_FILE) !== json) {
    try {
      writeAtomic(ROUTES_FILE, `${json}\n`);
      log(`routes.json diperbarui: ${json}`);
    } catch {}
  }
}

function getProtectedServicesStatus() {
  const rawPid = readText(OPENCODE_PID_FILE);
  const pid = Number.parseInt(rawPid, 10);
  const alive = Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
  const listening = isPortListening(OPENCODE_PORT);
  return {
    opencode: {
      protected: true,
      pid: alive ? pid : null,
      running: alive || listening,
      port: OPENCODE_PORT,
      note: 'terisolasi (tidak ikut mati saat npm restart/stop)',
    },
  };
}

function writeStatusFile() {
  const projects = {};
  for (const [name, entry] of children.entries()) {
    const alive = entry.pid > 0 && isPidAlive(entry.pid);
    projects[name] = {
      pid: entry.pid || null,
      running: alive,
      external: Boolean(entry.external),
      port: entry.port,
      route: entry.route || null,
      command: entry.command,
      startedAt: entry.startedAt,
      restarts: entry.restarts || 0,
      lastError: entry.lastError || null,
    };
  }
  const payload = {
    managerPid: process.pid,
    updatedAt: new Date().toISOString(),
    repoDir: REPO_DIR,
    protected: getProtectedServicesStatus(),
    projects,
  };
  try { writeAtomic(STATUS_FILE, JSON.stringify(payload, null, 2) + '\n'); } catch {}
}

async function stopProject(name, reason) {
  const entry = children.get(name);
  if (!entry) return;
  if (entry.external) {
    children.delete(name);
    return;
  }
  if (entry.pid && isPidAlive(entry.pid)) {
    log(`menghentikan ${name} (pid ${entry.pid})${reason ? ': ' + reason : ''}`);
    await killProcessGroup(entry.pid);
  }
  children.delete(name);
  try { fs.unlinkSync(path.join(RUN_DIR, `${name}.pid`)); } catch {}
}

async function reconcile() {
  if (scanning || shuttingDown) return;
  scanning = true;
  try {
    ensureDirs();
    const { restartAll, restartProjects, names: restartNames } = consumeRestartFlags();
    const desired = new Set();
    const routes = {};
    const usedPorts = new Map();

    if (ENABLE_PROJECTS && fs.existsSync(PROJECTS_DIR)) {
      let entries = [];
      try { entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch {}
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const name = ent.name;
        if (!PROJECT_NAME_RE.test(name)) continue;
        // OpenCode istimewa: dikelola terpisah oleh entrypoint.sh (setsid),
        // tidak pernah disentuh, dihentikan, atau direstart oleh npm/manager.js.
        if (PROTECTED_PROJECTS.has(name)) continue;

        const dir = path.join(PROJECTS_DIR, name);
        const meta = readProjectMeta(dir);
        if (!meta.enable) continue;
        if (name === 'pingy' && !ENABLE_PINGY) continue;

        const port = resolvePort(name, meta);
        if (!port) {
          log(`proyek ${name} tidak punya PORT (env ${name.toUpperCase().replace(/-/g, '_')}_PORT atau project.env PORT), dilewati`);
          continue;
        }

        desired.add(name);

        let routePath = '';
        if (usedPorts.has(port) && usedPorts.get(port) !== name) {
          log(`peringatan: port ${port} bentrok antara ${usedPorts.get(port)} dan ${name}`);
        } else {
          usedPorts.set(port, name);
          if (meta.route) {
            let rp = meta.routePath || `/${name}`;
            while (rp.length > 1 && rp.endsWith('/')) rp = rp.slice(0, -1);
            if (isReservedRoute(rp)) {
              log(`peringatan: route ${rp} adalah path terlarang, tidak didaftarkan`);
            } else {
              routePath = rp;
            }
          }
        }

        const cmdSpec = resolveProjectCommand(name, dir, port, meta);
        if (!cmdSpec) {
          log(`proyek ${name}: tidak ada command yang bisa diturunkan (tambah package.json/run.sh/*.py/*.js atau COMMAND= di project.env)`);
          continue;
        }

        const { env, extras, tokenHash } = buildProjectEnv(name, port, meta);
        const cmdText = [cmdSpec.cmd, ...cmdSpec.args].join(' ');
        const projHash = computeProjectHash(dir);
        const spec = sha256String(`${name}|${port}|${tokenHash}|${projHash}|${extras}|${cmdText}`);
        const forceRestart = restartAll || restartNames.has(name) || (restartProjects && !CORE_PROXY_PROJECTS.has(name));
        const existing = children.get(name);
        const isAlive = existing && existing.pid > 0 && isPidAlive(existing.pid);

        // Front-proxy handoff mulus: bila bootstrap native dari entrypoint
        // sudah menjalankan kode & port yang sama persis, jangan restart.
        if (name === 'front-proxy' && (!isAlive || existing.external)) {
          const bootPid = checkNativeFrontProxy(dir, port, forceRestart);
          if (bootPid > 0) {
            children.set(name, {
              child: null,
              pid: bootPid,
              port,
              route: routePath,
              spec,
              command: cmdText,
              startedAt: existing ? existing.startedAt : new Date().toISOString(),
              restarts: existing ? existing.restarts : 0,
              failCount: 0,
              nextRetryAt: 0,
              lastError: null,
              external: true,
            });
            if (routePath) routes[routePath] = port;
            continue;
          }
        }

        if (isAlive && existing.spec === spec && !forceRestart) {
          if (routePath) routes[routePath] = port;
          continue;
        }

        // Backoff saat gagal berulang (direset bila spec berubah atau restart paksa).
        const specChanged = existing && existing.spec !== spec;
        if (!forceRestart && !specChanged && existing && existing.nextRetryAt > Date.now()) {
          if (routePath && isAlive) routes[routePath] = port;
          continue;
        }

        const restarts = existing ? (existing.restarts || 0) + 1 : 0;
        const prevFails = (forceRestart || specChanged) ? 0 : ((existing && existing.failCount) || 0);

        if (existing) {
          if (existing.external && name === 'front-proxy') {
            await stopNativeFrontProxy();
            children.delete(name);
          } else {
            const reason = forceRestart ? 'restart diminta' : (specChanged ? 'kode/konfigurasi berubah' : 'proses berhenti');
            await stopProject(name, reason);
          }
        } else if (name === 'front-proxy') {
          await stopNativeFrontProxy();
        }

        if (isPortListening(port)) {
          log(`proyek ${name} dilewati sementara: port ${port} sudah dipakai proses lain`);
          children.set(name, {
            child: null,
            pid: 0,
            port,
            route: routePath,
            spec,
            command: cmdText,
            startedAt: null,
            restarts,
            failCount: prevFails + 1,
            nextRetryAt: Date.now() + 10000,
            lastError: `port ${port} sudah dipakai`,
            external: false,
          });
          continue;
        }

        const logFile = path.join(LOGS_DIR, `${name}.log`);
        if (cmdSpec.usesNpm && meta.npmInstall) {
          const okDeps = ensureNpmDeps(name, dir, logFile, env);
          if (!okDeps) {
            const fails = prevFails + 1;
            const backoffSec = Math.min(60, fails * 10);
            children.set(name, {
              child: null,
              pid: 0,
              port,
              route: routePath,
              spec,
              command: cmdText,
              startedAt: null,
              restarts,
              failCount: fails,
              nextRetryAt: Date.now() + backoffSec * 1000,
              lastError: 'npm install gagal',
              external: false,
            });
            continue;
          }
        }

        let logFd = null;
        try {
          logFd = fs.openSync(logFile, 'a', 0o640);
          fs.writeSync(logFd, `\n--- [${new Date().toISOString()}] start ${name} (port ${port}): ${cmdText} ---\n`);
        } catch (err) {
          log(`gagal membuka log ${logFile}: ${err.message}`);
        }

        log(`menjalankan ${name} (port ${port}): ${cmdText}`);
        let child;
        try {
          child = spawn(cmdSpec.cmd, cmdSpec.args, {
            cwd: dir,
            env,
            detached: true,
            stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
          });
        } catch (err) {
          if (logFd !== null) try { fs.closeSync(logFd); } catch {}
          const fails = prevFails + 1;
          const backoffSec = Math.min(60, fails * 5);
          log(`gagal spawn ${name}: ${err.message}`);
          children.set(name, {
            child: null,
            pid: 0,
            port,
            route: routePath,
            spec,
            command: cmdText,
            startedAt: null,
            restarts,
            failCount: fails,
            nextRetryAt: Date.now() + backoffSec * 1000,
            lastError: err.message,
            external: false,
          });
          continue;
        }
        if (logFd !== null) try { fs.closeSync(logFd); } catch {}

        const startedAtMs = Date.now();
        const stateEntry = {
          child,
          pid: child.pid || 0,
          port,
          route: routePath,
          spec,
          command: cmdText,
          startedAt: new Date(startedAtMs).toISOString(),
          restarts,
          failCount: prevFails,
          nextRetryAt: 0,
          lastError: null,
          external: false,
        };
        children.set(name, stateEntry);
        try { writeAtomic(path.join(RUN_DIR, `${name}.pid`), `${child.pid}\n`); } catch {}

        child.on('exit', (code, signal) => {
          const cur = children.get(name);
          if (!cur || cur.pid !== stateEntry.pid) return;
          if (shuttingDown) return;
          const uptimeMs = Date.now() - startedAtMs;
          const fails = uptimeMs > 60000 ? 1 : (cur.failCount || 0) + 1;
          const backoffSec = Math.min(60, fails * 5);
          cur.pid = 0;
          cur.child = null;
          cur.failCount = fails;
          cur.nextRetryAt = Date.now() + backoffSec * 1000;
          cur.lastError = `exit code=${code} signal=${signal || '-'}`;
          log(`${name} berhenti (code=${code}, signal=${signal || '-'}), coba lagi dalam ${backoffSec}d`);
          writeStatusFile();
        });

        child.on('error', (err) => {
          const cur = children.get(name);
          if (!cur || cur.pid !== stateEntry.pid) return;
          cur.pid = 0;
          cur.child = null;
          cur.failCount = (cur.failCount || 0) + 1;
          cur.nextRetryAt = Date.now() + 10000;
          cur.lastError = err.message;
          log(`error pada ${name}: ${err.message}`);
          writeStatusFile();
        });

        try { writeAtomic(path.join(STATE_DIR, `project-${name}.spec`), `${spec}\n`); } catch {}
        if (routePath) routes[routePath] = port;
        log(`${name} berjalan (pid ${child.pid})`);
      }
    }

    // Hentikan proyek yatim (folder dihapus / ENABLE=0)
    for (const name of [...children.keys()]) {
      if (!desired.has(name)) {
        await stopProject(name, 'proyek tidak lagi aktif');
        try { fs.unlinkSync(path.join(STATE_DIR, `project-${name}.spec`)); } catch {}
      }
    }

    writeRoutesFile(routes);
    writeStatusFile();
  } finally {
    scanning = false;
  }
}

async function cmdStart() {
  ensureDirs();
  const existingPid = readManagerPid();
  if (existingPid > 0 && existingPid !== process.pid) {
    log(`instance lain sudah berjalan (pid ${existingPid}), keluar`);
    return;
  }

  writeAtomic(MANAGER_PID_FILE, `${process.pid}\n`);
  writeSupervisorHash();
  log(`process manager aktif (pid ${process.pid}, repo ${PROJECTS_DIR}, state ${STATE_DIR})`);

  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`menerima ${sig}, menghentikan semua proyek ...`);
    for (const name of [...children.keys()]) {
      await stopProject(name, 'shutdown');
    }
    try { fs.unlinkSync(MANAGER_PID_FILE); } catch {}
    writeStatusFile();
    process.exit(0);
  };

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGHUP', () => {
    reloadRequested = true;
    log('menerima SIGHUP — scan ulang proyek segera');
  });

  await reconcile();

  while (!shuttingDown) {
    let waited = 0;
    while (waited < SCAN_INTERVAL_MS && !shuttingDown && !reloadRequested) {
      await sleep(250);
      waited += 250;
    }
    if (shuttingDown) break;
    reloadRequested = false;
    await reconcile();
  }
}

function cmdReload() {
  const pid = readManagerPid();
  if (!pid) {
    console.error('[node-project] manager tidak sedang berjalan. Jalankan: npm start');
    process.exit(1);
  }
  process.kill(pid, 'SIGHUP');
  console.log(`[node-project] reload dikirim ke manager (pid ${pid})`);
}

function cmdRestart(target) {
  ensureDirs();
  const pid = readManagerPid();
  const isAll = target === '--all' || target === 'all';
  if (target && !isAll && !PROJECT_NAME_RE.test(target)) {
    console.error(`[node-project] nama proyek tidak valid: ${target}`);
    process.exit(1);
  }
  if (target && PROTECTED_PROJECTS.has(target)) {
    console.error(`[node-project] ${target} dilindungi — tidak ikut mati/restart oleh npm.`);
    process.exit(1);
  }
  if (isAll) {
    writeAtomic(path.join(STATE_DIR, 'restart-all.flag'), `${Date.now()}\n`);
  } else if (target) {
    writeAtomic(path.join(STATE_DIR, `restart-${target}.flag`), `${Date.now()}\n`);
  } else {
    // Default restart hanya proyek kerja (pingy, xray, proyek baru);
    // gateway/front-proxy & opencode tetap hidup agar sesi UI /oc/ tidak putus.
    writeAtomic(path.join(STATE_DIR, 'restart-projects.flag'), `${Date.now()}\n`);
  }
  if (!pid) {
    console.error('[node-project] manager tidak sedang berjalan. Jalankan: npm start');
    process.exit(1);
  }
  process.kill(pid, 'SIGHUP');
  const label = isAll ? 'semua proyek npm (termasuk gateway/front-proxy)' : (target || 'proyek npm (gateway/front-proxy tetap hidup)');
  console.log(`[node-project] restart ${label} dikirim ke manager (pid ${pid}) — opencode tetap hidup`);
}

async function cmdStop() {
  const pid = readManagerPid();
  if (!pid) {
    console.log('[node-project] manager tidak sedang berjalan.');
    return;
  }
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(200);
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  console.log(`[node-project] manager (pid ${pid}) dihentikan — opencode tetap hidup`);
}

function cmdStatus(asJson) {
  const managerPid = readManagerPid();
  let data = { managerPid: managerPid || null, updatedAt: null, repoDir: REPO_DIR, projects: {} };
  try {
    data = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    data.managerPid = managerPid || null;
  } catch {}
  for (const [, p] of Object.entries(data.projects || {})) {
    p.running = Boolean(p.pid && isPidAlive(p.pid));
  }
  const prot = getProtectedServicesStatus();
  data.protected = prot;
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(`Manager PID : ${managerPid || 'tidak berjalan'}`);
  console.log(`Repo        : ${data.repoDir}`);
  console.log(`Updated     : ${data.updatedAt || '-'}`);
  console.log('');
  const names = Object.keys(data.projects || {}).sort();
  console.log(`${'PROJECT'.padEnd(18)} ${'STATUS'.padEnd(18)} ${'PID'.padEnd(8)} ${'PORT'.padEnd(7)} ${'ROUTE'.padEnd(14)} COMMAND`);
  const oc = prot.opencode;
  console.log(
    `${'opencode'.padEnd(18)} ${(oc.running ? 'protected(live)' : 'protected(off)').padEnd(18)} ${String(oc.pid || '-').padEnd(8)} ${String(oc.port).padEnd(7)} ${'/oc/'.padEnd(14)} ${oc.note}`
  );
  for (const n of names) {
    const p = data.projects[n];
    const st = p.running ? (p.external ? 'running(boot)' : 'running') : 'stopped';
    console.log(
      `${n.padEnd(18)} ${st.padEnd(18)} ${String(p.pid || '-').padEnd(8)} ${String(p.port || '-').padEnd(7)} ${String(p.route || '-').padEnd(14)} ${p.command || '-'}`
    );
  }
}

function cmdLogs(target, linesCount) {
  const file = target
    ? path.join(LOGS_DIR, `${target}.log`)
    : SUPERVISOR_LOG_FILE;
  if (!fs.existsSync(file)) {
    console.error(`[node-project] log tidak ditemukan: ${file}`);
    process.exit(1);
  }
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);
  console.log(lines.slice(-linesCount).join('\n'));
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'start';
  const rest = args.slice(1).filter((a) => a !== '--');

  switch (cmd) {
    case 'start':
      await cmdStart();
      break;
    case 'reload':
      cmdReload();
      break;
    case 'restart':
      cmdRestart(rest[0] || '');
      break;
    case 'stop':
      await cmdStop();
      break;
    case 'status':
      cmdStatus(rest.includes('--json'));
      break;
    case 'logs': {
      const idx = rest.indexOf('--lines');
      let lines = 100;
      let target = '';
      for (let i = 0; i < rest.length; i++) {
        if (i === idx && rest[i + 1]) {
          lines = Math.max(1, Number(rest[i + 1]) || 100);
          i++;
        } else if (!rest[i].startsWith('-')) {
          target = rest[i];
        }
      }
      cmdLogs(target, lines);
      break;
    }
    default:
      console.error(`Perintah tidak dikenal: ${cmd}\nPakai: start | reload | restart [nama] | stop | status [--json] | logs [nama] [--lines N]`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[node-project] FATAL: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
