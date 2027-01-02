#!/usr/bin/env python3
"""Front proxy untuk publikasi Manus (satu port publish).

Port publish platform hanya bisa satu (PORT, default 8000). Di Docker lokal
system-server memang di 8000 dan gateway OpenCode di 5055 terpisah. Di sini
proxy kecil ini duduk di PORT:
  - /                     -> proyek node-project/home (routes.json["/"]),
                             fallback system-server 8001 (tidak pernah ke OpenCode)
  - /oc                   -> 302 /oc/ (bersihkan cookie oc=1 lama)
  - /oc/*                 -> gateway 127.0.0.1:5055 (strip dilakukan di gateway,
                             HTML disisipi fix pathname agar SPA tidak error)
  - path absolut UI OpenCode (/_assets/, /icons/, /api/, /event, /global,
    /pty, /site.webmanifest, /favicon.ico) & route UI dikenal (/automations,
    /settings, /connect, /components, /new-session, /server/<id>/session/<id>)
                          -> gateway 127.0.0.1:5055
  - route project node-project (/pingy, /desktop, /client-xray, dst.)
                          -> port proyek ybs dari ROUTES_FILE (prefix di-strip)
  - /xray, /xray/ (GET)   -> info Xray + URL vless:// lengkap (wajib auth)
  - /xray/uri (GET)       -> teks polos URL vless:// lengkap (wajib auth)
  - path system (/info, /files/*, /repo/*, /login, /logout, /healthz, dst.)
                          -> system-server 8001
  - selain itu            -> proyek home (jika routes.json["/"] aktif), else 404
Subdomain opsional (via header Host/X-Forwarded-Host):
  OPENCODE_HOSTS=oc.domain.com     -> seluruh host ke OpenCode native di "/"
  HOME_HOSTS=app.domain.com        -> pastikan host selalu ke home/system
  PROJECT_HOST_MAP=pingy.domain.com=/pingy  (catatan: desktop KasmVNC tetap di subpath /desktop/)
Auth: /oc TIDAK dicek di sini (OpenCode punya login Basic sendiri:
user opencode, password SERVER_TOKEN) supaya aset/_assets bisa dimuat
browser tanpa token query. Rute system-server tetap dicek token oleh
supervisor.sh sendiri; /api/* milik pingy dicek token oleh pingy sendiri
(PINGY_TOKEN).
Env: FRONT_PORT (default $PORT/8000), SYSTEM_PORT (default 8001),
     GATEWAY_PORT (default 5055), PINGY_PORT (default 5056, fallback
     route /pingy bila ROUTES_FILE belum ada),
     ROUTES_FILE (default /data/container-runtime/routes/routes.json)
"""

import gzip
import hashlib
import hmac
import html
import http.client
import json
import zlib
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

HOST = os.environ.get("FRONT_HOST", "0.0.0.0")
PORT = int(os.environ.get("FRONT_PORT") or os.environ.get("PORT") or "8000")
SYSTEM_PORT = int(os.environ.get("SYSTEM_PORT", "8001"))
GATEWAY_PORT = int(os.environ.get("GATEWAY_PORT", "5055"))
PINGY_PORT = int(os.environ.get("PINGY_PORT", "5056"))
XRAY_PORT = int(os.environ.get("XRAY_PORT", "443"))
MAX_BODY = int(os.environ.get("FRONT_MAX_BODY_MB", "64")) * 1024 * 1024
ROUTES_FILE = os.environ.get("ROUTES_FILE", "/data/container-runtime/routes/routes.json")
FRONT_PROXY_CONFIG = os.environ.get("FRONT_PROXY_CONFIG", "/data/container-runtime/front-proxy.json")
XRAY_DATA_DIR = os.environ.get("XRAY_DATA_DIR", "/data/xray")
XRAY_CLIENT_FILE = os.path.join(XRAY_DATA_DIR, "client.txt")
XRAY_CLIENT_HOST = os.environ.get("XRAY_CLIENT_HOST", "").strip()
TOKEN_FILE = os.environ.get("TOKEN_FILE", "/data/server-token")
ALLOW_NO_AUTH = os.environ.get("ALLOW_NO_AUTH", "0") == "1"


def _parse_host_set(raw):
    out = set()
    for part in (raw or "").split(","):
        h = part.strip().lower().split(":", 1)[0]
        if h:
            out.add(h)
    return out


def _parse_project_host_map(raw):
    out = {}
    text = (raw or "").strip()
    if not text:
        return out
    if text.startswith("{"):
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                for k, v in data.items():
                    if isinstance(k, str) and isinstance(v, str) and v.startswith("/"):
                        out[k.strip().lower().split(":", 1)[0]] = v.rstrip("/") or "/"
                return out
        except Exception:
            pass
    for item in text.split(","):
        if "=" not in item:
            continue
        k, v = item.split("=", 1)
        host = k.strip().lower().split(":", 1)[0]
        route = v.strip()
        if host and route.startswith("/"):
            out[host] = route.rstrip("/") or "/"
    return out


OPENCODE_HOSTS = _parse_host_set(os.environ.get("OPENCODE_HOSTS", ""))
HOME_HOSTS = _parse_host_set(os.environ.get("HOME_HOSTS", ""))
PROJECT_HOST_MAP = _parse_project_host_map(os.environ.get("PROJECT_HOST_MAP", ""))
_runtime_cfg_cache = {"mtime": None, "data": None}


def _load_runtime_cfg():
    """Baca override runtime dari FRONT_PROXY_CONFIG (auto-reload saat mtime berubah)."""
    try:
        st = os.stat(FRONT_PROXY_CONFIG)
        mtime = st.st_mtime_ns
    except OSError:
        _runtime_cfg_cache["mtime"] = None
        _runtime_cfg_cache["data"] = None
        return {}
    if _runtime_cfg_cache["mtime"] == mtime and isinstance(_runtime_cfg_cache["data"], dict):
        return _runtime_cfg_cache["data"]
    try:
        with open(FRONT_PROXY_CONFIG, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            _runtime_cfg_cache["mtime"] = mtime
            _runtime_cfg_cache["data"] = data
            return data
    except Exception:
        pass
    return _runtime_cfg_cache["data"] if isinstance(_runtime_cfg_cache["data"], dict) else {}


def _effective_opencode_hosts():
    rc = _load_runtime_cfg()
    raw = rc.get("OPENCODE_HOSTS")
    if isinstance(raw, list):
        return _parse_host_set(",".join(str(x) for x in raw))
    if isinstance(raw, str) and raw.strip():
        return _parse_host_set(raw)
    return OPENCODE_HOSTS


def _effective_home_hosts():
    rc = _load_runtime_cfg()
    raw = rc.get("HOME_HOSTS")
    if isinstance(raw, list):
        return _parse_host_set(",".join(str(x) for x in raw))
    if isinstance(raw, str) and raw.strip():
        return _parse_host_set(raw)
    return HOME_HOSTS


def _effective_project_host_map():
    rc = _load_runtime_cfg()
    raw = rc.get("PROJECT_HOST_MAP")
    if isinstance(raw, dict):
        return _parse_project_host_map(json.dumps(raw))
    if isinstance(raw, str) and raw.strip():
        return _parse_project_host_map(raw)
    return PROJECT_HOST_MAP


def _effective_xray_client_host():
    rc = _load_runtime_cfg()
    raw = rc.get("XRAY_CLIENT_HOST")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return XRAY_CLIENT_HOST


def _request_host(headers):
    raw = headers.get("X-Forwarded-Host") or headers.get("Host") or ""
    raw = raw.split(",", 1)[0].strip().lower()
    if raw.startswith("[") and "]" in raw:
        return raw
    return raw.split(":", 1)[0]

UPSTREAM_PREFIXES = (
    "/_assets/", "/icons/", "/api/", "/api", "/event", "/global", "/pty",
    "/site.webmanifest", "/favicon.ico",
)

REQ_DROP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "trailers", "transfer-encoding", "upgrade", "host",
    "content-length", "x-opencode-subdomain",
}
RESP_DROP = {"connection", "keep-alive", "transfer-encoding"}

SYSTEM_PATHS = {
    "/", "/healthz", "/health", "/info", "/tools", "/exec", "/run",
    "/login", "/logout",
}
SYSTEM_PREFIXES = ("/files/", "/repo/")


def _is_system_path(path):
    return path in SYSTEM_PATHS or path.startswith(SYSTEM_PREFIXES)


# Route project node-project: {"/pingy": 5056, ...} ditulis supervisor ke
# ROUTES_FILE setiap kali daftar project berubah; muat ulang hanya bila
# mtime berubah. Bila file belum ada (supervisor belum pernah menulis),
# pakai fallback bawaan /pingy agar project pingy tetap bisa dibuka.
_routes_cache = {}
_routes_mtime = None


_RESERVED_EXACT = {"/exec", "/run", "/info", "/tools", "/health", "/healthz", "/login", "/logout", "/dashboard"}
_RESERVED_PREFIXES = ("/oc", "/api", "/repo", "/files")


def _is_reserved_route(path):
    if path in _RESERVED_EXACT:
        return True
    return any(path == p or path.startswith(p + "/") for p in _RESERVED_PREFIXES)


def _load_routes():
    global _routes_cache, _routes_mtime
    try:
        mtime = os.stat(ROUTES_FILE).st_mtime
    except OSError:
        return {"/pingy": PINGY_PORT}
    if mtime == _routes_mtime:
        return _routes_cache
    loaded = {}
    try:
        with open(ROUTES_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            for route_path, port in data.items():
                if not isinstance(route_path, str) or not isinstance(port, int):
                    continue
                normalized = "/" if route_path == "/" else route_path.rstrip("/")
                if not normalized.startswith("/") or _is_reserved_route(normalized):
                    continue
                loaded[normalized] = port
    except Exception:
        # File korup/sebagian tertulis: pakai cache terakhir, atau fallback
        # /pingy bila belum pernah berhasil memuat apa pun (bukan 404 semua).
        loaded = _routes_cache if _routes_cache else {"/pingy": PINGY_PORT}
    _routes_cache = loaded
    _routes_mtime = mtime
    return _routes_cache


def _match_project_route(path):
    routes = _load_routes()
    for route_path, port in sorted(routes.items(), key=lambda kv: -len(kv[0])):
        if route_path == "/":
            continue
        if path == route_path or path.startswith(route_path + "/"):
            rest = path[len(route_path):] or "/"
            if not rest.startswith("/"):
                rest = "/" + rest
            return route_path, port, rest
    return None


def _get_server_token():
    tok = (os.environ.get("SERVER_TOKEN") or "").strip()
    if tok:
        return tok
    try:
        with open(TOKEN_FILE, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def _parse_cookies(header):
    out = {}
    for part in (header or "").split(";"):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        out[k.strip()] = v.strip()
    return out


def _is_system_authed(headers):
    if ALLOW_NO_AUTH:
        return True
    token = _get_server_token()
    if not token:
        return False
    auth = (headers.get("Authorization") or "").strip()
    if auth:
        candidate = auth[7:].strip() if auth.lower().startswith("bearer ") else auth
        if candidate and hmac.compare_digest(candidate, token):
            return True
    xat = (headers.get("X-Access-Token") or "").strip()
    if xat and hmac.compare_digest(xat, token):
        return True
    sess = _parse_cookies(headers.get("Cookie") or "").get("ss_session", "")
    if sess:
        expected = hashlib.sha256(f"system-server-session:v1:{token}".encode("utf-8")).hexdigest()
        if hmac.compare_digest(sess, expected):
            return True
    return False


_VLESS_RE = re.compile(r"vless://(?:<SERVER_IP_OR_DOMAIN>|[^\s\"'<>])+")


def _read_xray_client_info():
    try:
        with open(XRAY_CLIENT_FILE, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return {"exists": False, "uri": "", "placeholder": False, "fields": {}, "path": XRAY_CLIENT_FILE}

    m = _VLESS_RE.search(text)
    uri = m.group(0) if m else ""
    _xray_host = _effective_xray_client_host()
    if uri and "<SERVER_IP_OR_DOMAIN>" in uri and _xray_host:
        host_val = f"[{_xray_host}]" if (":" in _xray_host and not _xray_host.startswith("[")) else _xray_host
        uri = uri.replace("<SERVER_IP_OR_DOMAIN>", host_val)

    fields = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        k = k.strip()
        v = v.strip()
        if k in ("UUID", "PublicKey (pbk)", "ShortId (sid)", "SNI", "Port", "Flow") and v:
            fields[k] = v

    return {
        "exists": True,
        "uri": uri,
        "placeholder": "<SERVER_IP_OR_DOMAIN>" in uri,
        "fields": fields,
        "path": XRAY_CLIENT_FILE,
    }


def _render_xray_page(authed):
    port_esc = html.escape(str(XRAY_PORT))
    if not authed:
        top_card = (
            '<div class="card warn"><h2>Login diperlukan untuk melihat URL VLESS lengkap</h2>'
            '<p>Demi keamanan, link <code>vless://&hellip;</code> lengkap (berisi UUID, public key, dan short ID) '
            'hanya ditampilkan setelah login. Koneksi proxy Xray sendiri tetap langsung (TCP) ke port '
            f'<code>{port_esc}</code>, bukan lewat port HTTP publish ini.</p>'
            '<p><a class="btn" href="/login">Masuk di /login</a></p></div>'
        )
        script = ""
    else:
        info = _read_xray_client_info()
        if not info["exists"]:
            top_card = (
                '<div class="card warn"><h2>File client.txt belum tersedia</h2>'
                f'<p>Belum ditemukan di <code>{html.escape(info["path"])}</code>. '
                'Pastikan project <code>xray</code> sudah berjalan lalu muat ulang halaman ini.</p></div>'
            )
            script = ""
        elif not info["uri"]:
            top_card = (
                '<div class="card warn"><h2>URL vless:// tidak ditemukan</h2>'
                f'<p>File <code>{html.escape(info["path"])}</code> ada, tetapi tidak memuat URI <code>vless://</code> yang valid.</p></div>'
            )
            script = ""
        else:
            uri_esc = html.escape(info["uri"], quote=True)
            ph_html = ""
            if info["placeholder"]:
                ph_html = (
                    '<p class="hint">Host masih berupa placeholder <code>&lt;SERVER_IP_OR_DOMAIN&gt;</code>. '
                    'Isi IP/domain server di bawah (atau set env <code>XRAY_CLIENT_HOST</code>):</p>'
                    '<input id="hostFix" type="text" placeholder="mis. 203.0.113.10 atau domainkamu.com">'
                )
            rows = ""
            for label in ("UUID", "PublicKey (pbk)", "ShortId (sid)", "SNI", "Port", "Flow"):
                if label in info["fields"]:
                    rows += f"<tr><th>{html.escape(label)}</th><td><code>{html.escape(info['fields'][label])}</code></td></tr>"
            fields_html = (
                f'<div class="card"><h2>Detail koneksi aktif</h2><table>{rows}</table></div>'
                if rows else ""
            )
            top_card = (
                '<div class="card"><h2>URL VLESS Lengkap</h2>'
                f'{ph_html}'
                f'<textarea id="vlessUri" readonly rows="4" spellcheck="false">{uri_esc}</textarea>'
                '<div class="actions">'
                '<button id="btnCopy" type="button">Salin URL</button>'
                '<a class="btn sec" href="/xray/uri" target="_blank" rel="noopener">Teks polos (/xray/uri)</a>'
                '<span id="copyMsg" class="hint"></span>'
                '</div></div>'
                f'{fields_html}'
            )
            script = """<script>
(function(){
  var ta = document.getElementById('vlessUri');
  var base = ta ? ta.value : '';
  var hf = document.getElementById('hostFix');
  if (hf && ta) {
    hf.addEventListener('input', function(){
      var h = hf.value.trim();
      if (!h) { ta.value = base; return; }
      var fmt = (h.indexOf(':') !== -1 && h[0] !== '[') ? '[' + h + ']' : h;
      ta.value = base.replace('<SERVER_IP_OR_DOMAIN>', fmt);
    });
  }
  var btn = document.getElementById('btnCopy');
  var msg = document.getElementById('copyMsg');
  if (btn && ta) {
    btn.addEventListener('click', function(){
      var val = ta.value;
      function done(ok){ if (msg) msg.textContent = ok ? 'Tersalin!' : 'Gagal menyalin otomatis, pilih & salin manual.'; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(val).then(function(){ done(true); }, function(){
          ta.select();
          try { done(document.execCommand('copy')); } catch(e) { done(false); }
        });
      } else {
        ta.select();
        try { done(document.execCommand('copy')); } catch(e) { done(false); }
      }
    });
  }
})();
</script>"""

    return f"""<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Xray — URL VLESS &amp; Cara Pakai</title><style>
body{{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f6f8;color:#17212b}}
main{{max-width:820px;margin:20px auto;padding:0 12px 40px}}
.card{{background:#fff;border-radius:10px;padding:18px;margin-top:14px;box-shadow:0 1px 4px #0002}}
h1{{font-size:22px;margin:0}}h2{{font-size:16px;margin:0 0 8px}}
p,li{{font-size:14px;line-height:1.65}}code{{background:#eef2f7;padding:1px 5px;border-radius:4px;font-size:12px;word-break:break-all}}
table{{border-collapse:collapse;width:100%;font-size:13px}}td,th{{border-bottom:1px solid #e5e7eb;padding:5px 7px;text-align:left;vertical-align:top}}
th{{width:160px;color:#475569;font-weight:600}}
.warn{{background:#fffbeb;border:1px solid #fde68a}}
textarea,input[type=text]{{width:100%;box-sizing:border-box;font-family:ui-monospace,monospace;font-size:12px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin-top:6px;word-break:break-all}}
.actions{{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:10px}}
button,.btn{{display:inline-block;padding:8px 14px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-size:13px;font-weight:600;text-decoration:none;cursor:pointer}}
.btn.sec{{background:#334155}}
.hint{{font-size:12px;color:#475569}}
</style></head><body><main>
<h1>Xray — URL VLESS &amp; Cara Pakai</h1>
{top_card}
<div class="card"><h2>Cara Import ke Aplikasi Klien</h2>
<p>Salin seluruh URI <code>vless://&hellip;</code> lengkap di atas, lalu di aplikasi klien (NekoBox, v2rayNG, Streisand, Hiddify, dan sejenisnya) pilih <b>import from clipboard / link</b> dan tempel URI-nya. Aktifkan profil tersebut, lalu uji dengan membuka <code>https://example.com</code>.</p></div>
<div class="card"><h2>Parameter Manual (VLESS + REALITY + Vision)</h2>
<table>
<tr><td>Protocol</td><td>VLESS</td></tr>
<tr><td>Address</td><td>IP publik / domain server ini</td></tr>
<tr><td>Port</td><td><code>{port_esc}</code> (default 443)</td></tr>
<tr><td>Encryption</td><td>none</td></tr>
<tr><td>Flow</td><td><code>xtls-rprx-vision</code></td></tr>
<tr><td>Transport</td><td>TCP</td></tr>
<tr><td>Security</td><td>REALITY</td></tr>
<tr><td>SNI</td><td><code>www.microsoft.com</code> (default; persisnya sesuai detail di atas)</td></tr>
<tr><td>Fingerprint</td><td><code>chrome</code></td></tr>
</table></div>
<div class="card"><h2>Catatan</h2>
<ul>
<li>Jangan bagikan link klien ke siapa pun &mdash; siapa pun yang memegang link itu bisa memakai proxy server ini.</li>
<li>Membuka halaman ini di browser tidak menjalankan proxy; yang menjalankan adalah aplikasi klien yang terhubung langsung ke port Xray server.</li>
<li>Ganti port/SNI hanya bersamaan dengan konfigurasi servernya (<code>XRAY_PORT</code> / <code>XRAY_REALITY_SERVER_NAME</code> di project xray), lalu sesuaikan isian kliennya.</li>
</ul></div>
</main>{script}</body></html>"""


# Route dokumen yang dikenal router UI OpenCode (parser di bundle UI):
# "/" (home), /automations, /settings, /connect, /components,
# /new-session, /server/<server>/session/<id> — segmen sesudahnya bebas.
# Path lain BUKAN route UI: meneruskannya ke SPA memicu error router
# "Unrecognised route!" (mis. /xray), jadi balas 404 di _handle.
UI_FIRST_SEGMENTS = {"automations", "settings", "connect", "components", "new-session"}


def _is_ui_path(path):
    if path in ("", "/"):
        return True
    parts = [p for p in path.split("/") if p]
    if not parts:
        return True
    if parts[0] in UI_FIRST_SEGMENTS:
        return True
    return parts[0] == "server" and len(parts) >= 4 and parts[2] == "session"


class BadRequest(Exception):
    pass


class PayloadTooLarge(Exception):
    pass


def _gateway_path(raw_path, headers):
    parsed = urlsplit(raw_path)
    path = parsed.path or "/"
    if path == "/":
        # "/" tidak pernah diarahkan ke OpenCode (dikelola projects/node-project/home).
        return False
    if path == "/oc" or path.startswith("/oc/"):
        return True
    matched = False
    for prefix in UPSTREAM_PREFIXES:
        if prefix.endswith("/"):
            matched = path.startswith(prefix)
        else:
            matched = path == prefix or path.startswith(prefix + "/")
        if matched:
            break
    if path != "/" and _is_ui_path(path):
        # Route dokumen UI dikenal: selalu gateway (deep-link/refresh
        # tanpa cookie oc=1 tetap sampai ke UI). "/" dikecualikan karena
        # ambigu dengan halaman status system-server.
        return True
    # Cookie oc=1 sengaja tidak dipakai lagi supaya "/" tidak pernah terambil alih OpenCode.
    if not matched:
        referer = urlsplit(headers.get("Referer", ""))
        matched = (referer.path == "/oc" or referer.path.startswith("/oc/")) and _is_ui_path(path)
    return matched


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "front-proxy/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("[front-proxy] %s - %s\n" % (self.address_string(), fmt % args))
        sys.stderr.flush()

    def _send_json(self, status, obj):
        import json

        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _read_exact(self, n):
        data = b""
        while len(data) < n:
            chunk = self.rfile.read(n - len(data))
            if not chunk:
                raise BadRequest("body terpotong sebelum selesai")
            data += chunk
        return data

    def _read_body(self):
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            data = b""
            blanks = 0
            while True:
                raw = self.rfile.readline(65536)
                if not raw:
                    raise BadRequest("chunked body terpotong")
                line = raw.strip()
                if not line:
                    blanks += 1
                    if blanks > 10:
                        raise BadRequest("chunked body tidak valid")
                    continue
                blanks = 0
                try:
                    size = int(line.split(b";")[0], 16)
                except ValueError:
                    raise BadRequest("ukuran chunk tidak valid")
                if size < 0:
                    raise BadRequest("ukuran chunk tidak valid")
                if len(data) + size > MAX_BODY:
                    raise PayloadTooLarge()
                data += self._read_exact(size)
                self._read_exact(2)
            return data
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return b""
        try:
            length = int(raw_len)
        except ValueError:
            raise BadRequest("Content-Length tidak valid")
        if length < 0:
            raise BadRequest("Content-Length tidak valid")
        if length > MAX_BODY:
            raise PayloadTooLarge()
        return self._read_exact(length) if length > 0 else b""

    def _is_upgrade(self):
        conn = (self.headers.get("Connection") or "").lower()
        return "upgrade" in conn and bool(self.headers.get("Upgrade"))

    def _proxy(self, upstream_port, header_timeout=120, extra_headers=None):
        if self._is_upgrade():
            self.close_connection = True
            try:
                self._tunnel(upstream_port)
            except OSError:
                pass
            return

        try:
            body = self._read_body()
        except PayloadTooLarge:
            self.close_connection = True
            self._send_json(413, {"error": "body terlalu besar"})
            return
        except BadRequest as exc:
            self.close_connection = True
            self._send_json(400, {"error": str(exc)})
            return

        _drop = REQ_DROP | ({"accept-encoding"} if upstream_port == GATEWAY_PORT else set())
        headers = [(k, v) for k, v in self.headers.items() if k.lower() not in _drop]
        if extra_headers:
            drop_extra = {k.lower() for k, _ in extra_headers}
            headers = [(k, v) for k, v in headers if k.lower() not in drop_extra]
            headers.extend(extra_headers)
        if body or self.command in ("POST", "PUT", "PATCH"):
            headers.append(("Content-Length", str(len(body))))

        conn = http.client.HTTPConnection("127.0.0.1", upstream_port, timeout=10)
        try:
            conn.connect()
            if conn.sock is not None:
                conn.sock.settimeout(header_timeout)
            conn.putrequest(self.command, self.path, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", self.headers.get("Host", "127.0.0.1"))
            for key, value in headers:
                conn.putheader(key, value)
            conn.endheaders(body if body else None)
            resp = conn.getresponse()
            if conn.sock is not None:
                conn.sock.settimeout(None)
        except (OSError, http.client.HTTPException, ValueError) as exc:
            self._send_json(502, {"error": f"upstream port {upstream_port} tidak terjangkau: {exc}"})
            conn.close()
            return

        try:
            self.send_response_only(resp.status, resp.reason)
            has_length = False
            for key, value in resp.getheaders():
                lowered = key.lower()
                if lowered in RESP_DROP:
                    continue
                if lowered == "content-length":
                    has_length = True
                self.send_header(key, value)
            if not has_length:
                self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            if self.command == "HEAD":
                return
            if has_length:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            else:
                while True:
                    chunk = resp.read1(8192)
                    if not chunk:
                        break
                    self.wfile.write(b"%X\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (OSError, http.client.HTTPException):
            self.close_connection = True
        finally:
            conn.close()

    def _tunnel(self, upstream_port):
        import socket
        import threading

        upstream = socket.create_connection(("127.0.0.1", upstream_port), timeout=30)
        try:
            upstream.settimeout(None)
            lines = [f"{self.command} {self.path} HTTP/1.1",
                     f"Host: {self.headers.get('Host', '127.0.0.1')}"]
            for key, value in self.headers.items():
                if key.lower() != "host":
                    lines.append(f"{key}: {value}")
            upstream.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("iso-8859-1"))

            def pump(src, dst):
                try:
                    while True:
                        data = src.recv(65536)
                        if not data:
                            break
                        dst.sendall(data)
                except OSError:
                    pass
                finally:
                    try:
                        dst.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass

            resp = b""
            while b"\r\n\r\n" not in resp:
                chunk = upstream.recv(4096)
                if not chunk or len(resp) > 65536:
                    break
                resp += chunk
            if resp:
                self.connection.sendall(resp)
            if b" 101" not in resp.split(b"\r\n", 1)[0]:
                pump(upstream, self.connection)
                return

            back = threading.Thread(target=pump, args=(self.connection, upstream), daemon=True)
            back.start()
            pump(upstream, self.connection)
            back.join(timeout=2)
        finally:
            upstream.close()

    def _handle(self):
        _parsed = urlsplit(self.path)
        _pth = _parsed.path or "/"
        _routes = _load_routes()
        _root_port = _routes.get("/")
        _req_host = _request_host(self.headers)
        # Subdomain khusus OpenCode (mis. oc.domain.com): semua path diteruskan
        # langsung ke gateway OpenCode di root "/" tanpa rewrite pathname.
        if _req_host and _req_host in _effective_opencode_hosts() and _req_host not in _effective_home_hosts():
            _q = ("?" + _parsed.query) if _parsed.query else ""
            if _pth == "/healthz":
                self._proxy(SYSTEM_PORT, header_timeout=None)
                return
            if not (_pth == "/oc" or _pth.startswith("/oc/")):
                _is_up = any(
                    _pth.startswith(x) if x.endswith("/") else (_pth == x or _pth.startswith(x + "/"))
                    for x in UPSTREAM_PREFIXES
                )
                if not _is_up:
                    self.path = "/oc" + _pth + _q
            self._proxy(GATEWAY_PORT, extra_headers=[("X-OpenCode-Subdomain", "1")])
            return
        # Subdomain khusus proyek (mis. pingy.domain.com -> /pingy).
        _proj_host_map = _effective_project_host_map()
        if _req_host and _req_host in _proj_host_map and _pth != "/healthz":
            _mapped_route = _proj_host_map[_req_host]
            _mapped_port = _routes.get(_mapped_route)
            if _mapped_port:
                self._proxy(_mapped_port)
                return
        if _pth == "/dashboard" or _pth == "/dashboard/":
            # Bersihkan cookie oc=1 lama supaya "/" selalu ke halaman utama.
            self.send_response(302)
            self.send_header("Location", "/")
            self.send_header("Set-Cookie", "oc=; path=/; max-age=0")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if _pth == "/oc" and self.command in ("GET", "HEAD"):
            _loc = "/oc/" + (("?" + _parsed.query) if _parsed.query else "")
            self.send_response(302)
            self.send_header("Location", _loc)
            self.send_header("Set-Cookie", "oc=; path=/; max-age=0")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.command == "GET" and _pth == "/xray/uri":
            if not _is_system_authed(self.headers):
                self._send_json(401, {"error": "login atau token diperlukan"})
                return
            info = _read_xray_client_info()
            if not info["uri"]:
                self._send_json(404, {"error": "URI vless:// tidak ditemukan di client.txt"})
                return
            body = (info["uri"] + "\n").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.command == "GET" and _pth in ("/xray", "/xray/"):
            body = _render_xray_page(_is_system_authed(self.headers)).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        _project_route = _match_project_route(_pth)
        if _project_route is not None:
            # Pastikan route proyek (mis. /pingy) punya trailing slash agar
            # redirect/link relatif seperti ./login tidak nyasar ke /login -> /.
            _route_path, _port, _rest = _project_route
            if _pth == _route_path and self.command in ("GET", "HEAD"):
                _loc = _route_path + "/" + (("?" + _parsed.query) if _parsed.query else "")
                self.send_response(302)
                self.send_header("Location", _loc)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.path = _rest + (("?" + _parsed.query) if _parsed.query else "")
            self._proxy(_port)
        elif _gateway_path(self.path, self.headers):
            parsed = urlsplit(self.path)
            pth = parsed.path or "/"
            if not (pth == "/oc" or pth.startswith("/oc/")):
                is_up = any(
                    pth.startswith(x) if x.endswith("/") else (pth == x or pth.startswith(x + "/"))
                    for x in UPSTREAM_PREFIXES
                )
                if not is_up:
                    self.path = "/oc" + pth + (("?" + parsed.query) if parsed.query else "")
            self._proxy(GATEWAY_PORT)
        elif _pth == "/" and _root_port:
            # "/" dilayani oleh proyek node-project (default: projects/node-project/home).
            self._proxy(_root_port)
        elif _is_system_path(_pth):
            self._proxy(SYSTEM_PORT, header_timeout=None)
        elif _root_port:
            # Teruskan aset/halaman kustom milik proyek home (bukan ke OpenCode SPA).
            self._proxy(_root_port)
        else:
            # Bukan route UI dikenal, bukan upstream, bukan route system:
            # 404 eksplisit, jangan teruskan ke SPA (error router UI).
            self._send_json(404, {"error": f"route tidak ditemukan: {self.command} {_pth}"})

    do_GET = _handle
    do_POST = _handle
    do_PUT = _handle
    do_PATCH = _handle
    do_DELETE = _handle
    do_HEAD = _handle
    do_OPTIONS = _handle


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(
        f"[front-proxy] listen http://{HOST}:{PORT}/ -> /oc ke gateway :{GATEWAY_PORT}, "
        f"lainnya ke system-server :{SYSTEM_PORT}",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
