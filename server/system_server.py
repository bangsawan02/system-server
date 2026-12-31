#!/usr/bin/env python3
"""System Server — server kontrol container (Python stdlib saja, tanpa pip).

Jalankan di dalam container:
    SERVER_TOKEN=... python3 system_server.py

Kemampuan (semua butuh token kecuali /healthz dan halaman utama):
  - Eksekusi shell command & jalankan kode (python/bash/node)
  - Terminal PTY persisten (session bisa ditinggal, dibaca lagi)
  - File manager lengkap: list/read/write/upload/download/mkdir/rename/
    copy/delete/chmod/zip/unzip
  - Download URL ke file, git clone/pull
  - Info sistem, daftar proses, kill proses
  - Install paket pip/apt (bisa dimatikan)
  - Sync repo ini sendiri (clone/pull) + auto-run semua folder project di
    dalamnya (node, python, shell/ssh, gateway, go, rust, docker):
    GET /repo/status, POST /repo/sync, GET /repo/projects,
    POST /repo/run, GET /repo/processes, POST /repo/stop, GET /repo/logs

PERINGATAN: server ini setara akses root di dalam container. Di container
privileged itu berarti kemampuan penuh. Jangan expose ke publik tanpa
token kuat + HTTPS/reverse-proxy + firewall.
"""
import base64
import fcntl
import glob
import hashlib
import json
import mimetypes
import os
import platform
import pty
import re
import select
import secrets
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tarfile
import tempfile
import termios
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVER_NAME = "system-server"
SERVER_VERSION = "1.0.0"

TOKEN = os.environ.get("SERVER_TOKEN", "").strip()
TERMINALS = {}
TERMINALS_LOCK = threading.Lock()
MANAGED_PROCESSES = {}
MANAGED_PROCESSES_LOCK = threading.Lock()
RUNTIME_INSTALL_LOCK = threading.Lock()


# --------------------------------------------------------------------------
# Konfigurasi dari environment
# --------------------------------------------------------------------------

def env_bool(name, default=False):
    raw = os.environ.get(name, "")
    if raw.strip() == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def env_int(name, default):
    try:
        return int(os.environ.get(name, "").strip() or default)
    except (TypeError, ValueError):
        return default


def allow_no_auth():
    return env_bool("ALLOW_NO_AUTH", False)


def allow_package_install():
    return env_bool("ALLOW_PACKAGE_INSTALL", True)


def workspace_dir():
    return os.path.abspath(os.environ.get("WORKSPACE_DIR", "/workspace"))


def max_body_bytes():
    return env_int("MAX_BODY_MB", 64) * 1024 * 1024


def max_file_read_bytes():
    return env_int("MAX_FILE_READ_MB", 32) * 1024 * 1024


def max_output_chars():
    return env_int("MAX_OUTPUT_CHARS", 200_000)


def exec_timeout_default():
    return env_int("EXEC_TIMEOUT_SECONDS", 120)


def exec_timeout_max():
    return env_int("EXEC_TIMEOUT_MAX_SECONDS", 3600)


def system_repo_url():
    return os.environ.get("SYSTEM_REPO_URL", "").strip()


def system_repo_dir():
    return os.environ.get("SYSTEM_REPO_DIR", "/workspace/system-server-repo").strip() or "/workspace/system-server-repo"


def system_repo_branch():
    return os.environ.get("SYSTEM_REPO_BRANCH", "main").strip() or "main"


def repo_install_deps_default():
    return env_bool("REPO_INSTALL_DEPS", True)


def runtime_auto_install():
    return env_bool("RUNTIME_AUTO_INSTALL", True)


def toolchain_dir():
    raw = os.environ.get("TOOLCHAIN_DIR", "/data/toolchains").strip() or "/data/toolchains"
    try:
        os.makedirs(raw, exist_ok=True)
        return raw
    except OSError:
        fallback = "/tmp/system-server-toolchains"
        try:
            os.makedirs(fallback, exist_ok=True)
        except OSError:
            pass
        return fallback


def allowed_roots():
    """Root yang boleh diakses API file. Kosong (default) = '/' (maksimal)."""
    raw = os.environ.get("ALLOWED_ROOTS", "").strip()
    if not raw:
        return ["/"]
    roots = []
    for part in raw.split(","):
        part = part.strip()
        if part:
            roots.append(os.path.abspath(part))
    return roots or ["/"]


def load_or_create_token():
    global TOKEN
    if TOKEN:
        return TOKEN
    if allow_no_auth():
        return ""
    token_file = os.environ.get("TOKEN_FILE", "/data/server-token").strip()
    generated = secrets.token_urlsafe(32)
    if token_file:
        try:
            parent = os.path.dirname(os.path.abspath(token_file))
            os.makedirs(parent, exist_ok=True)
            if os.path.exists(token_file):
                existing = open(token_file, "r", encoding="utf-8").read().strip()
                if existing:
                    TOKEN = existing
                    return TOKEN
            with open(token_file, "w", encoding="utf-8") as fh:
                fh.write(generated + "\n")
            try:
                os.chmod(token_file, 0o600)
            except OSError:
                pass
            print(f"[system-server] SERVER_TOKEN dibuat dan tersimpan di {token_file}")
            print(f"[system-server] Ambil token: docker compose exec system-server cat {token_file}")
            TOKEN = generated
            return TOKEN
        except OSError as exc:
            print(f"[system-server] Gagal menulis token file ({exc}); "
                  f"token ephemeral berikut hanya berlaku sesi ini:", file=sys.stderr)
            print(f"[system-server] SERVER_TOKEN={generated}", file=sys.stderr)
    TOKEN = generated
    return TOKEN


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# --------------------------------------------------------------------------
# Helper umum
# --------------------------------------------------------------------------

def truncate(text):
    limit = max_output_chars()
    if text is None:
        return ""
    if len(text) > limit:
        return text[:limit] + f"\n...[output dipotong: total {len(text)} karakter]"
    return text


def resolve_path(raw, must_exist=False):
    """Ubah path relatif -> terhadap WORKSPACE_DIR, lalu validasi ALLOWED_ROOTS."""
    if raw is None or (isinstance(raw, str) and raw.strip() == ""):
        raw = workspace_dir()
    raw = str(raw)
    expanded = os.path.expandvars(os.path.expanduser(raw))
    if not os.path.isabs(expanded):
        expanded = os.path.join(workspace_dir(), expanded)
    resolved = os.path.abspath(expanded)
    for root in allowed_roots():
        try:
            if os.path.commonpath([resolved, root]) == root:
                break
        except ValueError:
            continue
    else:
        raise ApiError(403, f"path di luar ALLOWED_ROOTS: {raw!r}")
    if must_exist and not os.path.exists(resolved):
        raise ApiError(404, f"path tidak ditemukan: {resolved}")
    return resolved


def clamp_timeout(value, default=None):
    if value is None:
        value = exec_timeout_default() if default is None else default
    try:
        value = int(value)
    except (TypeError, ValueError):
        raise ApiError(400, "timeout harus berupa angka (detik)")
    return max(1, min(value, exec_timeout_max()))


def merge_env(extra):
    env = dict(os.environ)
    if extra:
        if not isinstance(extra, dict):
            raise ApiError(400, "env harus berupa object {KEY: VALUE}")
        for key, value in extra.items():
            env[str(key)] = "" if value is None else str(value)
    return env


def run_process(args, cwd=None, env_extra=None, timeout=None, shell_command=None):
    """Jalankan proses, tangkap output. args = list argv (disarankan)."""
    timeout = clamp_timeout(timeout)
    cwd_path = resolve_path(cwd) if cwd else workspace_dir()
    if not os.path.isdir(cwd_path):
        raise ApiError(400, f"cwd bukan direktori / tidak ada: {cwd_path}")
    display = shell_command if shell_command is not None else shlex.join([str(a) for a in args])
    started = time.time()
    try:
        proc = subprocess.run(
            args,
            cwd=cwd_path,
            env=merge_env(env_extra),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            timeout=timeout,
        )
        return {
            "command": display,
            "exit_code": proc.returncode,
            "timed_out": False,
            "duration_sec": round(time.time() - started, 3),
            "stdout": truncate(proc.stdout),
            "stderr": truncate(proc.stderr),
        }
    except subprocess.TimeoutExpired as exc:
        return {
            "command": display,
            "exit_code": None,
            "timed_out": True,
            "timeout_sec": timeout,
            "duration_sec": round(time.time() - started, 3),
            "stdout": truncate(exc.stdout.decode(errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")),
            "stderr": truncate(exc.stderr.decode(errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")),
        }
    except FileNotFoundError:
        raise ApiError(400, f"perintah tidak ditemukan: {display}")


def sha256_of_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def stat_info(path):
    st = os.stat(path)
    return {
        "path": path,
        "name": os.path.basename(path.rstrip("/")) or path,
        "type": "directory" if os.path.isdir(path) else "file" if os.path.isfile(path) else "other",
        "size": st.st_size,
        "mode": oct(st.st_mode),
        "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime)),
        "is_symlink": os.path.islink(path),
    }


# --------------------------------------------------------------------------
# Terminal PTY persisten
# --------------------------------------------------------------------------

class TerminalSession:
    def __init__(self, cwd=None, shell=None):
        self.id = secrets.token_urlsafe(9)
        self.created_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        self.cwd = resolve_path(cwd) if cwd else workspace_dir()
        if not os.path.isdir(self.cwd):
            raise ApiError(400, f"cwd bukan direktori / tidak ada: {self.cwd}")
        self.shell = shell or os.environ.get("SHELL", "/bin/bash")
        if shutil.which(self.shell) is None and not os.path.exists(self.shell):
            self.shell = "/bin/bash"
        self.master_fd, slave_fd = pty.openpty()
        try:
            winsize = struct.pack("<HHHH", 24, 80, 0, 0)
            fcntl.ioctl(self.master_fd, termios.TIOCSWINSZ, winsize)
        except Exception:
            pass
        env = merge_env({"TERM": "xterm-256color"})
        self.process = subprocess.Popen(
            [self.shell],
            cwd=self.cwd,
            env=env,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave_fd)
        self.buffer = bytearray()
        self.lock = threading.Lock()
        self.alive = True
        self.reader = threading.Thread(target=self._pump, daemon=True)
        self.reader.start()

    def _pump(self):
        try:
            while True:
                ready, _, _ = select.select([self.master_fd], [], [], 0.2)
                if ready:
                    try:
                        data = os.read(self.master_fd, 65536)
                    except OSError:
                        break
                    if not data:
                        break
                    with self.lock:
                        self.buffer.extend(data)
                elif self.process.poll() is not None:
                    break
        finally:
            self.alive = self.process.poll() is None
            try:
                os.close(self.master_fd)
            except OSError:
                pass

    def write(self, text):
        if self.process.poll() is not None:
            raise ApiError(400, "session terminal sudah mati")
        os.write(self.master_fd, str(text).encode("utf-8", errors="replace"))

    def read_from(self, offset):
        with self.lock:
            snapshot = bytes(self.buffer)
        offset = max(0, min(int(offset or 0), len(snapshot)))
        return {
            "id": self.id,
            "cwd": self.cwd,
            "shell": self.shell,
            "alive": self.process.poll() is None,
            "pid": self.process.pid,
            "data": snapshot[offset:].decode("utf-8", errors="replace"),
            "offset": offset,
            "next_offset": len(snapshot),
            "size": len(snapshot),
        }

    def info(self):
        return {
            "id": self.id,
            "pid": self.process.pid,
            "cwd": self.cwd,
            "shell": self.shell,
            "alive": self.process.poll() is None,
            "created_at": self.created_at,
            "buffer_size": len(self.buffer),
        }

    def kill(self):
        try:
            if self.process.poll() is None:
                os.killpg(os.getpgid(self.process.pid), signal.SIGTERM)
                try:
                    self.process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(os.getpgid(self.process.pid), signal.SIGKILL)
                    self.process.wait(timeout=3)
        except (ProcessLookupError, PermissionError, OSError):
            try:
                self.process.kill()
            except Exception:
                pass
        finally:
            try:
                os.close(self.master_fd)
            except OSError:
                pass


def get_terminal(session_id):
    with TERMINALS_LOCK:
        session = TERMINALS.get(session_id)
    if session is None:
        raise ApiError(404, f"terminal session tidak ditemukan: {session_id}")
    return session


# --------------------------------------------------------------------------
# Info sistem / proses / tools
# --------------------------------------------------------------------------

def parse_meminfo():
    info = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                parts = line.split()
                if len(parts) >= 2:
                    info[parts[0].rstrip(":")] = parts[1] + (" " + parts[2] if len(parts) > 2 else "")
    except OSError:
        pass
    return info


def redacted_environ():
    result = {}
    for key in sorted(os.environ):
        upper = key.upper()
        if any(word in upper for word in ("TOKEN", "SECRET", "PASSWORD", "PASSWD", "PRIVATE_KEY")):
            result[key] = "***redacted***"
        else:
            result[key] = os.environ[key]
    return result


def system_info():
    loadavg = None
    try:
        loadavg = list(os.getloadavg())
    except OSError:
        pass
    uptime_sec = None
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as fh:
            uptime_sec = float(fh.read().split()[0])
    except (OSError, ValueError, IndexError):
        pass
    disk = {}
    for label, path in (("workspace", workspace_dir()), ("root", "/")):
        try:
            usage = shutil.disk_usage(path)
            disk[label] = {"path": path, "total": usage.total, "used": usage.used, "free": usage.free}
        except OSError:
            disk[label] = {"path": path, "error": "tidak bisa dibaca"}
    caps = None
    try:
        with open("/proc/1/status", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("CapEff:"):
                    caps = line.split(":", 1)[1].strip()
                    break
    except OSError:
        pass
    try:
        uname = list(os.uname())
    except Exception:
        uname = None
    return {
        "name": SERVER_NAME,
        "version": SERVER_VERSION,
        "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "hostname": platform.node(),
        "platform": platform.platform(),
        "uname": uname,
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "pid": os.getpid(),
        "cpu_count": os.cpu_count(),
        "loadavg": loadavg,
        "uptime_sec": uptime_sec,
        "memory_kb": parse_meminfo(),
        "disk": disk,
        "workspace_dir": workspace_dir(),
        "allowed_roots": allowed_roots(),
        "in_docker": os.path.exists("/.dockerenv"),
        "cap_eff_pid1": caps,
        "auth_required": bool(TOKEN) and not allow_no_auth(),
        "allow_package_install": allow_package_install(),
        "limits": {
            "max_body_mb": max_body_bytes() // (1024 * 1024),
            "max_file_read_mb": max_file_read_bytes() // (1024 * 1024),
            "exec_timeout_default_sec": exec_timeout_default(),
            "exec_timeout_max_sec": exec_timeout_max(),
            "max_output_chars": max_output_chars(),
        },
        "environment": redacted_environ(),
        "runtimes": detect_runtimes(),
    }


TOOL_CHECKS = {
    "python3": ["python3", "--version"],
    "pip3": ["pip3", "--version"],
    "node": ["node", "--version"],
    "npm": ["npm", "--version"],
    "go": ["go", "version"],
    "java": ["java", "-version"],
    "mvn": ["mvn", "--version"],
    "cargo": ["cargo", "--version"],
    "rustc": ["rustc", "--version"],
    "git": ["git", "--version"],
    "docker": ["docker", "--version"],
    "docker-compose": ["docker-compose", "version"],
    "curl": ["curl", "--version"],
    "wget": ["wget", "--version"],
    "gcc": ["gcc", "--version"],
    "g++": ["g++", "--version"],
    "make": ["make", "--version"],
    "cmake": ["cmake", "--version"],
    "sqlite3": ["sqlite3", "--version"],
    "ffmpeg": ["ffmpeg", "-version"],
    "convert": ["convert", "--version"],
    "ssh": ["ssh", "-V"],
    "sshd": ["/usr/sbin/sshd", "-V"],
    "tmux": ["tmux", "-V"],
    "htop": ["htop", "--version"],
    "jq": ["jq", "--version"],
    "zip": ["zip", "-v"],
    "unzip": ["unzip", "-v"],
    "tar": ["tar", "--version"],
    "nmap": ["nmap", "--version"],
    "strace": ["strace", "-V"],
    "gdb": ["gdb", "--version"],
    "rsync": ["rsync", "--version"],
    "gh": ["gh", "--version"],
    "chromium": ["chromium", "--version"],
}


def tools_info():
    result = {}
    for name, argv in TOOL_CHECKS.items():
        path = shutil.which(name)
        if name == "sshd":
            path = "/usr/sbin/sshd" if os.path.exists("/usr/sbin/sshd") else None
        entry = {"installed": path is not None, "path": path, "version": None}
        if path:
            try:
                proc = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                      text=True, errors="replace", timeout=5)
                output = (proc.stdout or "").strip().splitlines()
                entry["version"] = output[0] if output else None
            except Exception as exc:
                entry["version"] = f"cek gagal: {exc}"
        result[name] = entry
    return {"tools": result, "count_installed": sum(1 for v in result.values() if v["installed"]),
            "runtimes": detect_runtimes()}


def list_processes(limit=200):
    processes = []
    if os.path.isdir("/proc"):
        for entry in sorted(os.listdir("/proc")):
            if not entry.isdigit():
                continue
            pid = int(entry)
            base = f"/proc/{pid}"
            try:
                with open(os.path.join(base, "comm"), "r", encoding="utf-8", errors="replace") as fh:
                    comm = fh.read().strip()
                with open(os.path.join(base, "cmdline"), "rb") as fh:
                    cmdline = fh.read().replace(b"\x00", b" ").decode(errors="replace").strip()
                status = {}
                with open(os.path.join(base, "status"), "r", encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        if ":" in line:
                            key, value = line.split(":", 1)
                            status[key.strip()] = value.strip()
            except OSError:
                continue
            processes.append({
                "pid": pid,
                "ppid": int(status.get("PPid", "0") or 0),
                "name": comm,
                "state": status.get("State"),
                "uid": status.get("Uid"),
                "cmdline": cmdline or comm,
            })
            if len(processes) >= limit:
                break
    else:
        out = subprocess.run(["ps", "aux"], stdout=subprocess.PIPE, text=True, errors="replace", timeout=10)
        processes = [{"pid": None, "cmdline": line} for line in (out.stdout or "").splitlines()]
    return {"count": len(processes), "processes": processes}


def kill_process(pid, sig_name=None, sig_number=None):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        raise ApiError(400, "pid harus berupa angka")
    if pid <= 1 or pid == os.getpid():
        raise ApiError(400, "pid 1 dan pid server sendiri tidak boleh dibunuh lewat API ini")
    sig = sig_number
    if sig_name:
        sig = getattr(signal, str(sig_name).upper(), None)
        if sig is None and not str(sig_name).startswith("SIG"):
            sig = getattr(signal, "SIG" + str(sig_name).upper(), None)
        if sig is None:
            raise ApiError(400, f"signal tidak dikenal: {sig_name}")
    if sig is None:
        sig = signal.SIGTERM
    try:
        sig = int(sig)
    except (TypeError, ValueError):
        raise ApiError(400, "signal harus angka/nama yang valid")
    if not (1 <= sig <= 64):
        raise ApiError(400, "signal di luar rentang 1-64")
    os.kill(pid, sig)
    return {"pid": pid, "signal": sig}


# --------------------------------------------------------------------------
# Repo sync + discovery project + runner (node/python/ssh/gateway/dll)
# --------------------------------------------------------------------------

SKIP_SCAN_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv",
                  ".system-server", "dist", "build", ".tox", ".mypy_cache"}


def redact_url(url):
    if not url:
        return url
    return re.sub(r"://[^/@\s]+@", "://***@", str(url))


def run_git(args, cwd=None, timeout=300):
    try:
        timeout = int(timeout)
    except (TypeError, ValueError):
        timeout = 300
    timeout = max(5, min(timeout, 1800))
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    try:
        proc = subprocess.run(
            ["git"] + [str(a) for a in args],
            cwd=cwd, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, errors="replace", timeout=timeout,
        )
        return {
            "args": ["git"] + [str(a) for a in args],
            "exit_code": proc.returncode,
            "stdout": truncate(proc.stdout or ""),
            "stderr": truncate(proc.stderr or ""),
        }
    except subprocess.TimeoutExpired:
        return {"args": ["git"] + [str(a) for a in args], "exit_code": None,
                "timed_out": True, "stdout": "", "stderr": f"git timeout setelah {timeout}s"}
    except FileNotFoundError:
        return {"args": ["git"] + [str(a) for a in args], "exit_code": None,
                "stdout": "", "stderr": "git tidak ditemukan di container (install git dulu via /packages/apt)"}


def _git_text(args, cwd, timeout=30):
    result = run_git(args, cwd=cwd, timeout=timeout)
    if result["exit_code"] == 0:
        return (result["stdout"] or "").strip(), result
    return None, result


def repo_dir_resolved(raw=None):
    return resolve_path(raw or system_repo_dir())


# --------------------------------------------------------------------------
# Runtime auto-install (Node.js, Go, Rust, pip)
# Di-cache di TOOLCHAIN_DIR (default /data/toolchains) sehingga
# hanya di-download sekali per container.
# --------------------------------------------------------------------------

RUNTIME_LOCK = threading.Lock()
INSTALLED_RUNTIMES = set()


def runtime_installed(name):
    name = name.lower()
    if name in INSTALLED_RUNTIMES:
        return True
    binary = {"node": "node", "go": "go", "rust": "cargo", "pip": "pip3"}.get(name, name)
    if shutil.which(binary):
        INSTALLED_RUNTIMES.add(name)
        return True
    return False


def ensure_runtime(name, project_dir=None):
    """Pastikan runtime tersedia di PATH; instal otomatis bila belum dan diizinkan."""
    name = name.lower()
    if runtime_installed(name):
        return True
    if not runtime_auto_install():
        return False
    with RUNTIME_LOCK:
        if runtime_installed(name):
            return True
        ok = False
        if name == "node":
            ok = install_node(project_dir)
        elif name == "go":
            ok = install_go()
        elif name == "rust":
            ok = install_rust()
        elif name == "pip":
            ok = ensure_pip()
        if ok:
            INSTALLED_RUNTIMES.add(name)
        return ok


def _http_get_text(url, timeout=30):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read().decode("utf-8", errors="replace").strip()


def detect_node_version(project_dir=None):
    v = os.environ.get("NODE_VERSION", "").strip()
    if v:
        return v.lstrip("v")
    if project_dir:
        nvmrc = os.path.join(project_dir, ".nvmrc")
        if os.path.isfile(nvmrc):
            try:
                return open(nvmrc, encoding="utf-8").read().strip().lstrip("v")
            except OSError:
                pass
        pkg = os.path.join(project_dir, "package.json")
        if os.path.isfile(pkg):
            try:
                data = json.load(open(pkg, encoding="utf-8"))
                eng = (data.get("engines") or {}).get("node")
                if eng:
                    return str(eng).lstrip("v").strip()
            except (OSError, ValueError):
                pass
    return "22"


def resolve_node_version(major):
    try:
        return _http_get_text(f"https://nodejs.org/dist/latest-v{major}.txt", timeout=30)
    except Exception:
        return f"{major}.0.0"


def install_node(project_dir=None):
    major = detect_node_version(project_dir)
    version = resolve_node_version(major)
    arch = platform.machine().lower()
    if arch in ("x86_64", "amd64"):
        arch = "x64"
    elif arch in ("aarch64", "arm64"):
        arch = "arm64"
    else:
        arch = "x64"
    base = os.path.join(toolchain_dir(), "node", version)
    bindir = os.path.join(base, "bin")
    if os.path.isfile(os.path.join(bindir, "node")):
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        INSTALLED_RUNTIMES.add("node")
        return True
    url = f"https://nodejs.org/dist/v{version}/node-v{version}-linux-{arch}.tar.xz"
    tarball = os.path.join(toolchain_dir(), f"node-v{version}-linux-{arch}.tar.xz")
    try:
        print(f"[runtime] mengunduh Node.js v{version} ({arch}) ...", flush=True)
        with urllib.request.urlopen(url, timeout=600) as r, open(tarball, "wb") as f:
            shutil.copyfileobj(r, f)
        with tarfile.open(tarball, "r:xz") as tf:
            tf.extractall(base)
        extracted = os.path.join(base, f"node-v{version}-linux-{arch}")
        if os.path.isdir(extracted):
            for item in os.listdir(extracted):
                shutil.move(os.path.join(extracted, item), os.path.join(base, item))
            try:
                os.rmdir(extracted)
            except OSError:
                pass
        try:
            os.remove(tarball)
        except OSError:
            pass
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        INSTALLED_RUNTIMES.add("node")
        print(f"[runtime] Node.js v{version} terinstall di {base}", flush=True)
        return True
    except Exception as exc:
        print(f"[runtime] install Node.js gagal: {exc}", file=sys.stderr, flush=True)
        return False


def detect_go_version(project_dir=None):
    v = os.environ.get("GO_VERSION", "").strip()
    if v:
        return v.lstrip("v")
    if project_dir:
        mod = os.path.join(project_dir, "go.mod")
        if os.path.isfile(mod):
            try:
                for line in open(mod, encoding="utf-8"):
                    line = line.strip()
                    if line.startswith("go "):
                        return line.split()[1]
            except OSError:
                pass
    return "1.23"


def install_go():
    version = detect_go_version()
    arch = platform.machine().lower()
    if arch in ("x86_64", "amd64"):
        arch = "amd64"
    elif arch in ("aarch64", "arm64"):
        arch = "arm64"
    else:
        arch = "amd64"
    base = os.path.join(toolchain_dir(), "go", version)
    bindir = os.path.join(base, "go", "bin")
    if os.path.isfile(os.path.join(bindir, "go")):
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        INSTALLED_RUNTIMES.add("go")
        return True
    url = f"https://go.dev/dl/go{version}.linux-{arch}.tar.gz"
    tarball = os.path.join(toolchain_dir(), f"go{version}.linux-{arch}.tar.gz")
    try:
        print(f"[runtime] mengunduh Go v{version} ({arch}) ...", flush=True)
        with urllib.request.urlopen(url, timeout=600) as r, open(tarball, "wb") as f:
            shutil.copyfileobj(r, f)
        with tarfile.open(tarball, "r:gz") as tf:
            tf.extractall(base)
        try:
            os.remove(tarball)
        except OSError:
            pass
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        INSTALLED_RUNTIMES.add("go")
        print(f"[runtime] Go v{version} terinstall di {base}", flush=True)
        return True
    except Exception as exc:
        print(f"[runtime] install Go gagal: {exc}", file=sys.stderr, flush=True)
        return False


def install_rust():
    base = os.path.join(toolchain_dir(), "rust")
    bindir = os.path.join(base, "bin")
    if os.path.isfile(os.path.join(bindir, "cargo")):
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        INSTALLED_RUNTIMES.add("rust")
        return True
    url = "https://sh.rustup.rs"
    installer = os.path.join(toolchain_dir(), "rustup-init")
    try:
        print("[runtime] mengunduh rustup ...", flush=True)
        with urllib.request.urlopen(url, timeout=600) as r, open(installer, "wb") as f:
            shutil.copyfileobj(r, f)
        os.chmod(installer, 0o755)
        env = merge_env({"CARGO_HOME": os.path.join(base, "cargo"),
                         "RUSTUP_HOME": os.path.join(base, "rustup"),
                         "PATH": bindir + os.pathsep + os.environ.get("PATH", "")})
        proc = subprocess.run([installer, "-y", "--default-toolchain", "stable", "--profile", "minimal"],
                              env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, errors="replace", timeout=900)
        if proc.returncode != 0:
            print(f"[runtime] rustup gagal:\n{truncate(proc.stdout or '')}", file=sys.stderr, flush=True)
            return False
        os.environ["PATH"] = bindir + os.pathsep + os.environ.get("PATH", "")
        INSTALLED_RUNTIMES.add("rust")
        print("[runtime] Rust terinstall", flush=True)
        return True
    except Exception as exc:
        print(f"[runtime] install Rust gagal: {exc}", file=sys.stderr, flush=True)
        return False


def ensure_pip():
    if shutil.which("pip3") or shutil.which("pip"):
        INSTALLED_RUNTIMES.add("pip")
        return True
    try:
        subprocess.run([sys.executable, "-m", "ensurepip", "--upgrade"],
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                       text=True, errors="replace", timeout=120)
        INSTALLED_RUNTIMES.add("pip")
        return True
    except Exception:
        return False


def detect_runtimes():
    result = {}
    for name, binary in (("node", "node"), ("go", "go"), ("rust", "cargo"), ("pip", "pip3")):
        path = shutil.which(binary)
        result[name] = {
            "installed": path is not None,
            "path": path,
            "version": None,
        }
        if path:
            try:
                argv = {"rust": ["cargo", "--version"]}.get(name, [binary, "--version"])
                proc = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                      text=True, errors="replace", timeout=10)
                out = (proc.stdout or "").strip().splitlines()
                result[name]["version"] = out[0] if out else None
            except Exception:
                pass
    return result


def repo_status_info(raw_dir=None):
    repo_dir = repo_dir_resolved(raw_dir)
    info = {
        "repo_dir": repo_dir,
        "configured_url": redact_url(system_repo_url()),
        "configured_branch": system_repo_branch(),
        "exists": os.path.isdir(repo_dir),
        "is_git": os.path.isdir(os.path.join(repo_dir, ".git")),
        "branch": None, "head": None, "dirty": None, "changed_files": [],
        "remote_url": None,
    }
    if not info["is_git"]:
        return info
    branch, _ = _git_text(["rev-parse", "--abbrev-ref", "HEAD"], repo_dir)
    head, _ = _git_text(["rev-parse", "HEAD"], repo_dir)
    remote, _ = _git_text(["remote", "get-url", "origin"], repo_dir)
    status_out, _ = _git_text(["status", "--porcelain"], repo_dir)
    changed = []
    if status_out:
        changed = [line for line in status_out.splitlines() if line.strip()][:100]
    info.update({
        "branch": branch, "head": head, "remote_url": redact_url(remote),
        "dirty": bool(changed), "changed_files": changed,
    })
    return info


def repo_sync(branch=None, force=False, url=None, raw_dir=None):
    """Clone repo bila belum ada; selain itu fetch + checkout + pull/reset."""
    repo_url = str(url or system_repo_url()).strip()
    if not repo_url:
        raise ApiError(400, "SYSTEM_REPO_URL belum diatur (env) dan tidak ada field url di request")
    branch = str(branch or system_repo_branch()).strip()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/\-]*", branch):
        raise ApiError(400, f"nama branch tidak valid: {branch!r}")
    repo_dir = repo_dir_resolved(raw_dir)
    is_git = os.path.isdir(os.path.join(repo_dir, ".git"))

    if not is_git:
        if os.path.isdir(repo_dir) and os.listdir(repo_dir):
            raise ApiError(400, f"{repo_dir} sudah ada dan bukan git repo — "
                                "kosongkan folder itu atau pakai SYSTEM_REPO_DIR lain")
        parent = os.path.dirname(repo_dir) or "/"
        os.makedirs(parent, exist_ok=True)
        result = run_git(["clone", "--branch", branch, "--single-branch", repo_url, repo_dir],
                         cwd=parent, timeout=env_int("REPO_SYNC_TIMEOUT_SECONDS", 600))
        mode = "clone"
    else:
        checkout = run_git(["checkout", branch], cwd=repo_dir, timeout=120)
        if checkout["exit_code"] != 0:
            return {"success": False, "mode": "checkout", "repo_dir": repo_dir, "branch": branch, "step": checkout}
        fetch = run_git(["fetch", "origin", branch], cwd=repo_dir,
                        timeout=env_int("REPO_SYNC_TIMEOUT_SECONDS", 600))
        if fetch["exit_code"] != 0:
            return {"success": False, "mode": "fetch", "repo_dir": repo_dir, "branch": branch, "step": fetch}
        if force:
            reset = run_git(["reset", "--hard", f"origin/{branch}"], cwd=repo_dir, timeout=300)
            if reset["exit_code"] != 0:
                return {"success": False, "mode": "reset", "repo_dir": repo_dir, "branch": branch, "step": reset}
            clean = run_git(["clean", "-fd", "-e", ".system-server"], cwd=repo_dir, timeout=300)
            result = clean
            mode = "reset-hard"
        else:
            result = run_git(["pull", "--ff-only", "origin", branch], cwd=repo_dir,
                             timeout=env_int("REPO_SYNC_TIMEOUT_SECONDS", 600))
            mode = "pull"

    status = repo_status_info(repo_dir)
    return {
        "success": result["exit_code"] == 0,
        "mode": mode,
        "repo_dir": repo_dir,
        "branch": status["branch"] or branch,
        "head": status["head"],
        "remote_url": status["remote_url"] or redact_url(repo_url),
        "dirty": status["dirty"],
        "step": result,
    }


def _scan_files(dirpath):
    try:
        return sorted(os.listdir(dirpath))
    except OSError:
        return []


def _read_json_safe(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def _find_entry(project_dir, preferred_names, extra_glob_dirs=("", "server", "src", "app")):
    for sub in extra_glob_dirs:
        base = os.path.join(project_dir, sub) if sub else project_dir
        for name in preferred_names:
            candidate = os.path.join(base, name)
            if os.path.isfile(candidate):
                return os.path.relpath(candidate, project_dir)
    return None


def _find_any_py(project_dir):
    preferred = ("main.py", "app.py", "server.py", "run.py", "gateway.py", "bot.py")
    found = _find_entry(project_dir, list(preferred))
    if found:
        return found
    for sub in ("", "server", "src", "app"):
        base = os.path.join(project_dir, sub) if sub else project_dir
        files = sorted(f for f in _scan_files(base) if f.endswith(".py"))
        if files:
            for name in files:
                low = name.lower()
                if any(key in low for key in ("server", "main", "app", "gateway", "bot")):
                    return os.path.join(sub, name) if sub else name
            return os.path.join(sub, files[0]) if sub else files[0]
    return None


def analyze_project(project_dir, repo_root):
    files = [f for f in _scan_files(project_dir) if os.path.isfile(os.path.join(project_dir, f))]
    lower_names = [f.lower() for f in files]
    types = []

    has = lambda name: os.path.isfile(os.path.join(project_dir, name))
    package_json = _read_json_safe(os.path.join(project_dir, "package.json")) if has("package.json") else {}
    scripts = package_json.get("scripts") if isinstance(package_json.get("scripts"), dict) else {}

    python_entry = None
    if has("requirements.txt") or has("pyproject.toml") or any(f.endswith(".py") for f in files):
        python_entry = _find_any_py(project_dir)
        if python_entry:
            types.append("python")
    node_entry = None
    if has("package.json"):
        types.append("node")
        main_field = package_json.get("main")
        if main_field and os.path.isfile(os.path.join(project_dir, str(main_field))):
            node_entry = str(main_field)
        else:
            node_entry = _find_entry(project_dir, ["server.js", "index.js", "app.js", "main.js", "gateway.js"])
    shell_entry = _find_entry(project_dir, ["run.sh", "start.sh", "main.sh", "entrypoint.sh"],
                              extra_glob_dirs=("", "scripts"))
    if shell_entry or any(f.endswith(".sh") for f in files):
        types.append("shell")
        if not shell_entry:
            shell_entry = next((f for f in files if f.endswith(".sh")), None)
    has_dockerfile = has("Dockerfile")
    has_compose = any(f.startswith("docker-compose") for f in files)
    if has_dockerfile or has_compose:
        types.append("docker")
    if has("go.mod"):
        types.append("go")
    if has("Cargo.toml"):
        types.append("rust")

    # Penanda khusus (informasional): folder/file berhubungan SSH
    base_name = os.path.basename(os.path.abspath(project_dir)).lower()
    is_ssh_related = (
        base_name in ("ssh", "sshd", "dropbear")
        or any("ssh" in n or "dropbear" in n for n in lower_names)
    )
    if is_ssh_related and "ssh" not in types:
        types.append("ssh")

    if not types:
        return None

    def python_cmd():
        if not python_entry:
            return None
        parts = []
        if repo_install_deps_default():
            entry_dir = os.path.dirname(os.path.join(project_dir, python_entry))
            req = os.path.join(entry_dir, "requirements.txt")
            if os.path.isfile(req):
                req_rel = os.path.relpath(req, project_dir)
                parts.append(f"python3 -m pip install --break-system-packages --root-user-action=ignore -r {shlex.quote(req_rel)}")
        parts.append(f"python3 {shlex.quote(python_entry)}")
        return " && ".join(parts)

    def node_cmd():
        if scripts.get("start"):
            return "npm start"
        if node_entry:
            return f"node {shlex.quote(node_entry)}"
        return "npm start"

    suggested = []
    if "python" in types and python_entry:
        suggested.append({"type": "python", "command": python_cmd()})
    if "node" in types:
        suggested.append({"type": "node", "command": node_cmd()})
    if "shell" in types and shell_entry:
        suggested.append({"type": "shell", "command": f"bash {shlex.quote(shell_entry)}"})
    if has_compose:
        suggested.append({"type": "docker", "command": "docker compose up -d"})
    elif has_dockerfile:
        suggested.append({"type": "docker", "command": "docker build -t system-server-project . && docker run -d system-server-project"})
    if "go" in types:
        suggested.append({"type": "go", "command": "go run ."})
    if "rust" in types:
        suggested.append({"type": "rust", "command": "cargo run"})

    rel = os.path.relpath(project_dir, repo_root)
    return {
        "name": os.path.basename(os.path.abspath(project_dir)),
        "path": os.path.abspath(project_dir),
        "relative_path": "." if rel == "." else rel,
        "types": types,
        "markers": {
            "python_entry": python_entry,
            "requirements": has("requirements.txt"),
            "pyproject": has("pyproject.toml"),
            "package_json": has("package.json"),
            "node_entry": node_entry,
            "node_scripts_start": scripts.get("start"),
            "shell_entry": shell_entry,
            "dockerfile": has_dockerfile,
            "compose": has_compose,
            "go_mod": has("go.mod"),
            "cargo_toml": has("Cargo.toml"),
            "ssh_related": is_ssh_related,
        },
        "suggested_commands": suggested,
    }


def discover_projects(raw_dir=None):
    repo_root = repo_dir_resolved(raw_dir)
    if not os.path.isdir(repo_root):
        raise ApiError(404, f"folder repo tidak ditemukan: {repo_root} (sync dulu via POST /repo/sync)")
    candidates = [repo_root]
    for entry in sorted(os.listdir(repo_root)):
        if entry in SKIP_SCAN_DIRS or entry.startswith("."):
            continue
        full = os.path.join(repo_root, entry)
        if not os.path.isdir(full):
            continue
        candidates.append(full)
        for sub in sorted(os.listdir(full)):
            if sub in SKIP_SCAN_DIRS or sub.startswith("."):
                continue
            sub_full = os.path.join(full, sub)
            if os.path.isdir(sub_full):
                candidates.append(sub_full)
    projects = []
    for candidate in candidates:
        info = analyze_project(candidate, repo_root)
        if info:
            projects.append(info)
    projects.sort(key=lambda p: p["relative_path"])
    return {"repo_dir": repo_root, "count": len(projects), "projects": projects}


def resolve_project(identifier, raw_dir=None):
    if identifier is None or str(identifier).strip() == "":
        raise ApiError(400, "field 'project' (nama folder / relative path) wajib diisi")
    identifier = str(identifier).strip()
    discovery = discover_projects(raw_dir)
    repo_root = discovery["repo_dir"]
    #Cocokkan persis relative_path / path absolut di dalam repo
    for project in discovery["projects"]:
        if identifier in (project["relative_path"], project["path"]):
            return project
    matches = [p for p in discovery["projects"] if p["name"] == identifier]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ApiError(400, f"nama project ambigu: {identifier!r}; pakai relative_path salah satu: "
                            f"{[p['relative_path'] for p in matches]}")
    # Path relatif yang belum tentu terdeteksi (laporkan kandidat yang ada)
    names = [p["relative_path"] for p in discovery["projects"]]
    raise ApiError(404, f"project tidak ditemukan / tidak punya marker runnable: {identifier!r}. Tersedia: {names}")


def normalize_project_type(value):
    mapping = {"py": "python", "javascript": "node", "js": "node", "sh": "shell",
               "bash": "shell", "golang": "go", "rs": "rust"}
    value = str(value or "").strip().lower()
    return mapping.get(value, value)


def build_run_command(project, type_override=None, extra_args=None, install_deps=None):
    if install_deps is None:
        install_deps = repo_install_deps_default()
    extra_args = [str(a) for a in (extra_args or [])]
    args_str = "".join(" " + shlex.quote(a) for a in extra_args)
    markers = project["markers"]
    pdir = project["path"]
    runs_type = normalize_project_type(type_override) if type_override else None

    if not runs_type:
        for item in project["suggested_commands"]:
            runs_type = item["type"]
            break
    if not runs_type:
        raise ApiError(400, f"project {project['relative_path']} tidak punya perintah jalan yang bisa disarankan; "
                            "kirim field 'command' secara eksplisit")

    if runs_type == "python":
        entry = markers.get("python_entry")
        if not entry:
            raise ApiError(400, "tidak ada entrypoint .py yang ditemukan di project ini")
        parts = []
        if install_deps:
            entry_dir = os.path.dirname(os.path.join(pdir, entry))
            req = os.path.join(entry_dir, "requirements.txt")
            if os.path.isfile(req):
                req_rel = os.path.relpath(req, pdir)
                parts.append(f"python3 -m pip install --break-system-packages --root-user-action=ignore -r {shlex.quote(req_rel)}")
        parts.append(f"python3 {shlex.quote(entry)}{args_str}")
        return runs_type, " && ".join(parts)

    if runs_type == "node":
        base = markers.get("node_scripts_start")
        cmd = f"npm start{' --' + args_str if (base and extra_args) else ''}"
        if not base:
            entry = markers.get("node_entry")
            if not entry:
                raise ApiError(400, "tidak ada entrypoint node (package.json main / server.js / index.js) yang ditemukan")
            cmd = f"node {shlex.quote(entry)}{args_str}"
        if install_deps and markers.get("package_json"):
            if os.path.isfile(os.path.join(pdir, "pnpm-lock.yaml")):
                install = "corepack enable >/dev/null 2>&1; pnpm install"
            elif os.path.isfile(os.path.join(pdir, "yarn.lock")):
                install = "yarn install"
            else:
                install = "npm install"
            cmd = install + " && " + cmd
        return runs_type, cmd

    if runs_type == "shell":
        entry = markers.get("shell_entry")
        if not entry:
            raise ApiError(400, "tidak ada script .sh yang ditemukan di project ini")
        return runs_type, f"bash {shlex.quote(entry)}{args_str}"

    if runs_type == "docker":
        if markers.get("compose"):
            return runs_type, "(docker compose version >/dev/null 2>&1 && docker compose up -d || docker-compose up -d)"
        if markers.get("dockerfile"):
            safe = re.sub(r"[^a-z0-9_.-]+", "-", project["name"].lower()).strip("-") or "project"
            image = f"system-server-{safe}"
            return runs_type, f"docker rm -f {shlex.quote(safe)} >/dev/null 2>&1; docker build -t {image} . && docker run -d --name {shlex.quote(safe)} {image}"
        raise ApiError(400, "project ini tidak punya Dockerfile/docker-compose")

    if runs_type == "go":
        return runs_type, f"go run .{args_str}"
    if runs_type == "rust":
        return runs_type, f"cargo run{' --' + args_str if extra_args else ''}"

    raise ApiError(400, f"type {runs_type!r} tidak bisa dijalankan langsung "
                        f"(project ini bertipe: {project['types']}). "
                        "Untuk folder ssh/gateway khusus, kirim type yang ada atau field 'command' eksplisit.")


def managed_info(record):
    proc = record["process"]
    exit_code = proc.poll()
    return {
        "id": record["id"],
        "project": record["project"],
        "relative_path": record["relative_path"],
        "path": record["path"],
        "type": record["type"],
        "command": record["command"],
        "pid": proc.pid,
        "alive": exit_code is None,
        "exit_code": exit_code,
        "started_at": record["started_at"],
        "log_path": record["log_path"],
    }


def start_managed(project, runs_type, command_str, env_extra=None):
    repo_root = os.path.dirname(project["path"])  # perkiraan; log tetap di bawah repo_root/.system-server
    # Cari repo root yang benar dari SYSTEM_REPO_DIR bila project di dalamnya
    configured = repo_dir_resolved()
    if os.path.commonpath([project["path"], configured]) == configured:
        repo_root = configured
    log_dir = os.path.join(repo_root, ".system-server", "logs")
    os.makedirs(log_dir, exist_ok=True)
    safe_name = re.sub(r"[^A-Za-z0-9_.-]+", "-", project["relative_path"].replace("/", "-")).strip("-") or "project"
    log_path = os.path.join(log_dir, safe_name + ".log")
    log_fh = open(log_path, "ab")
    proc = subprocess.Popen(
        ["/bin/bash", "-c", command_str],
        cwd=project["path"],
        env=merge_env(env_extra),
        stdin=subprocess.DEVNULL,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    record = {
        "id": secrets.token_urlsafe(9),
        "project": project["name"],
        "relative_path": project["relative_path"],
        "path": project["path"],
        "type": runs_type,
        "command": command_str,
        "process": proc,
        "log_fh": log_fh,
        "log_path": log_path,
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    with MANAGED_PROCESSES_LOCK:
        MANAGED_PROCESSES[record["id"]] = record
    return managed_info(record)


def _close_record_log(record):
    fh = record.get("log_fh")
    if fh is not None:
        try:
            fh.close()
        except Exception:
            pass
        record["log_fh"] = None


def list_managed():
    with MANAGED_PROCESSES_LOCK:
        records = list(MANAGED_PROCESSES.values())
    infos = []
    for record in records:
        info = managed_info(record)
        if not info["alive"]:
            _close_record_log(record)
        infos.append(info)
    return {"count": len(infos), "processes": infos}


def stop_managed(identifier):
    if identifier is None or str(identifier).strip() == "":
        raise ApiError(400, "field 'id', 'pid', atau 'project' wajib diisi untuk stop")
    identifier = str(identifier).strip()
    with MANAGED_PROCESSES_LOCK:
        records = list(MANAGED_PROCESSES.values())
    matches = []
    for record in records:
        if identifier in (record["id"], str(record["process"].pid), record["project"], record["relative_path"], record["path"]):
            matches.append(record)
    if not matches:
        raise ApiError(404, f"managed process tidak ditemukan: {identifier!r}")
    stopped = []
    for record in matches:
        proc = record["process"]
        if proc.poll() is None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    proc.wait(timeout=3)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    proc.kill()
                except Exception:
                    pass
        _close_record_log(record)
        stopped.append(managed_info(record))
    return {"stopped": stopped}


def stop_all_managed():
    with MANAGED_PROCESSES_LOCK:
        records = list(MANAGED_PROCESSES.values())
    for record in records:
        proc = record["process"]
        if proc.poll() is None:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except Exception:
                pass
        _close_record_log(record)


def repo_log_tail(project, lines=200):
    repo_root = repo_dir_resolved()
    safe_name = re.sub(r"[^A-Za-z0-9_.-]+", "-", project["relative_path"].replace("/", "-")).strip("-") or "project"
    log_path = os.path.join(repo_root, ".system-server", "logs", safe_name + ".log")
    if not os.path.isfile(log_path):
        raise ApiError(404, f"log untuk project {project['relative_path']} belum ada: {log_path}")
    try:
        lines = int(lines)
    except (TypeError, ValueError):
        lines = 200
    lines = max(1, min(lines, 5000))
    with open(log_path, "rb") as fh:
        raw = fh.read()
    text = raw.decode("utf-8", errors="replace")
    tail = "\n".join(text.splitlines()[-lines:])
    return {"project": project["relative_path"], "log_path": log_path,
            "size": len(raw), "lines_returned": len(tail.splitlines()) if tail else 0,
            "content": truncate(tail)}


def repo_sync_loop(interval):
    while True:
        time.sleep(interval)
        try:
            result = repo_sync()
            print(f"[repo-sync] berkala: mode={result.get('mode')} sukses={result.get('success')} head={result.get('head')}", flush=True)
        except Exception as exc:
            print(f"[repo-sync] berkala gagal: {exc}", file=sys.stderr, flush=True)


# --------------------------------------------------------------------------
# Halaman dashboard sederhana (GET / dengan Accept: text/html)
# --------------------------------------------------------------------------

DASHBOARD_HTML = r"""<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>System Server</title>
<style>
body{font-family:ui-monospace,monospace;background:#0f1419;color:#dbe7f3;margin:24px}
h1{font-size:20px} input,textarea{background:#18222d;color:#dbe7f3;border:1px solid #334557;padding:8px;width:100%;box-sizing:border-box;margin:6px 0}
button{background:#2563eb;color:#fff;border:0;padding:8px 14px;margin:4px 4px 4px 0;cursor:pointer}
pre{background:#0b0f14;border:1px solid #334557;padding:12px;white-space:pre-wrap;word-break:break-word;max-height:55vh;overflow:auto}
label{font-size:12px;opacity:.8}
</style></head><body>
<h1>System Server</h1>
<label>Token (SERVER_TOKEN)</label><input id="token" type="password" placeholder="tempel token di sini">
<label>Shell command</label><input id="cmd" value="echo halo dari system-server; uname -a; df -h /workspace">
<div><button onclick="req('info')">Info</button><button onclick="execCmd()">Jalankan Command</button><button onclick="runPython()">Jalankan Python</button><button onclick="callRepo('/repo/sync',{})">Sync Repo</button><button onclick="req('repo/projects')">List Project Repo</button></div>
<label>Kode Python</label><textarea id="code" rows="6">import os, platform
print(platform.node())
print(os.listdir("/workspace"))</textarea>
<pre id="out">Buka halaman ini dengan token yang benar, lalu klik tombol di atas.</pre>
<script>
function headers(){return {"Content-Type":"application/json","Authorization":"Bearer "+document.getElementById("token").value}}
function show(x){document.getElementById("out").textContent = typeof x==="string"?x:JSON.stringify(x,null,2)}
async function call(path,body){const r=await fetch(path,{method:body?"POST":"GET",headers:headers(),body:body?JSON.stringify(body):undefined});show(await r.json())}
function req(p){call("/"+p)}
function execCmd(){call("/exec",{command:document.getElementById("cmd").value})}
function runPython(){call("/run",{language:"python",code:document.getElementById("code").value})}
function callRepo(p,b){call(p,b)}
</script></body></html>"""


ENDPOINTS = [
    "GET  /healthz | /health | /info | /tools | /processes",
    "GET  /files/list?path= | /files/stat?path= | /files/read?path=&encoding=text|base64 | /files/download?path=",
    "POST /exec {command, cwd?, env?, timeout?}",
    "POST /run {language: python|bash|sh|node, code, cwd?, env?, timeout?, args?}",
    "POST /files/write {path, content, encoding?, append?} | /files/upload?path= (raw body)",
    "POST /files/mkdir|delete|rename|copy|chmod {...}",
    "POST /download {url, dest?} | /git/clone {repo, dest?, branch?, depth?}",
    "POST /archive/zip {src, dest?} | /archive/unzip {src, dest?}",
    "GET|POST /terminal/sessions ; POST /terminal/sessions/{id}/write {input} ; GET /terminal/sessions/{id}/read?offset= ; DELETE /terminal/sessions/{id}",
    "POST /processes/kill {pid, signal?}",
    "POST /packages/pip {packages[]} | /packages/apt {packages[]}",
    "GET  /repo/status | POST /repo/sync {branch?, force?, url?} | GET /repo/projects",
    "POST /repo/run {project, type?, command?, args?, env?, mode: background|foreground|auto, install_deps?}",
    "GET  /repo/processes | POST /repo/stop {id|pid|project} | GET /repo/logs?project=&lines=",
]


# --------------------------------------------------------------------------
# HTTP handler
# --------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = f"{SERVER_NAME}/{SERVER_VERSION}"
    protocol_version = "HTTP/1.1"

    # -- util -------------------------------------------------------------
    def log_message(self, fmt, *args):
        print(f"[access] {self.address_string()} {fmt % args}", flush=True)

    def send_bytes(self, status, body, content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", os.environ.get("CORS_ORIGIN", "*"))
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Access-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, obj):
        self.send_bytes(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def provided_token(self, query):
        auth = self.headers.get("Authorization", "").strip()
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        if auth:
            return auth
        header_token = self.headers.get("X-Access-Token", "").strip()
        if header_token:
            return header_token
        return (query.get("access_token") or query.get("token") or "").strip()

    def authorized(self, query):
        if allow_no_auth():
            return True
        if not TOKEN:
            return True
        try:
            return secrets.compare_digest(self.provided_token(query), TOKEN)
        except Exception:
            return False

    def read_raw_body(self):
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return b""
        try:
            length = int(raw_len)
        except ValueError:
            raise ApiError(400, "Content-Length tidak valid")
        if length < 0 or length > max_body_bytes():
            raise ApiError(413, f"body melebihi batas {max_body_bytes() // (1024 * 1024)} MB")
        return self.rfile.read(length) if length else b""

    def read_json(self):
        raw = self.read_raw_body()
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "body bukan JSON yang valid")
        if not isinstance(data, dict):
            raise ApiError(400, "body JSON harus berupa object")
        return data

    def send_file_download(self, path):
        path = resolve_path(path, must_exist=True)
        if not os.path.isfile(path):
            raise ApiError(400, f"bukan file: {path}")
        size = os.path.getsize(path)
        content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", f'attachment; filename="{os.path.basename(path)}"')
        self.send_header("Access-Control-Allow-Origin", os.environ.get("CORS_ORIGIN", "*"))
        self.end_headers()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                self.wfile.write(chunk)

    # -- routing ----------------------------------------------------------
    def do_OPTIONS(self):
        self.send_bytes(204, b"")

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("POST")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        segments = [s for s in path.split("/") if s]
        try:
            # Endpoint publik
            if path in ("/healthz", "/health") and method == "GET":
                return self.send_json(200, {"status": "ok", "name": SERVER_NAME, "version": SERVER_VERSION})
            if path == "/" and method == "GET":
                if "text/html" in (self.headers.get("Accept") or ""):
                    return self.send_bytes(200, DASHBOARD_HTML.encode("utf-8"), "text/html; charset=utf-8")
                return self.send_json(200, {
                    "name": SERVER_NAME, "version": SERVER_VERSION,
                    "auth_required": bool(TOKEN) and not allow_no_auth(),
                    "endpoints": ENDPOINTS,
                })

            if not self.authorized(query):
                return self.send_json(401, {"error": "token tidak valid / tidak diberikan"})

            # Upload raw body ditangani sebelum parsing JSON
            if path == "/files/upload" and method == "POST":
                return self.handle_raw_upload(query)

            body = self.read_json() if method in ("POST", "PUT") else {}

            if method == "GET" and path == "/info":
                return self.send_json(200, system_info())
            if method == "GET" and path == "/tools":
                return self.send_json(200, tools_info())
            if method == "GET" and path == "/processes":
                limit = env_int("PROCESS_LIST_LIMIT", 200)
                try:
                    limit = int(query.get("limit", limit))
                except ValueError:
                    limit = 200
                return self.send_json(200, list_processes(max(1, min(limit, 5000))))
            if method == "POST" and path == "/processes/kill":
                return self.send_json(200, kill_process(body.get("pid"), body.get("signal"), body.get("signal_number")))

            # --- file ---
            if method == "GET" and path == "/files/list":
                return self.handle_list(query)
            if method == "GET" and path == "/files/stat":
                return self.send_json(200, stat_info(resolve_path(query.get("path"), must_exist=True)))
            if method == "GET" and path == "/files/read":
                return self.handle_read(query)
            if method == "GET" and path == "/files/download":
                return self.send_file_download(query.get("path"))
            if method == "POST" and path == "/files/write":
                return self.handle_write(body)
            if method == "POST" and path == "/files/mkdir":
                target = resolve_path(body.get("path"))
                os.makedirs(target, exist_ok=True)
                return self.send_json(200, {"created": target, **stat_info(target)})
            if method == "POST" and path == "/files/delete":
                return self.handle_delete(body.get("path"), bool(body.get("recursive")))
            if method == "DELETE" and path == "/files":
                return self.handle_delete(query.get("path"), query.get("recursive") in ("1", "true", "yes"))
            if method == "POST" and path == "/files/rename":
                return self.handle_move(body, copy=False)
            if method == "POST" and path == "/files/copy":
                return self.handle_move(body, copy=True)
            if method == "POST" and path == "/files/chmod":
                return self.handle_chmod(body)

            # --- eksekusi ---
            if method == "POST" and path == "/exec":
                return self.handle_exec(body)
            if method == "POST" and path == "/run":
                return self.handle_run_code(body)

            # --- download & git ---
            if method == "POST" and path == "/download":
                return self.handle_download_url(body)
            if method == "POST" and path == "/git/clone":
                return self.handle_git_clone(body)

            # --- arsip ---
            if method == "POST" and path == "/archive/zip":
                return self.handle_zip(body)
            if method == "POST" and path == "/archive/unzip":
                return self.handle_unzip(body)

            # --- terminal ---
            if segments[:2] == ["terminal", "sessions"]:
                return self.handle_terminal(method, segments, query, body)

            # --- repo sync & runner semua project ---
            if path == "/repo/status" and method == "GET":
                return self.send_json(200, repo_status_info())
            if path == "/repo/sync" and method == "POST":
                result = repo_sync(branch=body.get("branch"), force=bool(body.get("force")),
                                   url=body.get("url"), raw_dir=body.get("dir"))
                return self.send_json(200 if result.get("success") else 502, result)
            if path == "/repo/projects" and method == "GET":
                return self.send_json(200, discover_projects())
            if path == "/repo/run" and method == "POST":
                return self.handle_repo_run(body)
            if path == "/repo/processes" and method == "GET":
                return self.send_json(200, list_managed())
            if path == "/repo/stop" and method == "POST":
                identifier = body.get("id") or body.get("pid") or body.get("project")
                return self.send_json(200, stop_managed(identifier))
            if path == "/repo/logs" and method == "GET":
                project = resolve_project(query.get("project") or query.get("name"))
                return self.send_json(200, repo_log_tail(project, query.get("lines", 200)))

            # --- paket ---
            if method == "POST" and path == "/packages/pip":
                return self.handle_pip(body)
            if method == "POST" and path == "/packages/apt":
                return self.handle_apt(body)

            return self.send_json(404, {"error": f"route tidak ditemukan: {method} {path}", "endpoints": ENDPOINTS})
        except ApiError as exc:
            return self.send_json(exc.status, {"error": exc.message})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:  # pragma: no cover - jaring pengaman
            traceback.print_exc()
            return self.send_json(500, {"error": f"error server: {exc}"})

    # -- endpoint implementations -----------------------------------------
    def handle_list(self, query):
        target = resolve_path(query.get("path"), must_exist=True)
        if os.path.isfile(target):
            return self.send_json(200, {"path": target, "entries": [], "file": stat_info(target)})
        if not os.path.isdir(target):
            raise ApiError(400, f"bukan direktori: {target}")
        entries = []
        for name in sorted(os.listdir(target), key=lambda n: (not os.path.isdir(os.path.join(target, n)), n.lower())):
            full = os.path.join(target, name)
            try:
                entries.append(stat_info(full))
            except OSError:
                entries.append({"path": full, "name": name, "type": "other", "error": "tidak bisa di-stat"})
        return self.send_json(200, {"path": target, "count": len(entries), "entries": entries})

    def handle_read(self, query):
        target = resolve_path(query.get("path"), must_exist=True)
        if not os.path.isfile(target):
            raise ApiError(400, f"bukan file: {target}")
        size = os.path.getsize(target)
        encoding = (query.get("encoding") or "text").lower()
        if size > max_file_read_bytes():
            raise ApiError(413, f"file {size} byte melebihi batas baca "
                                f"{max_file_read_bytes() // (1024 * 1024)} MB; naikkan MAX_FILE_READ_MB atau pakai /files/download")
        with open(target, "rb") as fh:
            raw = fh.read()
        if encoding == "base64":
            content = base64.b64encode(raw).decode("ascii")
        elif encoding == "text":
            content = raw.decode("utf-8", errors="replace")
        else:
            raise ApiError(400, "encoding harus text atau base64")
        return self.send_json(200, {"path": target, "size": size, "encoding": encoding,
                                    "sha256": hashlib.sha256(raw).hexdigest(), "content": content})

    def handle_write(self, body):
        target = resolve_path(body.get("path"))
        if os.path.isdir(target):
            raise ApiError(400, f"path adalah direktori: {target}")
        content = body.get("content", "")
        encoding = str(body.get("encoding") or "text").lower()
        if encoding == "base64":
            try:
                raw = base64.b64decode(content, validate=True)
            except Exception:
                raise ApiError(400, "content base64 tidak valid")
        elif encoding == "text":
            raw = str(content).encode("utf-8")
        else:
            raise ApiError(400, "encoding harus text atau base64")
        parent = os.path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)
        mode = "ab" if body.get("append") else "wb"
        with open(target, mode) as fh:
            fh.write(raw)
        if body.get("mode") is not None:
            os.chmod(target, parse_mode(body.get("mode")))
        return self.send_json(200, {"written": target, "size": os.path.getsize(target),
                                    "sha256": sha256_of_file(target)})

    def handle_raw_upload(self, query):
        target = resolve_path(query.get("path") or query.get("dest"))
        if os.path.isdir(target):
            raise ApiError(400, f"path adalah direktori: {target}")
        raw = self.read_raw_body()
        parent = os.path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(target, "wb") as fh:
            fh.write(raw)
        return self.send_json(200, {"written": target, "size": len(raw),
                                    "sha256": hashlib.sha256(raw).hexdigest()})

    def handle_delete(self, raw_path, recursive):
        target = resolve_path(raw_path, must_exist=True)
        protected = {"/", "/workspace", "/data", "/app", workspace_dir()}
        if os.path.abspath(target) in protected:
            raise ApiError(400, f"menolak menghapus path penting: {target}")
        if os.path.isdir(target) and not os.path.islink(target):
            if not recursive:
                raise ApiError(400, "path adalah direktori; kirim {\"recursive\": true} untuk menghapus rekursif")
            shutil.rmtree(target)
        else:
            os.remove(target)
        return self.send_json(200, {"deleted": target})

    def handle_move(self, body, copy):
        src = resolve_path(body.get("src") or body.get("from"), must_exist=True)
        dst = resolve_path(body.get("dst") or body.get("to") or body.get("dest"))
        if os.path.abspath(src) == os.path.abspath(dst):
            raise ApiError(400, "src dan dst sama")
        parent = os.path.dirname(dst)
        if parent:
            os.makedirs(parent, exist_ok=True)
        if copy:
            if os.path.isdir(src) and not os.path.islink(src):
                shutil.copytree(src, dst, dirs_exist_ok=True)
            else:
                shutil.copy2(src, dst)
        else:
            shutil.move(src, dst)
        return self.send_json(200, {"src": src, "dst": dst, "copied": copy})

    def handle_chmod(self, body):
        target = resolve_path(body.get("path"), must_exist=True)
        mode = parse_mode(body.get("mode"))
        os.chmod(target, mode)
        return self.send_json(200, {"path": target, "mode": oct(os.stat(target).st_mode)})

    def handle_exec(self, body):
        command = body.get("command", body.get("cmd"))
        if command is None or command == "" or command == []:
            raise ApiError(400, "field 'command' wajib diisi (string shell, atau array argv)")
        cwd = body.get("cwd") or body.get("working_dir")
        timeout = body.get("timeout")
        if isinstance(command, list):
            if not command:
                raise ApiError(400, "command array kosong")
            result = run_process([str(a) for a in command], cwd=cwd,
                                 env_extra=body.get("env"), timeout=timeout)
        else:
            result = run_process(["/bin/bash", "-c", str(command)], cwd=cwd,
                                 env_extra=body.get("env"), timeout=timeout,
                                 shell_command=str(command))
        return self.send_json(200, result)

    def handle_run_code(self, body):
        language = str(body.get("language") or body.get("lang") or "python").lower()
        code = body.get("code", body.get("script", body.get("source")))
        if code is None or str(code).strip() == "":
            raise ApiError(400, "field 'code' wajib diisi")
        code = str(code)
        args = body.get("args") or []
        if not isinstance(args, list):
            raise ApiError(400, "args harus berupa array")
        lang_map = {
            "python": ("main.py", [sys.executable]),
            "py": ("main.py", [sys.executable]),
            "bash": ("main.sh", ["/bin/bash"]),
            "sh": ("main.sh", ["/bin/bash"]),
            "shell": ("main.sh", ["/bin/bash"]),
            "node": ("main.js", ["node"]),
            "javascript": ("main.js", ["node"]),
            "js": ("main.js", ["node"]),
        }
        if language not in lang_map:
            raise ApiError(400, f"language tidak didukung: {language} "
                                f"(pakai python|bash|sh|node; untuk bahasa lain tulis file lalu panggil /exec)")
        filename, interpreter = lang_map[language]
        if shutil.which(interpreter[0]) is None and not os.path.exists(interpreter[0]):
            raise ApiError(400, f"interpreter tidak tersedia di container: {interpreter[0]}")
        tmpdir = tempfile.mkdtemp(prefix="system-server-run-")
        try:
            script_path = os.path.join(tmpdir, filename)
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(code)
            result = run_process(interpreter + [script_path] + [str(a) for a in args],
                                 cwd=body.get("cwd"), env_extra=body.get("env"),
                                 timeout=body.get("timeout"))
            result["language"] = language
            return self.send_json(200, result)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def handle_download_url(self, body):
        url = str(body.get("url") or "").strip()
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ApiError(400, "url harus http/https yang valid")
        dest_raw = body.get("dest") or body.get("path")
        if dest_raw:
            dest = resolve_path(dest_raw)
            if os.path.isdir(dest) or str(dest_raw).endswith("/"):
                dest = os.path.join(dest, os.path.basename(parsed.path) or "download")
        else:
            dest = os.path.join(workspace_dir(), "downloads", os.path.basename(parsed.path) or "download")
            dest = resolve_path(dest)
        parent = os.path.dirname(dest)
        if parent:
            os.makedirs(parent, exist_ok=True)
        headers = {"User-Agent": "system-server/1.0"}
        if isinstance(body.get("headers"), dict):
            for key, value in body["headers"].items():
                headers[str(key)] = str(value)
        request = urllib.request.Request(url, headers=headers)
        digest = hashlib.sha256()
        total = 0
        try:
            with urllib.request.urlopen(request, timeout=60) as response, open(dest, "wb") as out:
                for chunk in iter(lambda: response.read(1024 * 1024), b""):
                    out.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
        except (urllib.error.URLError, OSError) as exc:
            raise ApiError(400, f"gagal download: {exc}")
        return self.send_json(200, {"url": url, "dest": dest, "size": total, "sha256": digest.hexdigest()})

    def handle_git_clone(self, body):
        repo = str(body.get("repo") or body.get("url") or "").strip()
        if not repo or repo.startswith("-"):
            raise ApiError(400, "field 'repo' wajib diisi dan tidak boleh diawali '-'")
        dest_raw = body.get("dest") or body.get("path")
        if dest_raw:
            dest = resolve_path(dest_raw)
        else:
            guessed = re.sub(r"\.git$", "", os.path.basename(urllib.parse.urlparse(repo).path.rstrip("/")))
            dest = resolve_path(os.path.join(workspace_dir(), guessed or "repo"))
        timeout = clamp_timeout(body.get("timeout"), default=600)
        if os.path.isdir(os.path.join(dest, ".git")):
            result = run_process(["git", "-C", dest, "pull", "--ff-only"], timeout=timeout)
            result["mode"] = "pull"
            result["dest"] = dest
            return self.send_json(200, result)
        args = ["git", "clone"]
        depth = body.get("depth")
        if depth:
            try:
                args += ["--depth", str(max(1, int(depth)))]
            except (TypeError, ValueError):
                raise ApiError(400, "depth harus berupa angka")
        if body.get("branch"):
            args += ["--branch", str(body["branch"])]
        args += [repo, dest]
        result = run_process(args, timeout=timeout)
        result["mode"] = "clone"
        result["dest"] = dest
        return self.send_json(200, result)

    def handle_zip(self, body):
        src = resolve_path(body.get("src") or body.get("path"), must_exist=True)
        dest_raw = body.get("dest") or body.get("path_out")
        if dest_raw:
            dest = resolve_path(dest_raw)
        else:
            dest = resolve_path(src.rstrip("/") + ".zip")
        parent = os.path.dirname(dest)
        if parent:
            os.makedirs(parent, exist_ok=True)
        count = 0
        with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as archive:
            if os.path.isfile(src):
                archive.write(src, os.path.basename(src))
                count = 1
            else:
                for root, _dirs, files in os.walk(src):
                    for name in files:
                        full = os.path.join(root, name)
                        archive.write(full, os.path.relpath(full, src))
                        count += 1
        return self.send_json(200, {"zip": dest, "files": count, "size": os.path.getsize(dest)})

    def handle_unzip(self, body):
        src = resolve_path(body.get("src") or body.get("path"), must_exist=True)
        if not zipfile.is_zipfile(src):
            raise ApiError(400, f"bukan file zip yang valid: {src}")
        dest_raw = body.get("dest")
        dest = resolve_path(dest_raw) if dest_raw else resolve_path(
            os.path.splitext(src)[0] + "-extracted")
        os.makedirs(dest, exist_ok=True)
        with zipfile.ZipFile(src, "r") as archive:
            for member in archive.namelist():
                target = os.path.abspath(os.path.join(dest, member))
                if os.path.commonpath([target, dest]) != dest:
                    raise ApiError(400, f"zip berisi path berbahaya (zip-slip): {member}")
            archive.extractall(dest)
            count = len(archive.namelist())
        return self.send_json(200, {"extracted_to": dest, "entries": count})

    def handle_terminal(self, method, segments, query, body):
        # /terminal/sessions
        if len(segments) == 2:
            if method == "GET":
                with TERMINALS_LOCK:
                    sessions = [s.info() for s in TERMINALS.values()]
                return self.send_json(200, {"count": len(sessions), "sessions": sessions})
            if method == "POST":
                session = TerminalSession(cwd=body.get("cwd"), shell=body.get("shell"))
                with TERMINALS_LOCK:
                    TERMINALS[session.id] = session
                return self.send_json(200, session.info())
        # /terminal/sessions/{id}[/write|/read]
        if len(segments) in (3, 4):
            session = get_terminal(segments[2])
            action = segments[3] if len(segments) == 4 else None
            if action is None and method == "DELETE":
                with TERMINALS_LOCK:
                    TERMINALS.pop(session.id, None)
                session.kill()
                return self.send_json(200, {"deleted": session.id})
            if action == "write" and method == "POST":
                text = body.get("input", body.get("data", body.get("text", "")))
                session.write(text)
                return self.send_json(200, {"written_chars": len(str(text)), "id": session.id})
            if action == "read" and method == "GET":
                try:
                    offset = int(query.get("offset", 0))
                except ValueError:
                    offset = 0
                return self.send_json(200, session.read_from(offset))
        return self.send_json(404, {"error": f"route terminal tidak ditemukan: {method} {'/' + '/'.join(segments)}"})

    def handle_repo_run(self, body):
        project = resolve_project(body.get("project") or body.get("path") or body.get("name"))
        # Auto-install runtime sesuai jenis project (Node, Go, Rust, pip)
        if runtime_auto_install():
            for t in project.get("types", []):
                ensure_runtime(t, project["path"])
        explicit = body.get("command", body.get("cmd"))
        if explicit is not None and explicit != "":
            if isinstance(explicit, list):
                command_str = shlex.join([str(a) for a in explicit])
            else:
                command_str = str(explicit)
            runs_type = "custom"
        else:
            args = body.get("args") or []
            if not isinstance(args, list):
                raise ApiError(400, "args harus berupa array")
            install_deps = body.get("install_deps")
            if install_deps is not None:
                install_deps = bool(install_deps)
            runs_type, command_str = build_run_command(
                project, type_override=body.get("type") or body.get("language"),
                extra_args=args, install_deps=install_deps)

        mode = str(body.get("mode") or "auto").lower()
        if mode == "auto":
            mode = "background" if runs_type in ("node", "python", "go", "rust") else "foreground"

        if mode == "background":
            info = start_managed(project, runs_type, command_str, env_extra=body.get("env"))
            return self.send_json(200, {"mode": "background", "project": project["relative_path"],
                                        "type_used": runs_type, **info})
        if mode == "foreground":
            result = run_process(["/bin/bash", "-c", command_str], cwd=project["path"],
                                 env_extra=body.get("env"), timeout=body.get("timeout"),
                                 shell_command=command_str)
            result.update({"mode": "foreground", "project": project["relative_path"], "type_used": runs_type})
            return self.send_json(200, result)
        raise ApiError(400, "mode harus background|foreground|auto")

    def handle_pip(self, body):
        if not allow_package_install():
            raise ApiError(403, "install paket dimatikan (ALLOW_PACKAGE_INSTALL=0)")
        packages = normalize_package_list(body.get("packages", body.get("package")))
        for pkg in packages:
            if pkg.startswith("-") or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.\-\[\]<>=!~+,@:/]*", pkg):
                raise ApiError(400, f"nama paket pip tidak valid: {pkg!r}")
        args = [sys.executable, "-m", "pip", "install", "--break-system-packages", "--root-user-action=ignore"]
        if body.get("upgrade"):
            args.append("--upgrade")
        args += packages
        return self.send_json(200, run_process(args, timeout=body.get("timeout")))

    def handle_apt(self, body):
        if not allow_package_install():
            raise ApiError(403, "install paket dimatikan (ALLOW_PACKAGE_INSTALL=0)")
        packages = normalize_package_list(body.get("packages", body.get("package")))
        for pkg in packages:
            if not re.fullmatch(r"[a-z0-9][a-z0-9+.\-]*", pkg):
                raise ApiError(400, f"nama paket apt tidak valid: {pkg!r}")
        update = run_process(["apt-get", "update"], timeout=body.get("timeout"))
        if update["exit_code"] != 0:
            return self.send_json(500, {"stage": "apt-get update", **update})
        result = run_process(
            ["apt-get", "install", "-y", "--no-install-recommends"] + packages,
            timeout=body.get("timeout"))
        result["packages"] = packages
        return self.send_json(200, result)


def parse_mode(value):
    if value is None:
        raise ApiError(400, "field 'mode' wajib diisi (mis. \"755\" atau 493)")
    if isinstance(value, int):
        return value & 0o7777
    text = str(value).strip()
    try:
        return int(text, 8) & 0o7777
    except ValueError:
        raise ApiError(400, f"mode tidak valid: {value!r} (pakai octal seperti \"755\")")


def normalize_package_list(raw):
    if raw is None:
        raise ApiError(400, "field 'packages' wajib diisi (array atau string pisah spasi)")
    if isinstance(raw, str):
        packages = raw.split()
    elif isinstance(raw, list):
        packages = [str(p).strip() for p in raw if str(p).strip()]
    else:
        raise ApiError(400, "packages harus array atau string")
    if not packages:
        raise ApiError(400, "packages kosong")
    return packages


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

def main():
    load_or_create_token()
    host = os.environ.get("HOST", "0.0.0.0").strip() or "0.0.0.0"
    port = env_int("PORT", 8000)
    os.makedirs(workspace_dir(), exist_ok=True)
    # Sinkronkan repo system-server saat start (tidak menggagalkan server bila gagal)
    if system_repo_url() and env_bool("SYNC_REPO_ON_START", True):
        print(f"[repo-sync] sync awal dari {redact_url(system_repo_url())} branch={system_repo_branch()} ke {system_repo_dir()} ...", flush=True)
        try:
            sync_result = repo_sync()
            print(f"[repo-sync] awal selesai: mode={sync_result.get('mode')} sukses={sync_result.get('success')} head={sync_result.get('head')}", flush=True)
        except Exception as exc:
            print(f"[repo-sync] sync awal gagal (server tetap jalan): {exc}", file=sys.stderr, flush=True)
    sync_interval = env_int("REPO_SYNC_INTERVAL_SECONDS", 0)
    if system_repo_url() and sync_interval > 0:
        threading.Thread(target=repo_sync_loop, args=(sync_interval,), daemon=True).start()
        print(f"[repo-sync] sync berkala tiap {sync_interval}s aktif", flush=True)
    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    print(f"[system-server] {SERVER_NAME} v{SERVER_VERSION} listen di http://{host}:{port}", flush=True)
    print(f"[system-server] workspace={workspace_dir()} allowed_roots={allowed_roots()}", flush=True)
    if allow_no_auth() or not TOKEN:
        print("[system-server] PERINGATAN: auth NONAKTIF (ALLOW_NO_AUTH) — siapa pun yang bisa "
              "mengakses port ini punya akses penuh ke container!", flush=True)
    else:
        print("[system-server] auth aktif: header 'Authorization: Bearer <SERVER_TOKEN>'", flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("\n[system-server] berhenti (Ctrl-C)", flush=True)
    finally:
        with TERMINALS_LOCK:
            sessions = list(TERMINALS.values())
            TERMINALS.clear()
        for session in sessions:
            session.kill()
        try:
            stop_all_managed()
        except Exception:
            pass
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
