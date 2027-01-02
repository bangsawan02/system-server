#!/usr/bin/env python3
"""Gateway eksternal — memasang OpenCode di rute /oc pada port 5055.

Project terpisah (di repo hasil sync) yang dijalankan system-server seperti
project lain: `POST /repo/run {"project":"projects/node-project/gateway"}` atau otomatis
saat container start. Tanpa dependensi di luar Python stdlib.

Binary `opencode serve` hanya melayani UI dari root ("/"), bukan subpath,
sehingga gateway men-strip prefix "/oc" lalu meneruskan request ke upstream
(default http://127.0.0.1:4096). Path absolut yang dimuat browser dari halaman
/oc (aset /_assets/..., ikon, /api/..., stream event) diteruskan apa adanya
ke upstream yang sama, jadi UI bekerja tanpa rewrite HTML/JS.

    GET  /            halaman indeks gateway
    GET  /healthz     status gateway
    *    /oc/*        proxy ke upstream (prefix /oc dibuang)
    *    /api/*, /_assets/*, ...  proxy ke upstream (path absolut dari UI)

Env: GATEWAY_HOST (default 0.0.0.0), GATEWAY_PORT (default 5055),
     OPENCODE_UPSTREAM (default http://127.0.0.1:4096)
Auth OpenCode diteruskan apa adanya (login Basic `opencode` di browser).
"""

import base64
import gzip
import hashlib
import http.client
import re
import io
import json
import os
import platform
import shutil
import socket
import stat
import sys
import tarfile
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

UPSTREAM = urlsplit(os.environ.get("OPENCODE_UPSTREAM", "http://127.0.0.1:4096"))
UP_HOST = UPSTREAM.hostname or "127.0.0.1"
UP_PORT = UPSTREAM.port or (443 if UPSTREAM.scheme == "https" else 4096)
HOST = os.environ.get("GATEWAY_HOST", "0.0.0.0")
PORT = int(os.environ.get("GATEWAY_PORT", "5055"))
try:
    MAX_BODY = int(os.environ.get("GATEWAY_MAX_BODY_MB", "64")) * 1024 * 1024
except ValueError:
    MAX_BODY = 64 * 1024 * 1024
if MAX_BODY < 0:
    MAX_BODY = 64 * 1024 * 1024

# --- OpenCode binary auto-download -----------------------------------------
OPENCODE_VERSION = os.environ.get("OPENCODE_VERSION", "v2.5.1")
GATEWAY_DIR = os.path.dirname(os.path.abspath(__file__))
OPENCODE_BIN_DEFAULT = os.path.join(GATEWAY_DIR, "opencode", "opencode")
OPENCODE_BIN = os.environ.get("OPENCODE_BIN", OPENCODE_BIN_DEFAULT)


def _arch() -> str:
    a = platform.machine().lower()
    if a in ("x86_64", "amd64"):
        return "x64"
    if a in ("aarch64", "arm64"):
        return "arm64"
    raise RuntimeError(f"arsitektur tidak didukung untuk OpenCode: {a}")


def download_opencode(force: bool = False) -> str:
    """Unduh binary OpenCode dari GitHub Release bila belum ada.

    Mengembalikan path ke binary yang siap dieksekusi.
    """
    if not force and os.path.isfile(OPENCODE_BIN) and os.access(OPENCODE_BIN, os.X_OK):
        return OPENCODE_BIN

    arch = _arch()
    tarball = f"opencode-linux-{arch}.tar.gz"
    url = f"https://github.com/anomalyco/opencode/releases/download/{OPENCODE_VERSION}/{tarball}"

    bin_dir = os.path.dirname(OPENCODE_BIN)
    os.makedirs(bin_dir, exist_ok=True)

    print(f"[gateway] mengunduh OpenCode {OPENCODE_VERSION} ({arch}) dari {url}", flush=True)
    req = urllib.request.Request(url, headers={"User-Agent": "system-server-gateway"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        if resp.status != 200:
            raise RuntimeError(f"unduhan gagal: HTTP {resp.status}")
        data = resp.read()

    # Ekstrak tarball ke direktori tujuan.
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        # Ekstrak hanya file biasa (hindari path traversal dari sumber tidak tepercaya).
        for member in tar.getmembers():
            if not member.isfile():
                continue
            member.name = os.path.basename(member.name)
            if not member.name:
                continue
            tar.extract(member, bin_dir)

    # Cari binary hasil ekstraksi dan pindahkan/rename ke OPENCODE_BIN.
    found = None
    for root, _dirs, files in os.walk(bin_dir):
        for name in files:
            fpath = os.path.join(root, name)
            if fpath == OPENCODE_BIN:
                continue
            try:
                st = os.stat(fpath)
                if st.st_mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH):
                    found = fpath
                    break
            except OSError:
                continue
        if found:
            break

    if not found:
        # Fallback: asumsi binary ada langsung di root hasil ekstraksi dengan nama 'opencode'.
        cand = os.path.join(bin_dir, "opencode")
        if os.path.isfile(cand):
            found = cand

    if not found:
        raise RuntimeError("binary OpenCode tidak ditemukan dalam tarball")

    if found != OPENCODE_BIN:
        shutil.move(found, OPENCODE_BIN)

    # Bersihkan sisa folder ekstraksi (kecuali target).
    for item in os.listdir(bin_dir):
        ipath = os.path.join(bin_dir, item)
        if ipath != OPENCODE_BIN:
            if os.path.isdir(ipath):
                shutil.rmtree(ipath, ignore_errors=True)
            else:
                try:
                    os.remove(ipath)
                except OSError:
                    pass

    os.chmod(OPENCODE_BIN, 0o755)
    print(f"[gateway] binary OpenCode siap: {OPENCODE_BIN}", flush=True)
    return OPENCODE_BIN


class BadRequest(Exception):
    pass


class PayloadTooLarge(Exception):
    pass

# Path absolut bawaan UI OpenCode yang selalu diteruskan ke upstream.
UPSTREAM_PREFIXES = (
    "/_assets/", "/icons/", "/api", "/event", "/global", "/pty",
    "/site.webmanifest", "/favicon.ico",
)

# Header request yang tidak diteruskan (hop-by-hop / diganti sendiri).
REQ_DROP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "trailers", "transfer-encoding", "upgrade", "host",
    "content-length",
}
RESP_DROP = {"connection", "keep-alive", "transfer-encoding"}

OC_PATH_FIX_JS = (
    b"(function(){var p=location.pathname;"
    b"if(p==='/oc'||p==='/oc/'){history.replaceState(history.state,'','/'+location.search+location.hash);}"
    b"else if(p.indexOf('/oc/')===0){history.replaceState(history.state,'',p.slice(3)+location.search+location.hash);}"
    b"})();"
)
OC_PATH_FIX_SCRIPT = b"<script>" + OC_PATH_FIX_JS + b"</script>"
OC_PATH_FIX_CSP_HASH = (
    "'sha256-"
    + base64.b64encode(hashlib.sha256(OC_PATH_FIX_JS).digest()).decode("ascii")
    + "'"
)
_HEAD_TAG_RE = re.compile(rb"<head\b[^>]*>", re.IGNORECASE)


def _csp_allow_hash_policy(policy, hash_token):
    parts = [p.strip() for p in policy.split(";") if p.strip()]
    if not parts:
        return policy
    directives = []
    idx_by_name = {}
    for i, part in enumerate(parts):
        tokens = part.split()
        name = tokens[0].lower()
        directives.append([tokens[0], tokens[1:]])
        # Browser memakai kemunculan pertama bila direktif CSP terduplikasi.
        if name not in idx_by_name:
            idx_by_name[name] = i

    if "script-src-elem" in idx_by_name:
        target_idx = idx_by_name["script-src-elem"]
        target_tokens = directives[target_idx][1]
    elif "script-src" in idx_by_name:
        target_idx = idx_by_name["script-src"]
        target_tokens = directives[target_idx][1]
    elif "default-src" in idx_by_name:
        target_idx = None
        target_tokens = list(directives[idx_by_name["default-src"]][1])
    else:
        return policy

    lowered_tokens = [t.lower() for t in target_tokens]
    if hash_token.lower() in lowered_tokens:
        return policy
    has_hash_or_nonce = any(
        t.startswith("'nonce-")
        or t.startswith("'sha256-")
        or t.startswith("'sha384-")
        or t.startswith("'sha512-")
        for t in lowered_tokens
    )
    if "'unsafe-inline'" in lowered_tokens and not has_hash_or_nonce:
        # Menambah hash akan menonaktifkan 'unsafe-inline' pada browser CSP2+.
        return policy

    cleaned = [t for t in target_tokens if t.lower() != "'none'"]
    cleaned.append(hash_token)
    if target_idx is not None:
        directives[target_idx][1] = cleaned
    else:
        directives.append(["script-src", cleaned])

    return "; ".join(
        name if not vals else f"{name} {' '.join(vals)}"
        for name, vals in directives
    )


def _allow_oc_path_fix_in_csp(header_value, hash_token=OC_PATH_FIX_CSP_HASH):
    policies = header_value.split(",")
    return ", ".join(_csp_allow_hash_policy(p, hash_token) for p in policies)


def _inject_oc_path_fix(html_bytes):
    if b"history.replaceState(history.state,'','/'+location.search+location.hash)" in html_bytes:
        return html_bytes
    m = _HEAD_TAG_RE.search(html_bytes)
    if m:
        pos = m.end()
        return html_bytes[:pos] + OC_PATH_FIX_SCRIPT + html_bytes[pos:]
    return OC_PATH_FIX_SCRIPT + html_bytes


INDEX_HTML = b"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>system-gateway</title></head>
<body style="font-family:system-ui,sans-serif;margin:2rem">
<h1>system-gateway</h1>
<p>OpenCode dipasang di <a href="/oc/">/oc/</a> (login: user <code>opencode</code>,
password = SERVER_TOKEN). Health: <a href="/healthz">/healthz</a></p>
</body></html>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "system-gateway/1.0"

    def log_message(self, fmt, *args):  # ke log project di system-server
        sys.stderr.write("[gateway] %s - %s\n" % (self.address_string(), fmt % args))
        sys.stderr.flush()

    # -- routing ------------------------------------------------------------
    def _route(self):
        parsed = urlsplit(self.path)
        path = parsed.path or "/"
        query = ("?" + parsed.query) if parsed.query else ""
        if path == "/healthz":
            return "local-health", path + query
        if path == "/":
            return "local-index", path + query
        if path == "/oc":
            return "proxy", "/" + query
        if path.startswith("/oc/"):
            return "proxy", path[len("/oc"):] + query
        for prefix in UPSTREAM_PREFIXES:
            if prefix.endswith("/"):
                matched = path.startswith(prefix)
            else:
                matched = path == prefix or path.startswith(prefix + "/")
            if matched:
                return "proxy", path + query
        referer = urlsplit(self.headers.get("Referer", ""))
        if (
            referer.path == "/oc" or referer.path.startswith("/oc/")
        ) and (
            not referer.netloc or referer.netloc == self.headers.get("Host", "")
        ):
            return "proxy", path + query
        return None, path + query

    def _send_json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_index(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(INDEX_HTML)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(INDEX_HTML)

    # -- body request ---------------------------------------------------------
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
                if size == 0:
                    while True:
                        trailer = self.rfile.readline(65536)
                        if trailer in (b"\r\n", b"\n", b""):
                            break
                    break
                if len(data) + size > MAX_BODY:
                    raise PayloadTooLarge("body melebihi batas gateway")
                data += self._read_exact(size)
                self._read_exact(2)  # CRLF setelah chunk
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
            raise PayloadTooLarge("body melebihi batas gateway")
        return self._read_exact(length) if length > 0 else b""

    # -- websocket / upgrade: tunnel socket mentah ----------------------------
    def _is_upgrade(self):
        conn = (self.headers.get("Connection") or "").lower()
        return "upgrade" in conn and bool(self.headers.get("Upgrade"))

    def _tunnel(self, target):
        if UPSTREAM.scheme == "https":
            self._send_json(502, {"error": "websocket proxy ke upstream https tidak didukung gateway"})
            return
        upstream = socket.create_connection((UP_HOST, UP_PORT), timeout=30)
        try:
            # Timeout hanya untuk connect; setelah tersambung, tunnel bisa idle lama.
            upstream.settimeout(None)
            lines = [f"{self.command} {target} HTTP/1.1", f"Host: {UP_HOST}:{UP_PORT}"]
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
                # Bukan upgrade (mis. 401 dari upstream): teruskan sisa respons sampai EOF.
                pump(upstream, self.connection)
                return

            back = threading.Thread(target=pump, args=(self.connection, upstream), daemon=True)
            back.start()
            pump(upstream, self.connection)
            back.join(timeout=2)
        finally:
            upstream.close()

    # -- proxy biasa (termasuk SSE/streaming) ---------------------------------
    def _proxy(self, target):
        if self._is_upgrade():
            self.close_connection = True
            try:
                self._tunnel(target)
            except OSError:
                pass  # koneksi sudah terlanjur dipegang tunnel
            return

        try:
            body = self._read_body()
        except PayloadTooLarge:
            self.close_connection = True
            self._send_json(413, {"error": "body melebihi batas gateway"})
            return
        except BadRequest as exc:
            self.close_connection = True
            self._send_json(400, {"error": str(exc)})
            return
        req_path = urlsplit(self.path).path or "/"
        is_subdomain = (self.headers.get("X-OpenCode-Subdomain") or "").strip() == "1"
        want_oc_html_fix = (not is_subdomain) and self.command == "GET" and (req_path == "/oc" or req_path.startswith("/oc/"))
        headers = [
            (k, v) for k, v in self.headers.items()
            if k.lower() not in REQ_DROP and not (want_oc_html_fix and k.lower() == "accept-encoding")
        ]
        if want_oc_html_fix:
            headers.append(("Accept-Encoding", "identity"))
        if body or self.command in ("POST", "PUT", "PATCH"):
            headers.append(("Content-Length", str(len(body))))

        conn_cls = (
            http.client.HTTPSConnection
            if UPSTREAM.scheme == "https"
            else http.client.HTTPConnection
        )
        conn = conn_cls(UP_HOST, UP_PORT, timeout=30)
        try:
            # putheader manual agar header duplikat (mis. Cookie) tidak collapse seperti dict.
            conn.putrequest(self.command, target, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", f"{UP_HOST}:{UP_PORT}")
            for key, value in headers:
                conn.putheader(key, value)
            conn.endheaders(body if body else None)
            resp = conn.getresponse()
            # Timeout hanya untuk connect/request; streaming (mis. SSE) boleh idle lama.
            if conn.sock is not None:
                conn.sock.settimeout(None)
        except (OSError, http.client.HTTPException, ValueError) as exc:
            self._send_json(502, {"error": f"upstream OpenCode tidak terjangkau: {exc}"})
            conn.close()
            return

        try:
            ctype = (resp.getheader("Content-Type") or "").lower()
            cenc = (resp.getheader("Content-Encoding") or "").strip().lower()
            clen_raw = resp.getheader("Content-Length")
            try:
                clen_ok = clen_raw is None or int(clen_raw) <= 2 * 1024 * 1024
            except ValueError:
                clen_ok = False
            if (
                want_oc_html_fix
                and resp.status == 200
                and "text/html" in ctype
                and cenc in ("", "identity", "gzip")
                and clen_ok
            ):
                raw_html = resp.read(2 * 1024 * 1024 + 1)
                if len(raw_html) <= 2 * 1024 * 1024:
                    rewritten = None
                    if cenc == "gzip":
                        try:
                            rewritten = _inject_oc_path_fix(gzip.decompress(raw_html))
                        except OSError:
                            rewritten = None
                    else:
                        rewritten = _inject_oc_path_fix(raw_html)
                    if rewritten is not None:
                        inject_csp = OC_PATH_FIX_SCRIPT in rewritten
                        self.send_response_only(resp.status, resp.reason)
                        for key, value in resp.getheaders():
                            lowered = key.lower()
                            if lowered in RESP_DROP or lowered in ("content-length", "content-encoding", "etag"):
                                continue
                            if inject_csp and lowered in (
                                "content-security-policy",
                                "content-security-policy-report-only",
                            ):
                                value = _allow_oc_path_fix_in_csp(value)
                            self.send_header(key, value)
                        self.send_header("Content-Length", str(len(rewritten)))
                        self.end_headers()
                        self.wfile.write(rewritten)
                        self.wfile.flush()
                        return
                    # Fallback: kirim body asli apa adanya bila gzip gagal didekompresi.
                    self.send_response_only(resp.status, resp.reason)
                    for key, value in resp.getheaders():
                        lowered = key.lower()
                        if lowered in RESP_DROP or lowered == "content-length":
                            continue
                        self.send_header(key, value)
                    self.send_header("Content-Length", str(len(raw_html)))
                    self.end_headers()
                    self.wfile.write(raw_html)
                    self.wfile.flush()
                    return
                # Body melebihi batas 2MB: lanjut kirim sisa stream apa adanya.
                self.send_response_only(resp.status, resp.reason)
                for key, value in resp.getheaders():
                    lowered = key.lower()
                    if lowered in RESP_DROP or lowered == "content-length":
                        continue
                    self.send_header(key, value)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.wfile.write(b"%X\r\n" % len(raw_html) + raw_html + b"\r\n")
                self.wfile.flush()
                while True:
                    chunk = resp.read1(8192)
                    if not chunk:
                        break
                    self.wfile.write(b"%X\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                return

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
            else:  # mis. SSE /event: teruskan per potongan yang datang
                while True:
                    chunk = resp.read1(8192)
                    if not chunk:
                        break
                    self.wfile.write(b"%X\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (OSError, http.client.HTTPException):
            self.close_connection = True  # klien upstream putus di tengah jalan
        finally:
            conn.close()

    # -- handler utama ----------------------------------------------------------
    def _handle(self):
        kind, target = self._route()
        if kind == "local-health":
            self._send_json(200, {
                "status": "ok", "gateway": True,
                "upstream": UPSTREAM.geturl(), "oc": "/oc/",
            })
        elif kind == "local-index":
            self._send_index()
        elif kind == "proxy":
            self._proxy(target)
        else:
            self._send_json(404, {
                "error": f"rute gateway tidak ditemukan: {self.path}",
                "hint": "OpenCode ada di /oc/",
            })

    do_GET = _handle
    do_POST = _handle
    do_PUT = _handle
    do_PATCH = _handle
    do_DELETE = _handle
    do_HEAD = _handle
    do_OPTIONS = _handle


def main():
    # Jika dipanggil dengan --download-opencode: hanya unduh binary lalu keluar.
    if "--download-opencode" in sys.argv:
        download_opencode(force="--force" in sys.argv)
        return

    # Pastikan binary OpenCode tersedia sebelum gateway dijalankan.
    # Di dalam container (ss-gateway) binary tidak diperlukan: upstream adalah
    # OpenCode native di host, jadi unduhan dilewati via env ini.
    if os.environ.get("GATEWAY_SKIP_OPENCODE_DOWNLOAD") == "1":
        print("[gateway] unduhan binary OpenCode dilewati (GATEWAY_SKIP_OPENCODE_DOWNLOAD=1)", flush=True)
    else:
        try:
            download_opencode()
        except Exception as exc:  # tidak boleh crash gateway karena binary
            print(f"[gateway] PERINGATAN: tidak dapat menyiapkan binary OpenCode: {exc}", flush=True)

    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"[gateway] listen http://{HOST}:{PORT}/ -> /oc/ ke upstream {UPSTREAM.geturl()}",
          flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
