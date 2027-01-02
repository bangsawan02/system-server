'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOST = process.env.HOME_HOST || '127.0.0.1';
const PORT = Number(process.env.HOME_PORT || process.env.PORT || 5060) || 5060;
const STATE_DIR = process.env.CONTAINER_STATE_DIR || '/data/container-runtime';
const ROUTES_FILE = process.env.ROUTES_FILE || path.join(STATE_DIR, 'routes', 'routes.json');
const STATUS_FILE = path.join(STATE_DIR, 'status.json');
const RUN_DIR = path.join(STATE_DIR, 'run');
const LOGS_DIR = path.join(STATE_DIR, 'logs');
const MANAGER_PID_FILE = path.join(RUN_DIR, 'manager.pid');
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || '/workspace';
const TOOLCHAIN_DIR = process.env.TOOLCHAIN_DIR || '/data/toolchains';
const ALLOW_NO_AUTH = (process.env.ALLOW_NO_AUTH || '0') === '1';
const TOKEN = process.env.HOME_TOKEN || process.env.SERVER_TOKEN || '';
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');
const PROJECT_NAME_RE = /^[a-z0-9_-]+$/;
const PROTECTED_PROJECTS = new Set(['opencode']);
const MAX_JSON_BODY = 64 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function ctEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sessionToken(token) {
  if (!token) return '';
  return crypto.createHash('sha256').update(`system-server-session:v1:${token}`).digest('hex');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function getAuthToken(req) {
  const auth = req.headers.authorization || '';
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  if (auth) return auth.trim();
  const xat = req.headers['x-access-token'];
  if (typeof xat === 'string' && xat.trim()) return xat.trim();
  const cookies = parseCookies(req.headers.cookie || '');
  return cookies.ss_session || '';
}

function isAuthorized(req) {
  if (ALLOW_NO_AUTH) return true;
  if (!TOKEN) return false;
  const provided = getAuthToken(req);
  if (!provided) return false;
  return ctEqual(provided, TOKEN) || ctEqual(provided, sessionToken(TOKEN));
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const after = stat.slice(stat.lastIndexOf(') ') + 2);
    const state = after.split(' ')[0];
    return state !== 'Z';
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

function pidCmdlineIncludes(pid, needle) {
  if (!isPidAlive(pid)) return false;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    return cmd.includes(needle);
  } catch {
    return false;
  }
}

function readManagerPid() {
  try {
    const raw = fs.readFileSync(MANAGER_PID_FILE, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isInteger(pid) && pid > 0 && pidCmdlineIncludes(pid, 'manager.js')) return pid;
  } catch {}
  return 0;
}

function formatUptime(sec) {
  const total = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${d} hari ${h} jam ${m} menit`;
}

function readMemInfo() {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    let total = 0;
    let avail = 0;
    for (const line of raw.split('\n')) {
      const m = line.match(/^(MemTotal|MemAvailable):\s+(\d+)/);
      if (!m) continue;
      if (m[1] === 'MemTotal') total = Number(m[2]) / 1024;
      if (m[1] === 'MemAvailable') avail = Number(m[2]) / 1024;
    }
    if (total > 0) return `${Math.round(avail)} MB bebas / ${Math.round(total)} MB total`;
  } catch {}
  return '-';
}

function readDiskInfo() {
  try {
    const out = execFileSync('df', ['-h', WORKSPACE_DIR], { encoding: 'utf8', timeout: 2000 });
    const lines = out.trim().split('\n');
    if (lines.length >= 2) {
      const cols = lines[1].trim().split(/\s+/);
      if (cols.length >= 4) return `${cols[3]} bebas dari ${cols[1]}`;
    }
  } catch {}
  return '-';
}

function readLoadAvg() {
  try {
    const parts = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    if (parts.length >= 3) return parts.slice(0, 3).join(' ');
  } catch {}
  return '-';
}

function getRoutesMap() {
  const raw = readJson(ROUTES_FILE, {});
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof k === 'string' && typeof v === 'number' && k !== '/') {
        out[k] = v;
      }
    }
  }
  return out;
}

function getLogsAvailable() {
  try {
    return fs
      .readdirSync(LOGS_DIR)
      .filter((n) => n.endsWith('.log'))
      .map((n) => n.slice(0, -4))
      .filter((n) => PROJECT_NAME_RE.test(n))
      .sort();
  } catch {
    return [];
  }
}

function getStatusSnapshot() {
  const routes = getRoutesMap();
  const statusData = readJson(STATUS_FILE, null);
  const managerPid = readManagerPid();
  return {
    name: 'system-server',
    hostname: os.hostname(),
    uptime: formatUptime(os.uptime()),
    loadavg: readLoadAvg(),
    memory: readMemInfo(),
    disk: readDiskInfo(),
    workspaceDir: WORKSPACE_DIR,
    toolchainDir: TOOLCHAIN_DIR,
    managerPid: managerPid || null,
    managerRunning: managerPid > 0,
    routes,
    protected: (statusData && statusData.protected) || {},
    projects: (statusData && statusData.projects) || {},
    logsAvailable: getLogsAvailable(),
    updatedAt: (statusData && statusData.updatedAt) || null,
  };
}

function buildRoutesRows(routes) {
  const keys = Object.keys(routes).sort();
  if (!keys.length) return '';
  return keys
    .map((rp) => {
      const href = rp.endsWith('/') ? rp : `${rp}/`;
      return `<tr><td><a href="${escapeHtml(href)}">${escapeHtml(href)}</a></td><td>Proyek aktif (127.0.0.1:${escapeHtml(routes[rp])})</td></tr>`;
    })
    .join('\n');
}

function renderIndex() {
  const snap = getStatusSnapshot();
  const tpl = fs.existsSync(INDEX_FILE)
    ? fs.readFileSync(INDEX_FILE, 'utf8')
    : '<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Home</title></head><body><h1>System Server Home</h1><p>Edit <code>projects/node-project/home/public/index.html</code>.</p></body></html>';
  return tpl
    .replaceAll('<!--HOSTNAME-->', escapeHtml(snap.hostname))
    .replaceAll('<!--UPTIME-->', escapeHtml(snap.uptime))
    .replaceAll('<!--LOADAVG-->', escapeHtml(snap.loadavg))
    .replaceAll('<!--MEMORY-->', escapeHtml(snap.memory))
    .replaceAll('<!--DISK-->', escapeHtml(snap.disk))
    .replaceAll('<!--WORKSPACE-->', escapeHtml(snap.workspaceDir))
    .replaceAll('<!--TOOLCHAIN-->', escapeHtml(snap.toolchainDir))
    .replaceAll('<!--ROUTES_ROWS-->', buildRoutesRows(snap.routes));
}

function send(res, status, contentType, body, extraHeaders = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(buf);
}

function sendJson(res, status, obj) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY) {
        reject(new Error('body terlalu besar'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('body harus JSON object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error('JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function readLogTail(project, linesCount) {
  const file = path.resolve(LOGS_DIR, `${project}.log`);
  const logsRoot = path.resolve(LOGS_DIR);
  if (!file.startsWith(logsRoot + path.sep)) {
    return { error: 'nama log tidak valid', status: 400 };
  }
  if (!fs.existsSync(file)) {
    return { error: `log tidak ditemukan untuk ${project}`, status: 404 };
  }
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);
  return {
    status: 200,
    project,
    lines: lines.slice(-linesCount).join('\n'),
    totalLines: lines.length,
    updatedAt: fs.statSync(file).mtime.toISOString(),
  };
}

function serveStatic(reqPath, req, res) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    sendJson(res, 400, { error: 'path tidak valid' });
    return;
  }
  const rel = decoded.replace(/^\/+/, '');
  if (!rel || rel.includes('\0')) {
    sendJson(res, 404, { error: `route tidak ditemukan: ${reqPath}` });
    return;
  }
  const full = path.resolve(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: 'akses ditolak' });
    return;
  }
  function sendNotFound() {
    if (String((req && req.headers && req.headers.accept) || '').includes('text/html')) {
      send(
        res,
        404,
        'text/html; charset=utf-8',
        `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 — Tidak Ditemukan</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:3rem auto;padding:0 1rem;color:#111827}a{color:#2563eb}</style></head><body><h1>404</h1><p>Halaman <code>${escapeHtml(reqPath)}</code> tidak ditemukan.</p><p><a href="/">Kembali ke Beranda</a> · <a href="/oc/">Buka OpenCode</a></p></body></html>`
      );
      return;
    }
    sendJson(res, 404, { error: `route tidak ditemukan: ${reqPath}` });
  }
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile()) {
      sendNotFound();
      return;
    }
    const ext = path.extname(full).toLowerCase();
    const ct = MIME_TYPES[ext] || 'application/octet-stream';
    send(res, 200, ct, fs.readFileSync(full));
  } catch {
    sendNotFound();
  }
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pth = urlObj.pathname || '/';
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pth === '/healthz' && (method === 'GET' || method === 'HEAD')) {
    const body = JSON.stringify({ status: 'ok', project: 'home' });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  if (!isAuthorized(req)) {
    const accept = String(req.headers.accept || '');
    if (method === 'GET' && pth === '/' && accept.includes('text/html')) {
      res.writeHead(302, {
        Location: '/login',
        'Set-Cookie': 'oc=; Path=/; Max-Age=0',
        'Content-Length': 0,
      });
      res.end();
      return;
    }
    sendJson(res, 401, { error: 'token tidak valid / tidak diberikan' });
    return;
  }

  if (pth === '/__home/status' && method === 'GET') {
    sendJson(res, 200, getStatusSnapshot());
    return;
  }

  if (pth === '/__home/logs' && method === 'GET') {
    const project = (urlObj.searchParams.get('project') || 'manager').trim();
    if (!PROJECT_NAME_RE.test(project)) {
      sendJson(res, 400, { error: 'nama proyek tidak valid' });
      return;
    }
    const rawLines = Number.parseInt(urlObj.searchParams.get('lines') || '120', 10);
    const linesCount = Math.min(500, Math.max(10, Number.isFinite(rawLines) ? rawLines : 120));
    const result = readLogTail(project, linesCount);
    if (result.error) {
      sendJson(res, result.status, { error: result.error });
      return;
    }
    sendJson(res, 200, result);
    return;
  }

  if (pth === '/__home/reload' && method === 'POST') {
    const pid = readManagerPid();
    if (!pid) {
      sendJson(res, 503, { error: 'manager.js tidak sedang berjalan' });
      return;
    }
    try {
      process.kill(pid, 'SIGHUP');
      sendJson(res, 200, { ok: true, action: 'reload', managerPid: pid });
    } catch (err) {
      sendJson(res, 500, { error: `gagal mengirim reload: ${err.message}` });
    }
    return;
  }

  if (pth === '/__home/restart' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    const target = String(body.project || '').trim();
    if (!target || (target !== 'projects' && !PROJECT_NAME_RE.test(target))) {
      sendJson(res, 400, { error: 'field project tidak valid (isi nama proyek atau "projects")' });
      return;
    }
    if (PROTECTED_PROJECTS.has(target)) {
      sendJson(res, 403, { error: `${target} dilindungi — tidak bisa di-restart dari panel` });
      return;
    }
    const pid = readManagerPid();
    if (!pid) {
      sendJson(res, 503, { error: 'manager.js tidak sedang berjalan' });
      return;
    }
    const flagName = target === 'projects' ? 'restart-projects.flag' : `restart-${target}.flag`;
    try {
      writeAtomic(path.join(STATE_DIR, flagName), `${Date.now()}\n`);
      process.kill(pid, 'SIGHUP');
      sendJson(res, 200, {
        ok: true,
        action: 'restart',
        target,
        managerPid: pid,
        note: target === 'projects' ? 'proyek kerja di-restart; opencode, gateway, dan front-proxy tetap hidup' : `restart ${target} dikirim`,
      });
    } catch (err) {
      sendJson(res, 500, { error: `gagal mengirim restart: ${err.message}` });
    }
    return;
  }

  if (pth === '/' && (method === 'GET' || method === 'HEAD')) {
    const html = renderIndex();
    const buf = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'Set-Cookie': 'oc=; Path=/; Max-Age=0',
    });
    res.end(method === 'HEAD' ? undefined : buf);
    return;
  }

  if (method === 'GET' || method === 'HEAD') {
    serveStatic(pth, req, res);
    return;
  }

  sendJson(res, 404, { error: `route tidak ditemukan: ${method} ${pth}` });
});

server.listen(PORT, HOST, () => {
  console.log(`[home] halaman utama aktif di http://${HOST}:${PORT}/`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
