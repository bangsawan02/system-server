#!/usr/bin/env python3
"""Smoke test untuk system server yang sedang jalan (hanya stdlib).

Pakai:
    BASE_URL=http://localhost:8000 TOKEN=xxx python3 scripts/test_smoke.py

TOKEN boleh kosong bila server jalan dengan ALLOW_NO_AUTH=1.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE_URL = os.environ.get("BASE_URL", "http://127.0.0.1:8000").rstrip("/")
TOKEN = os.environ.get("TOKEN", "").strip()

PASS = 0
FAIL = 0


def check(name, ok, detail=""):
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f"  OK    {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {detail}")


def call(method, path, body=None, token=TOKEN, raw=False):
    url = BASE_URL + path
    data = None
    headers = {}
    if body is not None:
        if raw:
            data = body if isinstance(body, bytes) else str(body).encode()
            headers["Content-Type"] = "application/octet-stream"
        else:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = resp.read().decode(errors="replace")
            if raw:
                return resp.status, payload
            return resp.status, json.loads(payload or "{}")
    except urllib.error.HTTPError as exc:
        payload = exc.read().decode(errors="replace")
        try:
            return exc.code, json.loads(payload or "{}")
        except ValueError:
            return exc.code, {"raw": payload}


def main():
    print(f"BASE_URL={BASE_URL} token={'(kosong)' if not TOKEN else '(ada)'}")

    status, health = call("GET", "/healthz", token="")
    check("GET /healthz tanpa token", status == 200 and health.get("status") == "ok", f"{status} {health}")

    if TOKEN:
        status, _ = call("GET", "/info", token="salah-token")
        check("GET /info token salah -> 401", status == 401, f"status={status}")

    status, info = call("GET", "/info")
    check("GET /info", status == 200 and "cpu_count" in info, f"{status} {str(info)[:200]}")

    status, tools = call("GET", "/tools")
    check("GET /tools", status == 200 and tools.get("count_installed", 0) > 0, f"{status}")

    status, exe = call("POST", "/exec", {"command": "echo halo-system-server; pwd"})
    check("POST /exec shell", status == 200 and "halo-system-server" in exe.get("stdout", ""), f"{status} {exe}")
    check("  exit_code 0", exe.get("exit_code") == 0, str(exe))

    status, exe2 = call("POST", "/exec", {"command": ["echo", "argv-mode"]})
    check("POST /exec argv", status == 200 and "argv-mode" in exe2.get("stdout", ""), f"{status} {exe2}")

    status, run = call("POST", "/run", {"language": "python", "code": "print(21*2)"})
    check("POST /run python", status == 200 and run.get("stdout", "").strip() == "42", f"{status} {run}")

    status, run_sh = call("POST", "/run", {"language": "bash", "code": "echo bash:$((6*7))"})
    check("POST /run bash", status == 200 and "bash:42" in run_sh.get("stdout", ""), f"{status} {run_sh}")

    status, written = call("POST", "/files/write", {"path": "smoke/halo.txt", "content": "isi file smoke\n"})
    check("POST /files/write", status == 200, f"{status} {written}")

    status, listed = call("GET", "/files/list?path=smoke")
    names = [e["name"] for e in listed.get("entries", [])]
    check("GET /files/list", status == 200 and "halo.txt" in names, f"{status} {names}")

    status, read = call("GET", "/files/read?path=smoke/halo.txt")
    check("GET /files/read", status == 200 and "isi file smoke" in read.get("content", ""), f"{status} {read}")

    status, uploaded_raw = call("POST", "/files/upload?path=smoke/raw.bin", b"\x00\x01raw", raw=True)
    try:
        uploaded = json.loads(uploaded_raw)
    except (ValueError, TypeError):
        uploaded = {}
    check("POST /files/upload raw", status == 200 and uploaded.get("size") == 5, f"{status} {uploaded_raw}")

    status, zipped = call("POST", "/archive/zip", {"src": "smoke", "dest": "smoke.zip"})
    check("POST /archive/zip", status == 200 and zipped.get("files", 0) >= 2, f"{status} {zipped}")

    status, unzipped = call("POST", "/archive/unzip", {"src": "smoke.zip", "dest": "smoke-hasil"})
    check("POST /archive/unzip", status == 200, f"{status} {unzipped}")

    # Terminal PTY persisten
    status, term = call("POST", "/terminal/sessions", {})
    term_id = term.get("id")
    check("POST /terminal/sessions", status == 200 and bool(term_id), f"{status} {term}")
    if term_id:
        call("POST", f"/terminal/sessions/{term_id}/write", {"input": "echo dari-terminal-pty\n"})
        time.sleep(0.6)
        status, out = call("GET", f"/terminal/sessions/{term_id}/read?offset=0")
        check("GET terminal read", status == 200 and "dari-terminal-pty" in out.get("data", ""), f"{status} {str(out)[:300]}")
        status, _ = call("DELETE", f"/terminal/sessions/{term_id}")
        check("DELETE terminal", status == 200, f"status={status}")

    status, procs = call("GET", "/processes")
    check("GET /processes", status == 200 and procs.get("count", 0) > 0, f"{status}")

    # --- Repo sync & runner (hanya bila RUN_REPO_TESTS=1 dan server ---
    # --- dikonfigurasi dengan SYSTEM_REPO_URL ke repo demo)          ---
    if os.environ.get("RUN_REPO_TESTS") == "1":
        status, synced = call("POST", "/repo/sync", {})
        check("POST /repo/sync", status == 200 and synced.get("success") is True, f"{status} {str(synced)[:300]}")

        status, status_repo = call("GET", "/repo/status")
        check("GET /repo/status", status == 200 and status_repo.get("is_git") is True, f"{status} {str(status_repo)[:200]}")

        status, projects = call("GET", "/repo/projects")
        rels = [p.get("relative_path") for p in projects.get("projects", [])]
        check("GET /repo/projects menemukan gateway", "projects/gateway" in rels, f"{rels}")
        check("GET /repo/projects menemukan ssh", "projects/ssh" in rels, f"{rels}")
        check("GET /repo/projects menemukan node-gateway", "projects/node-gateway" in rels, f"{rels}")

        status, gw = call("POST", "/repo/run", {"project": "projects/gateway", "type": "python", "mode": "foreground"})
        check("POST /repo/run gateway python foreground", status == 200 and "gateway-ok" in gw.get("stdout", ""), f"{status} {gw}")

        status, ssh = call("POST", "/repo/run", {"project": "ssh", "mode": "foreground"})
        check("POST /repo/run ssh shell foreground", status == 200 and "ssh-ok" in ssh.get("stdout", ""), f"{status} {ssh}")

        status, node_gw = call("POST", "/repo/run", {"project": "projects/node-gateway", "mode": "foreground"})
        check("POST /repo/run node-gateway foreground", status == 200 and "node-gateway-ok" in node_gw.get("stdout", ""), f"{status} {node_gw}")

        status, sleeper = call("POST", "/repo/run", {"project": "sleeper", "mode": "background"})
        check("POST /repo/run sleeper background", status == 200 and sleeper.get("alive") is True, f"{status} {sleeper}")
        time.sleep(1.5)
        status, logs = call("GET", "/repo/logs?project=sleeper")
        check("GET /repo/logs sleeper", status == 200 and "sleeper-started" in logs.get("content", ""), f"{status} {str(logs)[:300]}")
        status, procs_repo = call("GET", "/repo/processes")
        check("GET /repo/processes ada sleeper", status == 200 and any(p.get("project") == "sleeper" for p in procs_repo.get("processes", [])), f"{status}")
        status, stopped = call("POST", "/repo/stop", {"project": "sleeper"})
        stopped_list = stopped.get("stopped", []) if isinstance(stopped, dict) else []
        check("POST /repo/stop sleeper", status == 200 and stopped_list and stopped_list[0].get("alive") is False, f"{status} {stopped}")

    status, deleted = call("POST", "/files/delete", {"path": "smoke-hasil", "recursive": True})
    check("cleanup smoke-hasil", status == 200, f"{status} {deleted}")

    print(f"\n{PASS} lolos, {FAIL} gagal")
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
