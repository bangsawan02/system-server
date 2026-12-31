#!/usr/bin/env python3
"""Gateway eksternal — memasang OpenCode di rute /oc pada port 5055.

Project terpisah (di repo hasil sync) yang dijalankan system-server seperti
project lain: `POST /repo/run {"project":"projects/gateway"}` atau otomatis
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

import http.client
import json
import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

UPSTREAM = urlsplit(os.environ.get("OPENCODE_UPSTREAM", "http://127.0.0.1:4096"))
UP_HOST = UPSTREAM.hostname or "127.0.0.1"
UP_PORT = UPSTREAM.port or 4096
HOST = os.environ.get("GATEWAY_HOST", "0.0.0.0")
PORT = int(os.environ.get("GATEWAY_PORT", "5055"))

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
        if path.startswith(UPSTREAM_PREFIXES):
            return "proxy", path + query
        referer = urlsplit(self.headers.get("Referer", "")).path
        if referer == "/oc" or referer.startswith("/oc/"):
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
    def _read_body(self):
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            data = b""
            while True:
                line = self.rfile.readline(65536).strip()
                if not line:
                    continue
                size = int(line.split(b";")[0], 16)
                if size == 0:
                    while True:
                        trailer = self.rfile.readline(65536)
                        if trailer in (b"\r\n", b"\n", b""):
                            break
                    break
                data += self.rfile.read(size)
                self.rfile.read(2)  # CRLF setelah chunk
            return data
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length > 0 else b""

    # -- websocket / upgrade: tunnel socket mentah ----------------------------
    def _is_upgrade(self):
        conn = (self.headers.get("Connection") or "").lower()
        return "upgrade" in conn and bool(self.headers.get("Upgrade"))

    def _tunnel(self, target):
        upstream = socket.create_connection((UP_HOST, UP_PORT), timeout=30)
        try:
            lines = [f"{self.command} {target} HTTP/1.1", f"Host: {UP_HOST}:{UP_PORT}"]
            for key, value in self.headers.items():
                if key.lower() != "host":
                    lines.append(f"{key}: {value}")
            upstream.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("iso-8859-1"))

            resp = b""
            while b"\r\n\r\n" not in resp:
                chunk = upstream.recv(4096)
                if not chunk or len(resp) > 65536:
                    break
                resp += chunk
            if resp:
                self.connection.sendall(resp)
            if b" 101" not in resp.split(b"\r\n", 1)[0]:
                return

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

        body = self._read_body()
        headers = {k: v for k, v in self.headers.items() if k.lower() not in REQ_DROP}
        if body or self.command in ("POST", "PUT", "PATCH"):
            headers["Content-Length"] = str(len(body))

        conn = http.client.HTTPConnection(UP_HOST, UP_PORT, timeout=None)
        try:
            conn.request(self.command, target,
                         body=body if body else None, headers=headers)
            resp = conn.getresponse()
        except OSError as exc:
            self._send_json(502, {"error": f"upstream OpenCode tidak terjangkau: {exc}"})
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
