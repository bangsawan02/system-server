#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const PROJECTS_DIR = __dirname;
const PROJECT_NAME_RE = /^[a-z0-9_-]+$/;
const RESERVED_EXACT = new Set([
  '/oc', '/api', '/repo', '/files', '/exec', '/run', '/info',
  '/tools', '/health', '/healthz', '/login', '/logout', '/dashboard',
]);
const RESERVED_PREFIXES = ['/oc/', '/api/', '/repo/', '/files/'];
const RESERVED_PORTS = new Set([443, 4096, 5055, 5056, 5057, 5058, 5059, 5060, 8000, 8001]);

function usage(code = 1) {
  console.log(`Penggunaan:
  npm run new -- <nama-proyek> [opsi]

Opsi:
  --port <angka>    Port HTTP proyek (default: otomatis cari port kosong mulai 5061)
  --route </path>   Path route di front-proxy (default: /<nama-proyek>)
  --no-route        Jangan daftarkan route publik di front-proxy
  --need-token      Teruskan SERVER_TOKEN sebagai <NAMA>_TOKEN ke proyek
  -h, --help        Tampilkan bantuan ini`);
  process.exit(code);
}

function isReservedRoute(rp) {
  if (rp === '/') return true;
  if (RESERVED_EXACT.has(rp)) return true;
  return RESERVED_PREFIXES.some((p) => rp.startsWith(p));
}

function collectUsedPorts() {
  const used = new Set(RESERVED_PORTS);
  let entries = [];
  try { entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch {}
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const envPath = path.join(PROJECTS_DIR, ent.name, 'project.env');
    if (!fs.existsSync(envPath)) continue;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^PORT=(\d+)$/);
      if (m) used.add(Number(m[1]));
    }
  }
  return used;
}

function findFreePort(start = 5061) {
  const used = collectUsedPorts();
  for (let p = start; p < 65000; p++) {
    if (!used.has(p)) return p;
  }
  throw new Error('tidak menemukan port kosong');
}

function parseArgs(argv) {
  const out = { name: '', port: null, route: '', noRoute: false, needToken: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') usage(0);
    if (a === '--no-route') {
      out.noRoute = true;
    } else if (a === '--need-token') {
      out.needToken = true;
    } else if (a === '--port') {
      const v = argv[++i];
      if (!v || !/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) {
        console.error('ERROR: --port harus angka 1..65535');
        process.exit(1);
      }
      out.port = Number(v);
    } else if (a === '--route') {
      const v = argv[++i];
      if (!v || !v.startsWith('/') || /["\s\\]/.test(v)) {
        console.error('ERROR: --route harus diawali "/" tanpa spasi');
        process.exit(1);
      }
      out.route = v.length > 1 ? v.replace(/\/+$/, '') : v;
    } else if (!a.startsWith('-') && !out.name) {
      out.name = a.trim();
    } else {
      console.error(`ERROR: argumen tidak dikenal: ${a}`);
      usage(1);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.name) {
  console.error('ERROR: nama proyek wajib diisi.');
  usage(1);
}
if (!PROJECT_NAME_RE.test(args.name)) {
  console.error('ERROR: nama proyek hanya boleh huruf kecil, angka, "-", dan "_".');
  process.exit(1);
}
if (['opencode', 'gateway', 'front-proxy'].includes(args.name)) {
  console.error(`ERROR: nama "${args.name}" dicadangkan untuk layanan inti.`);
  process.exit(1);
}

const targetDir = path.join(PROJECTS_DIR, args.name);
if (fs.existsSync(targetDir)) {
  console.error(`ERROR: folder sudah ada: ${path.relative(process.cwd(), targetDir) || targetDir}`);
  process.exit(1);
}

const usedPorts = collectUsedPorts();
const port = args.port || findFreePort(5061);
if (args.port && usedPorts.has(args.port)) {
  console.error(`ERROR: port ${args.port} sudah dipakai proyek lain.`);
  process.exit(1);
}

const routePath = args.noRoute ? '' : (args.route || `/${args.name}`);
if (!args.noRoute && isReservedRoute(routePath)) {
  console.error(`ERROR: route "${routePath}" adalah path terlarang.`);
  process.exit(1);
}

const envPrefix = args.name.toUpperCase().replace(/-/g, '_');

fs.mkdirSync(targetDir, { recursive: true });

fs.writeFileSync(
  path.join(targetDir, 'package.json'),
  JSON.stringify(
    {
      name: `ss-${args.name}`,
      version: '1.0.0',
      private: true,
      description: `Proyek Node.js ${args.name} di projects/node-project/${args.name}`,
      engines: { node: '>=18' },
      scripts: {
        start: 'node server.js',
      },
    },
    null,
    2
  ) + '\n'
);

const envLines = [
  `# Metadata proyek ${args.name} untuk process manager node-project.`,
  `PORT=${port}`,
  `ROUTE=${args.noRoute ? '0' : '1'}`,
];
if (!args.noRoute && routePath !== `/${args.name}`) {
  envLines.push(`ROUTE_PATH=${routePath}`);
}
if (args.needToken) {
  envLines.push('NEED_TOKEN=1');
}
fs.writeFileSync(path.join(targetDir, 'project.env'), envLines.join('\n') + '\n');

const serverCode = `'use strict';

const http = require('http');

const HOST = process.env.${envPrefix}_HOST || '127.0.0.1';
const PORT = Number(process.env.${envPrefix}_PORT || process.env.PORT || ${port}) || ${port};

const HTML = \`<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${args.name}</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#111827;background:#f8fafc}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:1.25rem}
code{background:#f1f5f9;padding:2px 6px;border-radius:4px}
a{color:#2563eb;text-decoration:none}
</style>
</head>
<body>
<div class="card">
<h1>${args.name}</h1>
<p>Proyek baru berjalan di <code>projects/node-project/${args.name}</code> (port <code>\${PORT}</code>).</p>
<p><a href="./healthz">./healthz</a> · <a href="/">Kembali ke Beranda</a></p>
</div>
</body>
</html>\`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', \`http://\${req.headers.host || '127.0.0.1'}\`);
  if (url.pathname === '/healthz') {
    const body = JSON.stringify({ status: 'ok', project: '${args.name}' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  if (url.pathname === '/') {
    const buf = Buffer.from(HTML, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
    return;
  }
  const body = JSON.stringify({ error: \`route tidak ditemukan: \${url.pathname}\` });
  res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
});

server.listen(PORT, HOST, () => {
  console.log(\`[${args.name}] listen http://\${HOST}:\${PORT}/\`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;
fs.writeFileSync(path.join(targetDir, 'server.js'), serverCode);

fs.writeFileSync(
  path.join(targetDir, 'README.md'),
  `# ${args.name}

Proyek Node.js di \`projects/node-project/${args.name}/\`.

- Port: \`${port}\`
- Route: ${args.noRoute ? 'tidak diekspos' : `\`${routePath}/\``}
- Health check: \`GET /healthz\`
${args.needToken ? `- Auth token env: \`${envPrefix}_TOKEN\` (dari \`SERVER_TOKEN\`)\n` : ''}
## Deploy (tanpa rebuild container)
\`\`\`bash
git add projects/node-project/${args.name}
git commit -m "Tambah proyek ${args.name}"
git push origin main
\`\`\`
`
);

console.log(`Proyek berhasil dibuat: projects/node-project/${args.name}/`);
console.log(`- Port   : ${port}`);
console.log(`- Route  : ${args.noRoute ? '(disabled)' : routePath + '/'}`);
console.log(`- Token  : ${args.needToken ? envPrefix + '_TOKEN' : '(tidak diteruskan)'}`);
console.log('');
console.log('Langkah berikutnya:');
console.log(`  git add projects/node-project/${args.name} && git commit -m "Tambah proyek ${args.name}" && git push`);
