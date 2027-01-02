#!/usr/bin/env node
'use strict';

/* ============================================================================
 * opencode-backup — backup/restore otomatis database OpenCode
 *
 * Database OpenCode adalah SQLite (WAL) di $OPENCODE_DB_PATH (default
 * /data/opencode/data/opencode/opencode.db). Project ini:
 *   1. serve   (default, via npm start oleh manager.js): HTTP :5057 +
 *      loop berkala yang men-snapshot DB secara ONLINE (API backup SQLite,
 *      aman saat OpenCode hidup), gzip, lalu push ke repo privat tujuan
 *      OPENCODE_BACKUP_PROVIDER (default `huggingface`: dataset repo
 *      <userHF>/backup — repo yang sama dengan backup profil Firefox oleh
 *      project `desktop`; `github`: <owner>/opencode-backup seperti semula).
 *   2. backup  : satu kali snapshot + push.
 *   3. restore : satu kali restore dari repo tujuan. Default menolak saat
 *      OpenCode hidup dan menolak menimpa DB berisi tanpa --force.
 *      Dengan restartOpencode (tombol Restore di dashboard): snapshot
 *      disiapkan & diverifikasi dulu, salinan pre-restore dibuat, lalu
 *      proses OpenCode dihentikan sesaat, DB ditukar, dan OpenCode
 *      dinyalakan lagi oleh watchdog entrypoint (relaunch cadangan dari
 *      /proc bila watchdog tidak kunjung start) — container, supervisor,
 *      dan project lain TIDAK ikut restart.
 *   4. status  : cetak konfigurasi efektif + state terakhir (JSON).
 *
 * Semua state/clone hidup di OPENCODE_BACKUP_DIR (default
 * /data/opencode-backup, volume persisten) — TIDAK PERNAH di repo
 * system-server, karena repo itu di-reset repo-sync.sh. Token tujuan
 * (HF_TOKEN dari env/file hf-token, atau GH_TOKEN untuk provider GitHub)
 * hanya lewat GIT_ASKPASS sesaat, tidak pernah ditulis ke
 * remote URL/argv. Zero dependency: hanya Node.js stdlib + git + python3
 * (fallback node:sqlite) untuk snapshot SQLite.
 * ============================================================================ */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');

const PROJECT = 'opencode-backup';
const MARKER = 'opencode-backup:';
const CONTENT_TABLES = ['session', 'session_v2', 'message', 'session_message', 'session_part', 'event'];
const BACKUP_README = `# Backup database OpenCode

Repo ini berisi snapshot terbaru database OpenCode (file \`opencode.db.gz\` +
\`manifest.json\`) — dan, bila provider-nya sama, profil Firefox ESR
(\`firefox-profile.tar.gz\` dari project \`desktop\`) dalam satu commit
rolling yang sama. Ditulis otomatis oleh project \`opencode-backup\` di
installasi system-server. Isinya bisa memuat isi sesi chat dan data
browser — repo ini PRIVAT dan tidak untuk dibagikan.

Restore manual (OpenCode harus berhenti dulu):

\`\`\`bash
node projects/node-project/opencode-backup/restore.js --force
\`\`\`
`;

// --- Util -------------------------------------------------------------------

function log(msg) {
  try { process.stderr.write(`[${PROJECT}] ${msg}\n`); } catch {}
}

function nowIso() { return new Date().toISOString(); }

function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    if (state === 'Z') return false;
    return true;
  } catch {}
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function pidCmdlineIncludes(pid, needle) {
  if (!isPidAlive(pid)) return false;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').toLowerCase();
    return cmd.includes(String(needle || '').toLowerCase());
  } catch {
    return false;
  }
}

function readTextSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

function readJsonSafe(p) {
  try {
    const v = JSON.parse(readTextSafe(p));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function writeJsonAtomic(p, obj) {
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, p);
}

async function sha256File(p) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(p)) h.update(chunk);
  return h.digest('hex');
}

function tail(str, n = 5) {
  return String(str || '').trim().split('\n').slice(-n).join(' ');
}

function execAsync(cmd, args, opts = {}) {
  const { cwd, env, timeoutMs = 60000 } = opts;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err && err.message || err) });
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
    child.on('error', (e) => { err += String(e && e.message || e); finish(-1); });
    child.on('close', (code) => finish(code === null ? -1 : code));
  });
}

// --- Konfigurasi ------------------------------------------------------------
// Urutan prioritas: env proses > $OPENCODE_BACKUP_DIR/settings.json > default.
// settings.json dibaca ulang setiap operasi agar bisa diubah runtime tanpa
// restart container (prinsip AGENTS.md).

function backupDir() {
  return process.env.OPENCODE_BACKUP_DIR || '/data/opencode-backup';
}

function loadSettings() {
  return readJsonSafe(path.join(backupDir(), 'settings.json')) || {};
}

function cfg(key, fallback) {
  if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
  const s = loadSettings();
  if (s[key] !== undefined && s[key] !== '') return String(s[key]);
  return fallback;
}

function cfgBool(key, fallback) {
  const v = cfg(key, fallback === true ? '1' : '0');
  return v !== '0' && v !== 'false';
}

function dbPath() {
  if (process.env.OPENCODE_DB_PATH) return process.env.OPENCODE_DB_PATH;
  const s = loadSettings();
  if (s.OPENCODE_DB_PATH) return String(s.OPENCODE_DB_PATH);
  const dataHome = process.env.OPENCODE_DATA_DIR
    || (process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME) : null)
    || '/data/opencode/data';
  return path.join(dataHome, 'opencode', 'opencode.db');
}

function pidFilePath() {
  return process.env.OPENCODE_PID_FILE
    || path.join(process.env.OPENCODE_HOME || '/data/opencode', 'opencode.pid');
}

function backupEnabled() { return cfgBool('OPENCODE_BACKUP_GITHUB', true); }
function backupBranch() { return cfg('OPENCODE_BACKUP_BRANCH', 'main'); }
function backupRolling() { return cfgBool('OPENCODE_BACKUP_ROLLING', true); }
function backupAutoCreate() { return cfgBool('OPENCODE_BACKUP_AUTO_CREATE_REPO', true); }

// Provider tujuan: 'huggingface' (default, sama dengan backup Firefox di
// project desktop) atau 'github' (perilaku lama). Token HF dibaca dari
// env HF_TOKEN, lalu file hf-token di OPENCODE_BACKUP_DIR, lalu file token
// milik project desktop (/data/firefox-backup/hf-token) — satu token untuk
// kedua backup, tidak pernah di-commit.
function backupProvider() {
  const v = String(cfg('OPENCODE_BACKUP_PROVIDER', 'huggingface')).trim().toLowerCase();
  return v === 'github' ? 'github' : 'huggingface';
}
function hfTokenOC() {
  if (process.env.HF_TOKEN) return process.env.HF_TOKEN.trim();
  for (const f of [path.join(backupDir(), 'hf-token'), '/data/firefox-backup/hf-token']) {
    try {
      const t = fs.readFileSync(f, 'utf8').trim();
      if (t) return t;
    } catch {}
  }
  return '';
}
function backupApiToken() {
  return backupProvider() === 'github' ? (process.env.GH_TOKEN || '') : hfTokenOC();
}

function backupIntervalSec() {
  const n = Number(cfg('OPENCODE_BACKUP_INTERVAL_SEC', '600'));
  if (!Number.isFinite(n) || n < 10) return 600;
  return Math.floor(n);
}

function firstDelaySec() {
  const n = Number(cfg('OPENCODE_BACKUP_FIRST_DELAY_SEC', '15'));
  if (!Number.isFinite(n) || n < 0) return 15;
  return Math.floor(n);
}

function stateFile() { return path.join(backupDir(), 'state.json'); }
function repoDir() { return path.join(backupDir(), 'repo'); }
function tmpDir() { return path.join(backupDir(), '.tmp'); }
function preRestoreDir() { return path.join(backupDir(), 'pre-restore'); }

function loadState() {
  return readJsonSafe(stateFile()) || {
    lastSha256: null, lastBackupAt: null, lastPushAt: null,
    lastRestoreAt: null, lastError: null, consecutiveFailures: 0,
  };
}

function saveState(patch) {
  try {
    const cur = loadState();
    writeJsonAtomic(stateFile(), { ...cur, ...patch });
  } catch (err) {
    log(`gagal menyimpan state: ${err.message}`);
  }
}

// --- Resolusi repo GitHub tujuan --------------------------------------------

let _derivedOwner; // undefined=belum dicari, null=tidak ketemu
function derivedOwner() {
  if (_derivedOwner !== undefined) return _derivedOwner;
  _derivedOwner = null;
  const fromUrl = (u) => {
    const m = String(u || '').match(/github\.com[:/]([^/]+)\//);
    return m ? m[1] : null;
  };
  _derivedOwner = fromUrl(process.env.SYSTEM_REPO_URL);
  if (!_derivedOwner) {
    const dir = process.env.SYSTEM_REPO_DIR || '/workspace/system-server-repo';
    try {
      const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8', timeout: 5000,
      });
      _derivedOwner = fromUrl(r.stdout);
    } catch {}
  }
  return _derivedOwner;
}

function apiRequest(method, apiPath, body, apiHostname = 'api.github.com') {
  const token = backupApiToken();
  return new Promise((resolve, reject) => {
    if (!token) { reject(new Error('token tujuan kosong (HF_TOKEN/file hf-token untuk Hugging Face, GH_TOKEN untuk GitHub)')); return; }
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: apiHostname,
      path: apiPath,
      method,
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

let _apiLogin;
async function apiUserLogin() {
  if (_apiLogin !== undefined) return _apiLogin;
  _apiLogin = null;
  try {
    const r = await apiRequest('GET', '/user');
    if (r.status === 200 && r.json && r.json.login) _apiLogin = r.json.login;
  } catch {}
  return _apiLogin;
}

// Username Hugging Face dari token; token fine-grained scoped-repo bisa
// ditolak whoami-v1 (401) padahal sah — fallback env HF_USERNAME, lalu
// pemilik slug eksplisit di settings dipakai apa adanya oleh resolveTarget.
let _hfUserOC;
async function hfUserOC() {
  if (_hfUserOC !== undefined) return _hfUserOC;
  _hfUserOC = null;
  if (process.env.HF_USERNAME) _hfUserOC = process.env.HF_USERNAME.trim() || null;
  if (!_hfUserOC && hfTokenOC()) {
    try {
      const r = await apiRequest('GET', '/api/whoami-v1', null, 'huggingface.co');
      if (r.status === 200 && r.json && r.json.name) _hfUserOC = r.json.name;
    } catch {}
  }
  return _hfUserOC;
}

// Hasilkan { cloneUrl, slug|null, display }. slug hanya untuk URL github.com.
async function resolveTarget() {
  if (backupProvider() === 'huggingface') {
    const raw0 = String(cfg('OPENCODE_BACKUP_REPO', '')).trim().replace(/\.git$/, '');
    if (/^file:\/\//.test(raw0)) return { cloneUrl: raw0, slug: null, display: raw0 };
    let slug = null;
    const urlMatch = raw0.match(/huggingface\.co\/(?:datasets\/)?([^/]+\/[^/]+?)(?:\.git)?$/);
    if (urlMatch) slug = urlMatch[1];
    else if (raw0.includes('/')) slug = raw0.replace(/^hf:/, '');
    else {
      const owner = await hfUserOC();
      const name = raw0 || 'backup';
      if (!owner) {
        throw new Error('username Hugging Face tidak diketahui (whoami ditolak token scoped) — isi OPENCODE_BACKUP_REPO dengan "<user>/backup" atau env HF_USERNAME');
      }
      slug = `${owner}/${name}`;
    }
    return { cloneUrl: `https://huggingface.co/datasets/${slug}.git`, slug, display: slug };
  }
  const raw = cfg('OPENCODE_BACKUP_REPO', '');
  if (raw) {
    if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/.test(raw)) {
      const m = raw.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
      const slug = m ? m[1] : null;
      return { cloneUrl: raw, slug, display: slug || raw.replace(/\/\/[^@\/]+@/, '//***@') };
    }
    if (raw.includes('/')) {
      return { cloneUrl: `https://github.com/${raw}.git`, slug: raw, display: raw };
    }
    const owner = derivedOwner() || await apiUserLogin();
    if (owner) {
      const slug = `${owner}/${raw}`;
      return { cloneUrl: `https://github.com/${slug}.git`, slug, display: slug };
    }
    return { cloneUrl: `https://github.com/${raw}.git`, slug: null, display: raw };
  }
  const owner = derivedOwner();
  if (owner) {
    const slug = `${owner}/opencode-backup`;
    return { cloneUrl: `https://github.com/${slug}.git`, slug, display: slug };
  }
  const login = await apiUserLogin();
  if (login) {
    const slug = `${login}/opencode-backup`;
    return { cloneUrl: `https://github.com/${slug}.git`, slug, display: slug };
  }
  return { cloneUrl: 'https://github.com/opencode-backup.git', slug: null, display: 'opencode-backup' };
}

async function createRepo(slug) {
  const [owner, name] = String(slug).split('/');
  if (!name) throw new Error(`slug repo tidak valid: ${slug}`);
  if (backupProvider() === 'huggingface') {
    const r = await apiRequest('POST', '/api/repos/create', {
      name: slug, type: 'dataset', private: true,
    }, 'huggingface.co');
    if (r.status === 200 || r.status === 201) { log(`repo dataset privat HF dibuat: ${slug}`); return true; }
    if (r.status === 409 || /already exists/i.test(r.text || '')) { log(`repo HF ${slug} sudah ada (409) — lanjut memakai yang ada`); return true; }
    throw new Error(`gagal membuat repo HF ${slug} via API (HTTP ${r.status}): ${tail(r.text, 2)}`);
  }
  const body = {
    name,
    private: true,
    description: 'Snapshot database OpenCode (otomatis oleh system-server proyek opencode-backup). PRIVAT — berisi isi sesi chat.',
    auto_init: false,
  };
  let r;
  const myLogin = await apiUserLogin();
  if (!owner || (myLogin && owner === myLogin)) {
    r = await apiRequest('POST', '/user/repos', body);
  } else {
    r = await apiRequest('POST', `/orgs/${owner}/repos`, body);
    if (r.status === 404) r = await apiRequest('POST', '/user/repos', body);
  }
  if (r.status === 201) {
    log(`repo privat dibuat otomatis: ${slug}`);
    return true;
  }
  if (r.status === 422) {
    log(`repo ${slug} sudah ada (422) — lanjut memakai yang ada`);
    return true;
  }
  throw new Error(`gagal membuat repo ${slug} via API (HTTP ${r.status}): ${tail(r.text, 2)}`);
}

// --- Git ---------------------------------------------------------------------

let _askpassFile = null;
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const token = backupApiToken();
  if (!token || process.env.GIT_ASKPASS) return env;
  if (!_askpassFile) {
    try {
      _askpassFile = path.join(os.tmpdir(), `${PROJECT}-askpass-${process.pid}`);
      fs.writeFileSync(_askpassFile, [
        '#!/bin/sh',
        'case "$1" in',
        "    *Username*) printf '%s\\n' \"$BACKUP_GIT_USER\" ;;",
        '    *Password*) printf \'%s\\n\' "$BACKUP_GIT_PASS" ;;',
        '    *) exit 1 ;;',
        'esac',
        '',
      ].join('\n'), { mode: 0o700 });
    } catch { _askpassFile = null; }
  }
  if (_askpassFile) {
    env.GIT_ASKPASS = _askpassFile;
    // GitHub: user x-access-token; Hugging Face: user "oauth2" + token HF.
    env.BACKUP_GIT_USER = backupProvider() === 'huggingface' ? 'oauth2' : 'x-access-token';
    env.BACKUP_GIT_PASS = token;
  }
  return env;
}

function cleanupAskpass() {
  if (_askpassFile) {
    try { fs.unlinkSync(_askpassFile); } catch {}
    _askpassFile = null;
  }
}

async function git(args, opts = {}) {
  return execAsync('git', args, {
    cwd: opts.cwd,
    env: gitEnv(),
    timeoutMs: opts.timeoutMs || 60000,
  });
}

function normalizeRepoUrl(u) {
  return String(u || '').trim()
    .replace(/\.git$/, '')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/^https?:\/\/[^@\/]+@/, 'https://')
    .toLowerCase();
}

async function ensureLocalGitIdentity(dir) {
  const name = await git(['config', '--local', 'user.name'], { cwd: dir });
  if (name.code !== 0 || !name.stdout.trim()) {
    await git(['config', '--local', 'user.name', PROJECT], { cwd: dir });
  }
  const email = await git(['config', '--local', 'user.email'], { cwd: dir });
  if (email.code !== 0 || !email.stdout.trim()) {
    await git(['config', '--local', 'user.email', `${PROJECT}@localhost`], { cwd: dir });
  }
}

async function remoteBranchExists(dir, branch) {
  const r = await git(['ls-remote', '--heads', 'origin', branch], { cwd: dir, timeoutMs: 30000 });
  return r.code === 0 && r.stdout.trim().length > 0;
}

// Siapkan clone lokal yang sinkron dengan branch remote terbaru.
// Mengembalikan { dir, hasRemoteBranch, hasHead }.
// HF menolak file >10MiB di git biasa; snapshot yang sama repo-nya dengan
// profil Firefox (40MB+) wajib Git LFS — dan opencode.db.gz ikut
// di-track LFS supaya tetap aman saat DB tumbuh melewati 10MiB.
async function ensureGitLfsOC() {
  if (backupProvider() !== 'huggingface') return;
  const v = await execAsync('git', ['lfs', 'version'], { timeoutMs: 30000 }).catch(() => ({ code: -1 }));
  if (v && v.code === 0) return;
  if (!cfgBool('OPENCODE_BACKUP_AUTO_INSTALL', true)) {
    throw new Error('git-lfs belum terpasang dan OPENCODE_BACKUP_AUTO_INSTALL=0 — snapshot Hugging Face butuh git-lfs');
  }
  log('memasang git-lfs via apt-get (sekali per container)...');
  const up = await execAsync('apt-get', ['update'], { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 600000 }).catch((e) => ({ code: -1, stderr: String(e) }));
  if (!up || up.code !== 0) throw new Error('apt-get update (git-lfs) gagal');
  const ins = await execAsync('apt-get', ['install', '-y', '--no-install-recommends', 'git-lfs'],
    { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' }, timeoutMs: 600000 }).catch((e) => ({ code: -1, stderr: String(e) }));
  if (!ins || ins.code !== 0) throw new Error('apt-get install git-lfs gagal');
}

function ensureGitAttributesOC(dir) {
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

async function prepareClone(target) {
  await ensureGitLfsOC();
  const dir = repoDir();
  fs.mkdirSync(backupDir(), { recursive: true });
  const branch = backupBranch();

  if (fs.existsSync(path.join(dir, '.git'))) {
    const cur = await git(['remote', 'get-url', 'origin'], { cwd: dir });
    if (normalizeRepoUrl(cur.stdout) !== normalizeRepoUrl(target.cloneUrl)) {
      const aside = `${dir}.old-${Date.now()}`;
      log(`remote clone lama (${cur.stdout.trim()}) != tujuan (${target.display}); dipindah ke ${aside}`);
      fs.renameSync(dir, aside);
    }
  }

  if (!fs.existsSync(path.join(dir, '.git'))) {
    let r = await git(['clone', '--quiet', target.cloneUrl, dir], { timeoutMs: 120000 });
    if (r.code !== 0 && backupAutoCreate() && target.slug && backupApiToken()) {
      log(`clone gagal (${tail(r.stderr)}); mencoba membuat repo ${target.slug} via API...`);
      await createRepo(target.slug);
      r = await git(['clone', '--quiet', target.cloneUrl, dir], { timeoutMs: 120000 });
    }
    if (r.code !== 0) {
      throw new Error(
        `gagal clone ${target.display}: ${tail(r.stderr)} ` +
        `(pastikan repo ada & token tujuan punya akses — HF_TOKEN/GH_TOKEN — atau set OPENCODE_BACKUP_REPO)`);
    }
  }

  await ensureLocalGitIdentity(dir);

  if (backupProvider() === 'huggingface') {
    const lfs = await git(['lfs', 'install', '--local'], { cwd: dir, timeoutMs: 60000 });
    if (lfs.code !== 0) throw new Error(`git lfs install --local gagal: ${tail(lfs.stderr)}`);
  }

  const hasRemote = await remoteBranchExists(dir, branch);
  if (hasRemote) {
    const f = await git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: dir, timeoutMs: 60000,
    });
    if (f.code !== 0) throw new Error(`gagal fetch ${target.display}: ${tail(f.stderr)}`);
    await git(['checkout', '--quiet', '-B', branch, `origin/${branch}`], { cwd: dir });
    const reset = await git(['reset', '--hard', '--quiet', `origin/${branch}`], { cwd: dir });
    if (reset.code !== 0) throw new Error(`gagal reset ke origin/${branch}: ${tail(reset.stderr)}`);
  } else {
    // Repo remote masih kosong (baru dibuat): arahkan HEAD ke branch tujuan
    // agar commit pertama menciptakan branch itu.
    await git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: dir });
  }

  if (backupProvider() === 'huggingface' && hasRemote) {
    // Pastikan opencode.db.gz di worktree adalah file asli (bukan pointer
    // LFS) — penting untuk jalur restore. Objek LFS Firefox sengaja
    // tidak di-pull di sini (tidak berubah oleh snapshot DB).
    const pull = await git(['lfs', 'pull', '--include=opencode.db.gz'], { cwd: dir, timeoutMs: 300000 });
    if (pull.code !== 0) throw new Error(`git lfs pull opencode.db.gz gagal: ${tail(pull.stderr)}`);
  }

  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir });
  return { dir, hasRemoteBranch: hasRemote, hasHead: head.code === 0 };
}

function writeBackupFiles(dir, gzPath, manifest) {
  fs.copyFileSync(gzPath, path.join(dir, 'opencode.db.gz'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'BACKUP-README.md'), BACKUP_README);
  if (backupProvider() === 'huggingface') ensureGitAttributesOC(dir);
}

async function commitAndPush(dir, sha, rolling) {
  const branch = backupBranch();
  const msg = `${MARKER} ${nowIso()} sha256:${sha.slice(0, 12)}`;

  const attempt = async (forceAmend) => {
    const addFiles = ['opencode.db.gz', 'manifest.json', 'BACKUP-README.md'];
    if (backupProvider() === 'huggingface') addFiles.push('.gitattributes');
    await git(['add', '--', ...addFiles], { cwd: dir });
    const st = await git(['status', '--porcelain'], { cwd: dir });
    if (!st.stdout.trim()) return { pushed: false, unchanged: true };

    if (forceAmend) {
      const c = await git(['commit', '--amend', '--quiet', '-m', msg], { cwd: dir });
      if (c.code !== 0) throw new Error(`git commit --amend gagal: ${tail(c.stderr)}`);
      const p = await git(['push', '--force-with-lease', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], {
        cwd: dir, timeoutMs: 120000,
      });
      if (p.code !== 0) throw new Error(`git push (force-with-lease) gagal: ${tail(p.stderr)}`);
    } else {
      const c = await git(['commit', '--quiet', '-m', msg], { cwd: dir });
      if (c.code !== 0) throw new Error(`git commit gagal: ${tail(c.stderr)}`);
      const p = await git(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], {
        cwd: dir, timeoutMs: 120000,
      });
      if (p.code !== 0) throw new Error(`git push gagal: ${tail(p.stderr)}`);
    }
    return { pushed: true, amended: forceAmend };
  };

  const headRes = await git(['log', '-1', '--format=%s'], { cwd: dir });
  const headSubject = headRes.code === 0 ? headRes.stdout.trim() : '';
  const isRollingBase = rolling && headSubject.startsWith(MARKER);

  try {
    return await attempt(isRollingBase);
  } catch (err1) {
    // Remote bergerak (backup lain/instance lain): ambil versi remote,
    // tulis ulang file snapshot di atasnya, coba sekali lagi.
    log(`push percobaan pertama gagal (${err1.message}); fetch lalu coba ulang...`);
    const hasRemote = await remoteBranchExists(dir, branch);
    if (!hasRemote) throw err1;
    const f = await git(['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      cwd: dir, timeoutMs: 60000,
    });
    if (f.code !== 0) throw err1;
    await git(['checkout', '--quiet', '-B', branch, `origin/${branch}`], { cwd: dir });
    await git(['reset', '--hard', '--quiet', `origin/${branch}`], { cwd: dir });
    // File snapshot di worktree ikut ter-reset ke versi remote — tulis ulang
    // dilakukan pemanggil lewat callback tidak tersedia di sini, jadi
    // pemanggil menaruh salinan di .tmp; kembalikan sinyal khusus.
    const e = new Error(`push ditolak setelah retry-reset: ${err1.message}`);
    e.code = 'PUSH_REJECTED_AFTER_RESET';
    throw e;
  }
}

// --- Snapshot SQLite (online, aman saat OpenCode hidup) ---------------------

const PY_SNAPSHOT = `
import sqlite3, sys, os
src, dst = sys.argv[1], sys.argv[2]
s = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=15)
d = sqlite3.connect(dst)
try:
    s.backup(d)
finally:
    d.close()
    s.close()
`;

const PY_VERIFY = `
import sqlite3, sys
p = sys.argv[1]
c = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=15)
try:
    rows = c.execute("PRAGMA integrity_check").fetchall()
    print(rows[0][0] if rows else "kosong")
finally:
    c.close()
`;

const PY_INSPECT = `
import sqlite3, sys, json
p = sys.argv[1]
c = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=15)
try:
    tables = [r[0] for r in c.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    counts = {}
    for t in tables:
        try:
            counts[t] = c.execute('SELECT COUNT(*) FROM "' + t.replace('"', '""') + '"').fetchone()[0]
        except Exception:
            pass
    print(json.dumps({"tables": tables, "counts": counts}))
finally:
    c.close()
`;

const PY_CHECKPOINT = `
import sqlite3, sys
p = sys.argv[1]
c = sqlite3.connect(p, timeout=15)
try:
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
finally:
    c.close()
`;

function loadNodeSqlite() {
  try {
    const origEmitWarning = process.emitWarning;
    process.emitWarning = (w, ...a) => {
      if (w && w.name === 'ExperimentalWarning') return;
      return origEmitWarning.call(process, w, ...a);
    };
    try {
      return require('node:sqlite');
    } finally {
      process.emitWarning = origEmitWarning;
    }
  } catch {
    return null;
  }
}

async function pyRun(script, arg) {
  return execAsync('python3', ['-c', script, arg], { timeoutMs: 120000 });
}

async function verifyIntegrity(dbFile) {
  const r = await pyRun(PY_VERIFY, dbFile);
  if (r.code === 0 && r.stdout.trim()) return r.stdout.trim().split('\n')[0] === 'ok';
  const m = loadNodeSqlite();
  if (m) {
    try {
      const db = new m.DatabaseSync(dbFile, { readOnly: true });
      try {
        const row = db.prepare('PRAGMA integrity_check').get();
        const v = row && Object.values(row)[0];
        return v === 'ok';
      } finally { db.close(); }
    } catch {}
  }
  return false;
}

async function inspectDb(dbFile) {
  const r = await pyRun(PY_INSPECT, dbFile);
  if (r.code === 0 && r.stdout.trim()) {
    try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
  }
  const m = loadNodeSqlite();
  if (m) {
    try {
      const db = new m.DatabaseSync(dbFile, { readOnly: true });
      try {
        const tables = db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        ).all().map((x) => x.name);
        const counts = {};
        for (const t of tables) {
          try { counts[t] = db.prepare(`SELECT COUNT(*) FROM "${t.replace(/"/g, '""')}"`).get()['COUNT(*)']; } catch {}
        }
        return { tables, counts };
      } finally { db.close(); }
    } catch {}
  }
  return null;
}

function inspectDbUserDataState(dbFile) {
  // Mengembalikan 'yes' (ada baris sesi/pesan), 'empty' (berhasil dicek dan
  // kosong), atau 'unknown' (gagal diperiksa/timeout/korup — jangan anggap kosong).
  if (!fs.existsSync(dbFile)) return 'empty';
  try {
    if (fs.statSync(dbFile).size === 0) return 'empty';
  } catch {
    return 'unknown';
  }
  try {
    const { spawnSync: ss } = require('child_process');
    const r = ss('python3', ['-c', PY_INSPECT, dbFile], { encoding: 'utf8', timeout: 15000 });
    if (r.status === 0 && r.stdout.trim()) {
      const info = JSON.parse(r.stdout.trim().split('\n').pop());
      return CONTENT_TABLES.some((t) => (info.counts && info.counts[t] > 0)) ? 'yes' : 'empty';
    }
  } catch {}
  return 'unknown';
}

async function snapshotDb(src, dest) {
  // 1) python3 sqlite3 .backup (API backup online resmi, sama seperti
  //    entrypoint.sh) — setia membaca WAL tanpa menghentikan proses.
  const py = await execAsync('python3', ['-c', PY_SNAPSHOT, src, dest], { timeoutMs: 120000 });
  if (py.code === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    return 'python3-backup';
  }

  // 2) node:sqlite VACUUM INTO (Node >= 22.5, eksperimental).
  const m = loadNodeSqlite();
  if (m) {
    try {
      const db = new m.DatabaseSync(src, { readOnly: true });
      try {
        db.exec(`VACUUM INTO '${String(dest).replace(/'/g, "''")}'`);
      } finally { db.close(); }
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return 'node:sqlite-vacuum-into';
    } catch (err) {
      log(`snapshot via node:sqlite gagal: ${err.message}`);
    }
  }

  // 3) Terakhir: checkpoint WAL lalu salin file (berisiko kecil kehilangan
  //    tulisan yang masuk selama penyalinan — hanya jalan bila 1&2 gagal).
  log('PERINGATAN: snapshot via wal_checkpoint + copy (fallback terakhir)');
  const cp = await execAsync('python3', ['-c', PY_CHECKPOINT, src], { timeoutMs: 60000 });
  if (cp.code !== 0) {
    const mm = loadNodeSqlite();
    if (mm) {
      const db = new mm.DatabaseSync(src);
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
    }
  }
  fs.copyFileSync(src, dest);
  return 'checkpoint+copy';
}

// --- Lock --------------------------------------------------------------------

function lockDir() { return path.join(backupDir(), 'backup.lock'); }

function acquireLock() {
  const dir = lockDir();
  fs.mkdirSync(backupDir(), { recursive: true });
  const tryMk = () => {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'pid'), `${process.pid}\n`);
      return true;
    } catch { return false; }
  };
  if (tryMk()) return true;
  // Reclaim bila pemilik mati atau lock berumur > 10 menit.
  const owner = Number.parseInt(readTextSafe(path.join(dir, 'pid')), 10);
  let stale = !isPidAlive(owner);
  try {
    if (!stale && Date.now() - fs.statSync(dir).mtimeMs > 10 * 60 * 1000) stale = true;
  } catch { stale = true; }
  if (stale) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return tryMk();
  }
  return false;
}

function releaseLock() {
  try {
    const owner = Number.parseInt(readTextSafe(path.join(lockDir(), 'pid')), 10);
    if (owner === process.pid) fs.rmSync(lockDir(), { recursive: true, force: true });
  } catch {}
}

// --- Siklus restore (restart proses OpenCode saja, tanpa restart container) -

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function opencodePort() {
  return Number(cfg('OPENCODE_PORT', '4096')) || 4096;
}

function watchdogWaitSec() {
  const n = Number(cfg('OPENCODE_BACKUP_WATCHDOG_WAIT_SEC', '30'));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30;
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

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (portListening(port)) return true;
    await sleepMs(200);
  }
  return portListening(port);
}

// Baca argv/cwd/env proses yang sedang jalan dari /proc untuk relaunch
// cadangan yang identik (hanya dipakai bila watchdog entrypoint tidak
// kunjung me-restart OpenCode). Null bila tidak terbaca.
function captureLaunchSpec(pid) {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (argv.length === 0) return null;
    let cwd = '/tmp';
    try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`) || cwd; } catch {}
    const env = {};
    for (const part of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      if (!part) continue;
      const i = part.indexOf('=');
      if (i > 0) env[part.slice(0, i)] = part.slice(i + 1);
    }
    return { argv, cwd, env };
  } catch {
    return null;
  }
}

function relaunchFromSpec(spec) {
  try {
    const child = spawn(spec.argv[0], spec.argv.slice(1), {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', (err) => log(`relaunch OpenCode error: ${err.message}`));
    const pid = child.pid || 0;
    if (pid) child.unref();
    return pid || null;
  } catch (err) {
    log(`relaunch OpenCode gagal spawn: ${err.message}`);
    return null;
  }
}

function writePidFile(pid) {
  try { fs.writeFileSync(pidFilePath(), `${pid}\n`); } catch (err) {
    log(`gagal menulis pidfile OpenCode: ${err.message}`);
  }
}

// Graceful seperti stop_opencode_gracefully() di entrypoint: TERM ke pid
// itu saja, tunggu sampai OPENCODE_SHUTDOWN_TIMEOUT, lalu KILL.
async function stopGracefully(pid) {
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

function installStagedSnapshot(staged, dest) {
  fs.renameSync(staged, dest);
  // WAL/SHM lama tidak cocok dengan file DB hasil restore — wajib dibuang.
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { fs.unlinkSync(dest + suffix); } catch {}
  }
}

// Pasang snapshot yang sudah terunduh+terverifikasi dengan siklus proses
// OpenCode. Dipanggil dari doRestore dengan lock masih dipegang; semua
// persiapan fallible (salinan pre-restore, staging file di dir tujuan)
// dilakukan SEBELUM proses dihentikan agar jendela tukar file (rename)
// hanya milidetik dan tidak balapan dengan watchdog (~2 dtk).
async function restoreWithCycle({ tmpFile, sha, dest, target, reason, ts }) {
  const pid = opencodeRunning();
  const port = opencodePort();
  if (!pid) throw new Error('restoreWithCycle dipanggil tanpa OpenCode berjalan');

  const launch = captureLaunchSpec(pid);
  if (!launch) {
    log('PERINGATAN: spec proses OpenCode dari /proc tidak terbaca — '
      + 'relaunch cadangan tidak tersedia, mengandalkan watchdog entrypoint');
  }

  let prePath = null;
  let preVerified = false;
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    fs.mkdirSync(preRestoreDir(), { recursive: true });
    prePath = path.join(preRestoreDir(), `opencode-${ts}.db`);
    try {
      await snapshotDb(dest, prePath);
      preVerified = await verifyIntegrity(prePath);
    } catch (err) {
      log(`PERINGATAN: snapshot pre-restore gagal (${err.message}) — menyimpan salinan mentah lalu tetap lanjut restore`);
    }
    if (!preVerified) {
      try { fs.unlinkSync(prePath); } catch {}
      const rawPre = path.join(preRestoreDir(), `opencode-${ts}.raw.db`);
      let copiedAny = false;
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const p = dest + suffix;
        if (fs.existsSync(p)) {
          try { fs.copyFileSync(p, rawPre + suffix); copiedAny = true; } catch {}
        }
      }
      prePath = copiedAny ? rawPre : null;
      log(`PERINGATAN: DB lokal tidak lolos integrity_check — salinan mentah disimpan (${prePath || 'tidak ada'}) dan restore tetap dilanjutkan`);
    }
  }

  const staged = `${dest}.restore-${ts}.tmp`;
  const discardStaged = () => { try { fs.unlinkSync(staged); } catch {} };
  fs.copyFileSync(tmpFile, staged);
  try { fs.chmodSync(staged, 0o600); } catch {}

  log(`restore (${reason}): menghentikan OpenCode (pid ${pid}) sesaat untuk memasang snapshot...`);
  const stopped = await stopGracefully(pid);
  if (!stopped) {
    discardStaged();
    throw new Error(`OpenCode (pid ${pid}) tidak berhenti setelah SIGTERM+SIGKILL — snapshot tidak dipasang`);
  }

  // Balapan watchdog: instance baru sudah terlanjur start sebelum file
  // ditukar? Bila ya, batalkan dengan aman — DB lama tetap berjalan.
  const guardPid = Number.parseInt(readTextSafe(pidFilePath()), 10);
  if (portListening(port) || (guardPid && guardPid !== pid && pidCmdlineIncludes(guardPid, 'opencode'))) {
    discardStaged();
    const msg = 'OpenCode sudah start lagi sebelum snapshot terpasang — snapshot tidak jadi dipasang '
      + 'dan database lama tetap berjalan. Coba tombol Restore lagi.';
    log(`restore (${reason}) dibatalkan: ${msg}`);
    return { error: msg, reason, code: 'opencode-restarted-by-watchdog', preRestore: prePath };
  }

  installStagedSnapshot(staged, dest);

  let restartVia = null;
  const waitSec = watchdogWaitSec();
  if (await waitForPort(port, waitSec * 1000)) {
    restartVia = 'watchdog';
  } else if (launch) {
    log(`watchdog tidak me-restart OpenCode dalam ${waitSec}s — relaunch cadangan dari spec proses lama...`);
    const newPid = relaunchFromSpec(launch);
    if (newPid) {
      writePidFile(newPid);
      if (await waitForPort(port, 30000)) restartVia = 'relaunch';
    }
  }

  if (!restartVia) {
    // Gagal start: rollback ke salinan pre-restore lalu coba start lagi.
    let rolledBack = false;
    try {
      if (prePath && preVerified && fs.existsSync(prePath)) {
        const stagedRollback = `${dest}.restore-${ts}.rollback.tmp`;
        fs.copyFileSync(prePath, stagedRollback);
        try { fs.chmodSync(stagedRollback, 0o600); } catch {}
        installStagedSnapshot(stagedRollback, dest);
        if (launch) {
          const rp = relaunchFromSpec(launch);
          if (rp) {
            writePidFile(rp);
            rolledBack = await waitForPort(port, 30000);
          }
        }
      }
    } catch (err) {
      log(`rollback restore gagal: ${err.message}`);
    }
    const msg = rolledBack
      ? `snapshot terpasang tapi OpenCode gagal start — database sudah dikembalikan ke salinan pre-restore (${prePath}) dan OpenCode jalan lagi`
      : `snapshot terpasang tapi OpenCode gagal start dan rollback tidak berhasil — snapshot aktif di ${dest}, salinan sebelumnya di ${prePath}; nyalakan OpenCode manual`;
    saveState({ lastError: msg, lastRunAt: nowIso() });
    log(`restore (${reason}) GAGAL START OPENCODE: ${msg}`);
    return { error: msg, reason, code: 'opencode-start-failed', preRestore: prePath, rolledBack };
  }

  saveState({
    lastRestoreAt: nowIso(),
    lastSha256: sha,
    lastError: null,
    lastRunAt: nowIso(),
  });
  log(`restore (${reason}) berhasil dari ${target.display} -> ${dest} `
    + `(OpenCode di-restart via ${restartVia}; container & project lain tetap hidup)`);
  return {
    success: true, reason, sha256: sha, repo: target.display, dest,
    opencodeWasRunning: true, restartedOpencode: true, restartVia, preRestore: prePath,
  };
}

// --- Operasi utama -----------------------------------------------------------

function opencodeRunning() {
  const raw = readTextSafe(pidFilePath());
  const pid = Number.parseInt(raw, 10);
  return Number.isInteger(pid) && pid > 0 && pidCmdlineIncludes(pid, 'opencode') ? pid : 0;
}

async function doBackup(reason = 'interval') {
  if (!backupEnabled()) {
    log(`backup (${reason}) dilewati: OPENCODE_BACKUP_GITHUB=0`);
    return { skipped: 'disabled', reason };
  }
  if (!acquireLock()) {
    log(`backup (${reason}) dilewati: backup/restore lain sedang berjalan`);
    return { skipped: 'locked', reason };
  }
  const src = dbPath();
  const ts = Date.now();
  let snap = null;
  let gz = null;
  try {
    if (!fs.existsSync(src) || fs.statSync(src).size === 0) {
      throw new Error(`database tidak ditemukan/kosong: ${src}`);
    }
    fs.mkdirSync(tmpDir(), { recursive: true });
    snap = path.join(tmpDir(), `snapshot-${ts}.db`);
    const method = await snapshotDb(src, snap);

    if (!(await verifyIntegrity(snap))) {
      throw new Error('snapshot gagal integrity_check — push dibatalkan');
    }
    const info = await inspectDb(snap);
    if (!info || !info.tables || info.tables.length === 0) {
      throw new Error('snapshot tanpa tabel — push dibatalkan');
    }
    const snapSize = fs.statSync(snap).size;
    if (snapSize < 1024) throw new Error(`snapshot terlalu kecil (${snapSize} byte) — push dibatalkan`);

    const sha = await sha256File(snap);
    const st = loadState();
    if (sha === st.lastSha256 && st.lastPushAt) {
      log(`backup (${reason}) dilewati: isi database tidak berubah sejak push terakhir (sha256 ${sha.slice(0, 12)})`);
      saveState({ lastRunAt: nowIso(), lastError: null });
      return { skipped: 'unchanged', reason, sha256: sha, method };
    }

    gz = path.join(tmpDir(), `opencode-${ts}.db.gz`);
    await pipeline(fs.createReadStream(snap), zlib.createGzip(), fs.createWriteStream(gz));
    const gzSize = fs.statSync(gz).size;

    const target = await resolveTarget();
    const manifest = {
      tool: PROJECT,
      version: 1,
      createdAt: nowIso(),
      reason,
      sha256: sha,
      dbSizeBytes: snapSize,
      gzSizeBytes: gzSize,
      snapshotMethod: method,
      hostname: os.hostname(),
      tables: info.tables,
    };

    const rolling = backupRolling();
    let prep = await prepareClone(target);
    writeBackupFiles(prep.dir, gz, manifest);
    let result;
    try {
      result = await commitAndPush(prep.dir, sha, rolling);
    } catch (err) {
      if (err.code !== 'PUSH_REJECTED_AFTER_RESET') throw err;
      // commitAndPush sudah fetch+reset ke remote; tulis ulang & commit lagi.
      prep = await prepareClone(target);
      writeBackupFiles(prep.dir, gz, manifest);
      result = await commitAndPush(prep.dir, sha, rolling);
    }

    saveState({
      lastSha256: sha,
      lastBackupAt: nowIso(),
      ...(result.pushed ? { lastPushAt: nowIso() } : {}),
      lastError: null,
      consecutiveFailures: 0,
      lastRunAt: nowIso(),
      lastSizeBytes: snapSize,
      lastRepo: target.display,
    });
    log(`backup (${reason}) berhasil -> ${target.display} `
      + `(${snapSize} byte, gz ${gzSize}, sha256 ${sha.slice(0, 12)}, metode ${method}, `
      + `${result.pushed ? (result.amended ? 'commit rolling' : 'commit baru') : 'tanpa perubahan di git'})`);
    return {
      success: true, reason, sha256: sha, method,
      repo: target.display, pushed: Boolean(result.pushed), amended: Boolean(result.amended),
    };
  } catch (err) {
    const st = loadState();
    saveState({
      lastError: String(err && err.message || err),
      lastRunAt: nowIso(),
      consecutiveFailures: (st.consecutiveFailures || 0) + 1,
    });
    log(`backup (${reason}) GAGAL: ${err && err.message || err}`);
    return { error: String(err && err.message || err), reason };
  } finally {
    for (const f of [snap, gz]) {
      if (f) { try { fs.unlinkSync(f); } catch {} }
    }
    releaseLock();
  }
}

async function doRestore({ force = false, restartOpencode = false, reason = 'manual' } = {}) {
  if (!acquireLock()) {
    log(`restore (${reason}) dilewati: backup/restore lain sedang berjalan`);
    return { skipped: 'locked', reason };
  }
  const dest = dbPath();
  const ts = Date.now();
  let tmpFile = null;
  try {
    const target = await resolveTarget();
    const prep = await prepareClone(target);
    const gzInRepo = path.join(prep.dir, 'opencode.db.gz');
    if (!prep.hasHead || !fs.existsSync(gzInRepo)) {
      log(`restore (${reason}): belum ada backup di ${target.display} — mulai dari database lokal`);
      return { skipped: 'no-backup', reason, repo: target.display };
    }

    const manifest = readJsonSafe(path.join(prep.dir, 'manifest.json'));
    const destExists = fs.existsSync(dest) && fs.statSync(dest).size > 0;
    const dataState = destExists ? inspectDbUserDataState(dest) : 'empty';
    if (destExists && dataState !== 'empty' && !force) {
      const msg = dataState === 'unknown'
        ? `database lokal (${dest}) tidak bisa diverifikasi isinya — restore dilewati demi keamanan. Pakai --force untuk menimpa (salinan lama disimpan di pre-restore/).`
        : `database lokal sudah berisi data sesi (${dest}) — restore dilewati. Pakai --force / OPENCODE_RESTORE_FORCE=1 untuk menimpa (salinan lama disimpan di pre-restore/).`;
      log(`restore (${reason}) dilewati: ${msg}`);
      return { skipped: dataState === 'unknown' ? 'target-unknown' : 'target-exists', reason, repo: target.display };
    }

    fs.mkdirSync(tmpDir(), { recursive: true });
    tmpFile = path.join(tmpDir(), `restore-${ts}.db`);
    await pipeline(fs.createReadStream(gzInRepo), zlib.createGunzip(), fs.createWriteStream(tmpFile));

    if (!(await verifyIntegrity(tmpFile))) {
      throw new Error('hasil restore gagal integrity_check — install dibatalkan');
    }
    const sha = await sha256File(tmpFile);
    if (manifest && manifest.sha256 && manifest.sha256 !== sha) {
      throw new Error(`sha256 hasil restore (${sha.slice(0, 12)}) != manifest (${String(manifest.sha256).slice(0, 12)}) — install dibatalkan`);
    }

    const runningNow = opencodeRunning();
    if (runningNow) {
      if (!restartOpencode) {
        const msg = `OpenCode masih berjalan (pid ${runningNow}) — restore ditolak. `
          + 'Pakai tombol Restore di dashboard (siklus restart proses OpenCode saja, '
          + 'container tidak ikut restart) atau hentikan OpenCode dulu lalu ulangi.';
        log(`restore (${reason}) DITOLAK: ${msg}`);
        return { error: msg, reason, code: 'opencode-running' };
      }
      return await restoreWithCycle({ tmpFile, sha, dest, target, reason, ts });
    }

    if (destExists) {
      fs.mkdirSync(preRestoreDir(), { recursive: true });
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const p = dest + suffix;
        if (fs.existsSync(p)) {
          try { fs.copyFileSync(p, path.join(preRestoreDir(), `opencode-${ts}.db${suffix}`)); } catch {}
        }
      }
      log(`salinan pre-restore disimpan di ${path.join(preRestoreDir(), `opencode-${ts}.db`)}`);
    }

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const installTmp = `${dest}.restore-${process.pid}.tmp`;
    fs.copyFileSync(tmpFile, installTmp);
    try { fs.chmodSync(installTmp, 0o600); } catch {}
    fs.renameSync(installTmp, dest);
    // WAL/SHM lama tidak cocok dengan file DB hasil restore — wajib dibuang.
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { fs.unlinkSync(dest + suffix); } catch {}
    }

    saveState({
      lastRestoreAt: nowIso(),
      lastSha256: sha,
      lastError: null,
      lastRunAt: nowIso(),
    });
    log(`restore (${reason}) berhasil dari ${target.display} -> ${dest} (sha256 ${sha.slice(0, 12)})`);
    return { success: true, reason, sha256: sha, repo: target.display, dest };
  } catch (err) {
    saveState({ lastError: String(err && err.message || err), lastRunAt: nowIso() });
    log(`restore (${reason}) GAGAL: ${err && err.message || err}`);
    return { error: String(err && err.message || err), reason };
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch {} }
    releaseLock();
  }
}

async function startupRestoreCheck() {
  if (!backupEnabled()) return;
  const db = dbPath();
  const runningPid = opencodeRunning();
  const dataState = inspectDbUserDataState(db);
  if (dataState === 'unknown') {
    log(`PERINGATAN: isi database lokal (${db}) tidak bisa diperiksa — auto-restore startup dilewati demi keamanan.`);
    return;
  }
  const hasData = dataState === 'yes';
  if (runningPid) {
    if (!hasData) {
      // OpenCode terlanjur start dengan DB kosong (mis. boot pertama di
      // volume baru, sebelum repo project ter-sync). JANGAN tukar file DB
      // yang sedang dibuka proses — hanya beri peringatan yang jelas.
      try {
        const target = await resolveTarget();
        const prep = await prepareClone(target);
        if (prep.hasHead && fs.existsSync(path.join(prep.dir, 'opencode.db.gz'))) {
          log('PERINGATAN: OpenCode berjalan dengan database lokal kosong, '
            + `padahal ada backup di ${target.display}. Restore tidak dilakukan diam-diam saat OpenCode hidup. `
            + 'Klik tombol Restore di dashboard project ini (/opencode-backup/) — OpenCode akan '
            + 'berhenti sesaat lalu nyala lagi dengan database hasil restore; container tidak restart.');
        }
      } catch {}
    }
    return;
  }
  if (!hasData) {
    log('database lokal kosong dan OpenCode tidak berjalan — mencoba restore dari GitHub...');
    const force = cfgBool('OPENCODE_RESTORE_FORCE', false) || process.env.OPENCODE_RESTORE_FORCE === '1';
    await doRestore({ force, reason: 'startup' });
  }
}

// --- HTTP server (serve) ------------------------------------------------------

function authToken() {
  return process.env.OPENCODE_BACKUP_TOKEN || process.env.SERVER_TOKEN || '';
}

function isAuthorized(req) {
  const token = authToken();
  if (!token) return true; // tanpa token terkonfigurasi: mode lokal/dev
  const header = req.headers.authorization || req.headers['x-access-token'] || '';
  const given = header.replace(/^Bearer\s+/i, '').trim();
  return Boolean(given) && timingSafeEq(given, token);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => {
      data += d;
      if (data.length > limit) { req.destroy(); reject(new Error('body terlalu besar')); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const INDEX_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenCode Backup (GitHub)</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:720px;padding:0 1rem;color:#17212b}
code{background:#eef2f7;padding:1px 5px;border-radius:4px}
button{padding:.5rem 1rem;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer;margin-right:.5rem}
button:disabled{opacity:.6;cursor:wait}
input{padding:.45rem;border:1px solid #cbd5e1;border-radius:6px;min-width:280px}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;white-space:pre-wrap;overflow:auto}
.warn{background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:.75rem 1rem}
</style></head><body>
<h1>Backup Database OpenCode &rarr; GitHub</h1>
<p>Snapshot berkala <code>opencode.db</code> (online, aman saat OpenCode hidup)
di-push ke repo privat terpisah. Tombol <b>Restore</b> di halaman ini
memasang snapshot GitHub terbaru dengan siklus proses OpenCode saja:
OpenCode berhenti sesaat lalu nyala lagi — container tidak restart.</p>
<p class="warn">Endpoint di halaman ini butuh token (<code>OPENCODE_BACKUP_TOKEN</code> /
<code>SERVER_TOKEN</code>) lewat header <code>Authorization: Bearer &hellip;</code> —
token hanya tersimpan di tab ini.</p>
<label>Token<br><input id="tok" type="password" autocomplete="current-password"></label>
<p>
<button id="btnStatus">Muat status</button>
<button id="btnBackup">Backup sekarang</button>
<button id="btnRestore">Restore (OpenCode mati)</button>
</p>
<pre id="out">Belum ada output.</pre>
<script>
const out = document.getElementById('out');
const tok = document.getElementById('tok');
function show(t){ out.textContent = t; }
async function call(method, path, body){
  const r = await fetch(path, {method, headers:{
    'Authorization': 'Bearer ' + tok.value,
    ...(body ? {'Content-Type':'application/json'} : {})
  }, body: body ? JSON.stringify(body) : undefined});
  return r.status + ' ' + await r.text();
}
async function busy(btn, fn){
  btn.disabled = true;
  try { show(await fn()); } catch(e){ show('Gagal: ' + e.message); }
  btn.disabled = false;
}
document.getElementById('btnStatus').onclick = (e)=>busy(e.target, ()=>call('GET','status'));
document.getElementById('btnBackup').onclick = (e)=>busy(e.target, ()=>call('POST','backup',{}));
document.getElementById('btnRestore').onclick = (e)=>{
  if(!confirm('Restore snapshot dari repo backup ke database OpenCode? OpenCode akan berhenti sesaat lalu nyala lagi otomatis (container & project lain tetap hidup; sesi/terminal yang sedang aktif di OpenCode terputus). Database saat ini disimpan dulu di pre-restore/.')) return;
  busy(e.target, ()=>call('POST','restore',{force:true, restartOpencode:true}));
};
</script>
</body></html>`;

async function statusPayload() {
  const target = await resolveTarget();
  const db = dbPath();
  let dbSize = null;
  try { dbSize = fs.statSync(db).size; } catch {}
  return {
    project: PROJECT,
    enabled: backupEnabled(),
    config: {
      provider: backupProvider(),
      repo: target.display,
      branch: backupBranch(),
      rolling: backupRolling(),
      autoCreateRepo: backupAutoCreate(),
      intervalSec: backupIntervalSec(),
      backupDir: backupDir(),
      dbPath: db,
      dbSizeBytes: dbSize,
      pidFile: pidFilePath(),
    },
    opencode: { running: Boolean(opencodeRunning()), pid: opencodeRunning() || null, port: opencodePort() },
    state: loadState(),
    time: nowIso(),
  };
}

async function startServer() {
  const port = Number(process.env.PORT || 5057) || 5057;
  if (!authToken()) {
    log('PERINGATAN: token HTTP kosong (OPENCODE_BACKUP_TOKEN/SERVER_TOKEN) — semua endpoint terbuka. '
      + 'Di bawah manager, NEED_TOKEN=1 di project.env mengisinya dari SERVER_TOKEN.');
  }

  let timer = null;
  let nextRunAt = null;
  const schedule = (delaySec) => {
    if (timer) clearTimeout(timer);
    nextRunAt = new Date(Date.now() + delaySec * 1000);
    timer = setTimeout(async () => {
      await doBackup('interval');
      schedule(backupIntervalSec());
    }, delaySec * 1000);
    if (timer.unref) timer.unref();
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const p = url.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'GET' && p === '/healthz') {
        sendJson(res, 200, { status: 'ok', project: PROJECT, enabled: backupEnabled(), time: nowIso() });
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
        const payload = await statusPayload();
        payload.nextRunAt = nextRunAt ? nextRunAt.toISOString() : null;
        sendJson(res, 200, payload);
        return;
      }
      if (req.method === 'POST' && p === '/backup') {
        const result = await doBackup('http');
        if (result.skipped === 'locked') sendJson(res, 409, result);
        else if (result.error) sendJson(res, 502, result);
        else sendJson(res, 200, result);
        return;
      }
      if (req.method === 'POST' && p === '/restore') {
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch { body = {}; }
        const result = await doRestore({
          force: body.force === true,
          restartOpencode: body.restartOpencode === true,
          reason: 'http',
        });
        if (result.error) {
          const conflict = result.code === 'opencode-running' || result.code === 'opencode-restarted-by-watchdog';
          sendJson(res, conflict ? 409 : 502, result);
        }
        else if (result.skipped === 'target-exists' || result.skipped === 'locked') sendJson(res, 409, result);
        else if (result.skipped === 'no-backup') sendJson(res, 404, result);
        else sendJson(res, 200, result);
        return;
      }
      sendJson(res, 404, { error: `route tidak ditemukan: ${req.method} ${p}` });
    } catch (err) {
      sendJson(res, 500, { error: String(err && err.message || err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });
  log(`listen http://0.0.0.0:${port}/ (route /${PROJECT}/ via front-proxy)`);
  log(`target ${backupProvider()}: ${(await resolveTarget()).display} branch=${backupBranch()} rolling=${backupRolling()} interval=${backupIntervalSec()}s`);

  await startupRestoreCheck();
  if (backupEnabled()) {
    schedule(firstDelaySec());
    log(`backup berkala aktif: pertama dalam ${firstDelaySec()}s, lalu tiap ${backupIntervalSec()}s`);
  } else {
    log('backup berkala NONAKTIF (OPENCODE_BACKUP_GITHUB=0)');
  }

  const shutdown = () => {
    if (timer) clearTimeout(timer);
    cleanupAskpass();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref?.();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return new Promise(() => {}); // hidup sampai sinyal
}

// --- CLI ---------------------------------------------------------------------

function parseFlag(argv, name) {
  return argv.includes(name);
}

function parseReason(argv) {
  const a = argv.find((x) => x.startsWith('--reason='));
  return a ? a.slice('--reason='.length) : null;
}

async function run(argv) {
  const cmd = argv[0] || 'serve';
  try {
    if (cmd === 'serve') {
      await startServer();
      return 0;
    }
    if (cmd === 'backup') {
      const result = await doBackup(parseReason(argv) || 'cli');
      console.log(JSON.stringify(result, null, 2));
      return result.error ? 1 : 0;
    }
    if (cmd === 'restore') {
      const restartOpencode = parseFlag(argv, '--restart-opencode');
      const force = parseFlag(argv, '--force')
        || process.env.OPENCODE_RESTORE_FORCE === '1'
        || cfgBool('OPENCODE_RESTORE_FORCE', false);
      const result = await doRestore({ force, restartOpencode, reason: parseReason(argv) || 'cli' });
      console.log(JSON.stringify(result, null, 2));
      if (result.success || result.skipped === 'no-backup' || result.skipped === 'target-exists') return 0;
      return 1;
    }
    if (cmd === 'status') {
      console.log(JSON.stringify(await statusPayload(), null, 2));
      return 0;
    }
    if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
      console.log([
        `Pakai: node backup.js <serve|backup|restore|status>`,
        `  serve            HTTP + loop backup berkala (default, via npm start)`,
        `  backup           Satu kali snapshot DB + push ke GitHub`,
        `  restore [--force] [--restart-opencode] Satu kali restore dari GitHub; dengan --restart-opencode OpenCode berhenti sesaat lalu nyala lagi (container tidak restart)`,
        `  status           Tampilkan konfigurasi + state terakhir (JSON)`,
      ].join('\n'));
      return 0;
    }
    console.error(`Perintah tidak dikenal: ${cmd}`);
    return 2;
  } finally {
    cleanupAskpass();
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(`[${PROJECT}] FATAL: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
}

module.exports = { run, doBackup, doRestore, statusPayload };
