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
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || '/workspace';
const TOOLCHAIN_DIR = process.env.TOOLCHAIN_DIR || '/data/toolchains';
const ALLOW_NO_AUTH = (process.env.ALLOW_NO_AUTH || '0') === '1';
const TOKEN = process.env.HOME_TOKEN || process.env.SERVER_TOKEN || '';
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');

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

function getStatusSnapshot() {
  const routes = getRoutesMap();
  const statusData = readJson(STATUS_FILE, null);
  return {
    name: 'system-server',
    hostname: os.hostname(),
    uptime: formatUptime(os.uptime()),
    loadavg: readLoadAvg(),
    memory: readMemInfo(),
    disk: readDiskInfo(),
    workspaceDir: WORKSPACE_DIR,
    toolchainDir: TOOLCHAIN_DIR,
    routes,
    protected: (statusData && statusData.protected) || {},
    projects: (statusData && statusData.projects) || {},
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

const server = http.createServer((req, res) => {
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
