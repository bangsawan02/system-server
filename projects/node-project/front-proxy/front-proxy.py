#!/usr/bin/env python3
"""Front proxy untuk publikasi Manus (satu port publish).

Port publish platform hanya bisa satu (PORT, default 8000). Di Docker lokal
system-server memang di 8000 dan gateway OpenCode di 5055 terpisah. Di sini
proxy kecil ini duduk di PORT:
  - /oc, /oc/*            -> gateway 127.0.0.1:5055 (strip TIDAK dilakukan;
                             gateway yang men-strip prefix /oc)
  - path absolut UI OpenCode (/_assets/, /icons/, /api/, /event, /global,
    /pty, /site.webmanifest, /favicon.ico) dengan Referer /oc
                          -> gateway 127.0.0.1:5055
  - route UI dikenal (/automations, /settings, /connect, /components,
    /new-session, /server/<server>/session/<id>) -> gateway (selalu,
    tak tergantung cookie; "/" tetap diputuskan cookie)
  - route project node-project (/pingy, dst.) -> port container ybs;
                              daftar route dibaca dari ROUTES_FILE yang
                              ditulis supervisor node-project, prefix
                              di-strip di sini (project baru cukup tambah
                              folder di node-project, tanpa edit file ini)
  - /xray, /xray/ (GET)   -> halaman info cara pakai Xray (statis, tanpa secret)
  - path system (/info, /files/*, /repo/*, dst) -> system-server 8001
  - selain itu            -> 404 (bukan route UI; jangan teruskan ke SPA)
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

UPSTREAM_PREFIXES = (
    "/_assets/", "/icons/", "/api/", "/api", "/event", "/global", "/pty",
    "/site.webmanifest", "/favicon.ico",
)

REQ_DROP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "trailers", "transfer-encoding", "upgrade", "host",
    "content-length",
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
                normalized = route_path.rstrip("/")
                if not normalized.startswith("/") or not normalized or _is_reserved_route(normalized):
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
        if path == route_path or path.startswith(route_path + "/"):
            rest = path[len(route_path):] or "/"
            if not rest.startswith("/"):
                rest = "/" + rest
            return route_path, port, rest
    return None


XRAY_INFO_PAGE = """<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Xray — Cara Pakai</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f6f8;color:#17212b}
main{max-width:820px;margin:20px auto;padding:0 12px 40px}
.card{background:#fff;border-radius:10px;padding:18px;margin-top:14px;box-shadow:0 1px 4px #0002}
h1{font-size:22px;margin:0}h2{font-size:16px;margin:0 0 8px}
p,li{font-size:14px;line-height:1.65}code{background:#eef2f7;padding:1px 5px;border-radius:4px;font-size:12px;word-break:break-all}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e7eb;padding:5px 7px;text-align:left;vertical-align:top}
.warn{background:#fffbeb;border:1px solid #fde68a}
</style></head><body><main>
<h1>Xray — Cara Pakai</h1>
<div class="card warn"><h2>Penting</h2>
<p>Halaman ini hanya <b>info cara memakai</b>. Koneksi proxy Xray <b>tidak</b> melewati port HTTP publish ini &mdash; aplikasi klien kamu terhubung langsung (TCP) ke port Xray di server ini (default <code>__XRAY_PORT__</code>, VLESS + REALITY + Vision). Demi keamanan, halaman publik ini <b>sengaja tidak menampilkan</b> UUID, public key, short ID, atau link klien aslinya.</p></div>
<div class="card"><h2>1. Ambil link klien dari server (admin)</h2>
<p>Di server, link.<code>vless://&hellip;</code> dan semua field klien tertulis di file rahasia <code>/data/xray/client.txt</code> (mode 600). Ambil hanya lewat akses admin, misalnya SSH ke server lalu <code>cat /data/xray/client.txt</code>. Bila di dalamnya host masih berupa placeholder (<code>&lt;SERVER_IP_OR_DOMAIN&gt;</code>), ganti dengan IP publik atau domain server ini.</p></div>
<div class="card"><h2>2. Import ke aplikasi klien</h2>
<p>Salin seluruh URI <code>vless://&hellip;</code> dari <code>client.txt</code>, lalu di aplikasi klien (NekoBox, v2rayNG, Streisand, Hiddify, dan sejenisnya) pilih <b>import from clipboard / link</b> dan tempel URI-nya. Aktifkan profil tersebut, lalu uji dengan membuka <code>https://example.com</code>.</p></div>
<div class="card"><h2>3. Bila mengisi manual</h2>
<table>
<tr><td>Protocol</td><td>VLESS</td></tr>
<tr><td>Address</td><td>IP publik / domain server ini</td></tr>
<tr><td>Port</td><td><code>__XRAY_PORT__</code> (default 443)</td></tr>
<tr><td>Encryption</td><td>none</td></tr>
<tr><td>Flow</td><td><code>xtls-rprx-vision</code></td></tr>
<tr><td>Transport</td><td>TCP</td></tr>
<tr><td>Security</td><td>REALITY</td></tr>
<tr><td>SNI</td><td><code>www.microsoft.com</code> (default; persisnya sesuai <code>client.txt</code>)</td></tr>
<tr><td>Fingerprint</td><td><code>chrome</code></td></tr>
<tr><td>Public key (pbk) / Short ID (sid)</td><td>dari <code>/data/xray/client.txt</code> di server</td></tr>
</table></div>
<div class="card"><h2>Catatan</h2>
<ul>
<li>Jangan bagikan link klien ke siapa pun &mdash; siapa pun yang memegang link itu bisa memakai proxy server ini.</li>
<li>Membuka halaman ini di browser tidak menjalankan proxy; yang menjalankan adalah aplikasi klien yang terhubung langsung ke port Xray server.</li>
<li>Ganti port/SNI hanya bersamaan dengan konfigurasi servernya (<code>XRAY_PORT</code> / <code>XRAY_REALITY_SERVER_NAME</code> di project xray), lalu sesuaikan isian kliennya.</li>
</ul></div>
</main></body></html>"""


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
    if not matched and "oc=1" in (headers.get("Cookie") or ""):
        # Cookie OpenCode menang, kecuali path API system-server eksplisit
        # atau request membawa token system-server (Bearer/X-Access-Token/token=).
        _auth = headers.get("Authorization") or headers.get("X-Access-Token") or ""
        _tok = False
        for _part in (parsed.query or "").split("&"):
            if _part.startswith(("token=", "access_token=")):
                _tok = True
        if path.startswith(("/files/", "/repo/")) or path in ("/exec", "/run", "/info", "/tools"):
            matched = False
        elif _auth or _tok:
            matched = False
        else:
            matched = _is_ui_path(path)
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

    def _proxy(self, upstream_port, header_timeout=120):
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

    def _redirect_oc(self, parsed):
        pth = parsed.path or "/"
        rest = pth[3:] if pth.startswith("/oc") else pth
        if not rest.startswith("/"):
            rest = "/" + rest
        target = rest + (("?" + parsed.query) if parsed.query else "")
        self.send_response(302)
        self.send_header("Location", target)
        self.send_header("Set-Cookie", "oc=1; path=/; max-age=604800")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _handle(self):
        _parsed = urlsplit(self.path)
        _pth = _parsed.path or "/"
        if _pth == "/dashboard" or _pth == "/dashboard/":
            # Bersihkan cookie oc=1 supaya "/" kembali ke dashboard System Server.
            self.send_response(302)
            self.send_header("Location", "/")
            self.send_header("Set-Cookie", "oc=; path=/; max-age=0")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if _pth == "/oc" or _pth.startswith("/oc/"):
            self._redirect_oc(_parsed)
            return
        if self.command == "GET" and _pth in ("/xray", "/xray/"):
            body = XRAY_INFO_PAGE.replace("__XRAY_PORT__", str(XRAY_PORT)).encode("utf-8")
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
        elif _is_system_path(_pth):
            self._proxy(SYSTEM_PORT, header_timeout=None)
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
