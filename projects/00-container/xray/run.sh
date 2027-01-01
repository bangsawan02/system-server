#!/usr/bin/env bash
# Project Xray — VLESS + REALITY + Vision (xtls-rprx-vision), default port 443.
#
# Binary dicari di (berurutan): $XRAY_BIN, ./xray/xray, /usr/local/bin/xray,
# PATH, lalu otomatis diunduh dari rilis resmi XTLS/Xray-core ke cache
# toolchain (${TOOLCHAIN_DIR:-/data/toolchains}/xray/<tag>/xray).
# Config + rahasia TIDAK disimpan di folder project ini, melainkan di
# ${XRAY_DATA_DIR:-/data/xray}/ (config.json & client.txt, mode 600).
# Config dibuat otomatis pada run pertama; hapus config.json untuk membuat
# ulang UUID/key baru.
set -eu
# pipefail hanya opsional: didukung bash (host native) dan ash baru
# (container alpine), tapi tidak semua sh — gagal di sini tidak boleh
# menggagalkan start. Script ini selain baris ini kompatibel POSIX sh:
# di alpine dijalankan sebagai `sh run.sh`, di native tetap bash.
(set -o pipefail) 2>/dev/null && set -o pipefail || true

DIR="$(cd "$(dirname "$0")" && pwd)"
log() { printf '[xray] %s\n' "$*" >&2; }

# Unduh file: curl bila tersedia (host native), else python3 urllib
# (container alpine — base image sengaja tanpa curl agar build tidak
# perlu layer apt/apk). Argumen setelah outfile diteruskan ke curl saja
# (mis. header Accept untuk GitHub API); jalur python mengabaikannya.
http_get() { # url outfile [curl-args...]
    local url="$1" out="$2"; shift 2
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --retry 3 "$@" -o "$out" "$url"
    elif command -v python3 >/dev/null 2>&1; then
        python3 - "$url" "$out" <<'PYEOF'
import shutil, sys, urllib.request
url, out = sys.argv[1], sys.argv[2]
req = urllib.request.Request(url, headers={"User-Agent": "xray-downloader"})
try:
    with urllib.request.urlopen(req) as r, open(out, "wb") as f:
        shutil.copyfileobj(r, f)
except Exception as e:
    print(f"unduh gagal ({url}): {e}", file=sys.stderr)
    sys.exit(1)
PYEOF
    else
        log "butuh curl atau python3 untuk mengunduh $url"; return 1
    fi
}

# --- Binary -----------------------------------------------------------------
asset_name() {
    case "$(uname -m)" in
        x86_64|amd64) printf 'Xray-linux-64.zip' ;;
        aarch64|arm64) printf 'Xray-linux-arm64-v8a.zip' ;;
        *) log "arsitektur tidak didukung: $(uname -m)"; return 1 ;;
    esac
}

download_binary() {
    local cache_base=""
    if [ -n "${TOOLCHAIN_DIR:-}" ]; then
        cache_base="$TOOLCHAIN_DIR"
    elif mkdir -p /data/toolchains 2>/dev/null && [ -w /data/toolchains ]; then
        cache_base="/data/toolchains"
    else
        cache_base="$DIR/.cache/toolchains"
    fi
    mkdir -p "$cache_base/xray" || return 1

    local asset tag version="${XRAY_VERSION:-latest}"
    asset="$(asset_name)" || return 1
    if [ "$version" = "latest" ]; then
        local api_json api_dir
        # mktemp busybox (container alpine) menolak template bersufiks
        # seperti ".XXXXXX.json", jadi JSON diletakkan dalam direktori mktemp -d.
        api_dir="$(mktemp -d /tmp/xrayrel.XXXXXX)" || return 1
        api_json="$api_dir/release.json"
        http_get "https://api.github.com/repos/XTLS/Xray-core/releases/latest" "$api_json" \
            -H 'Accept: application/vnd.github+json' || { rm -rf "$api_dir"; return 1; }
        if command -v python3 >/dev/null 2>&1; then
            tag="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("tag_name",""))' "$api_json")"
        elif command -v jq >/dev/null 2>&1; then
            tag="$(jq -r '.tag_name // empty' "$api_json")"
        else
            tag="$(sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' "$api_json" | head -1)"
        fi
        rm -rf "$api_dir"
    else
        tag="$version"
        case "$tag" in v*) ;; *) tag="v$tag" ;; esac
    fi
    [ -n "$tag" ] || { log "gagal menentukan versi Xray terbaru"; return 1; }

    local dest_dir="$cache_base/xray/$tag" dest_bin="$cache_base/xray/$tag/xray"
    if [ -x "$dest_bin" ]; then printf '%s' "$dest_bin"; return 0; fi

    local base_url="https://github.com/XTLS/Xray-core/releases/download/$tag"
    local tmp; tmp="$(mktemp -d /tmp/xraydl.XXXXXX)" || return 1
    log "mengunduh Xray $tag ($asset)..."
    if ! http_get "$base_url/$asset" "$tmp/$asset"; then
        rm -rf "$tmp"; log "gagal mengunduh $asset"; return 1
    fi
    # Verifikasi SHA-256 dari file .dgst resmi bila tersedia.
    if http_get "$base_url/$asset.dgst" "$tmp/$asset.dgst" 2>/dev/null; then
        local expected actual
        expected="$(sed -n 's/^SHA2-256= *//p' "$tmp/$asset.dgst" | tr -d '\r' | head -1)"
        if [ -n "$expected" ]; then
            if command -v sha256sum >/dev/null 2>&1; then
                actual="$(sha256sum "$tmp/$asset" | awk '{print $1}')"
            elif command -v python3 >/dev/null 2>&1; then
                actual="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$tmp/$asset")"
            else
                actual=""
            fi
            if [ -n "$actual" ] && [ "$actual" != "$expected" ]; then
                rm -rf "$tmp"; log "checksum SHA-256 tidak cocok untuk $asset"; return 1
            fi
            log "checksum SHA-256 cocok"
        fi
    fi
    mkdir -p "$tmp/extracted"
    if command -v unzip >/dev/null 2>&1; then
        unzip -q -o "$tmp/$asset" -d "$tmp/extracted" || { rm -rf "$tmp"; return 1; }
    elif command -v python3 >/dev/null 2>&1; then
        python3 -m zipfile -e "$tmp/$asset" "$tmp/extracted" || { rm -rf "$tmp"; return 1; }
    else
        rm -rf "$tmp"; log "butuh unzip atau python3 untuk mengekstrak Xray"; return 1
    fi
    # python3 -m zipfile tidak mempertahankan bit executable — cek -f, chmod setelah copy.
    [ -f "$tmp/extracted/xray" ] || { rm -rf "$tmp"; log "binary xray tidak ditemukan di dalam zip"; return 1; }
    mkdir -p "$dest_dir"
    cp "$tmp/extracted/xray" "$dest_bin" && chmod 0755 "$dest_bin" || { rm -rf "$tmp"; return 1; }
    cp "$tmp/extracted/geoip.dat" "$tmp/extracted/geosite.dat" "$dest_dir/" 2>/dev/null || true
    rm -rf "$tmp"
    log "Xray $tag terinstall di $dest_bin"
    printf '%s' "$dest_bin"
}

find_binary() {
    local cand
    if [ -n "${XRAY_BIN:-}" ] && [ -x "$XRAY_BIN" ]; then printf '%s' "$XRAY_BIN"; return 0; fi
    for cand in "$DIR/xray/xray" "$DIR/xray" "/usr/local/bin/xray"; do
        [ -x "$cand" ] && { printf '%s' "$cand"; return 0; }
    done
    cand="$(command -v xray 2>/dev/null || true)"
    if [ -n "$cand" ] && [ -x "$cand" ]; then printf '%s' "$cand"; return 0; fi
    download_binary
}

BIN="$(find_binary)" || { log "binary xray tidak ditemukan dan gagal diunduh"; exit 1; }
[ -n "$BIN" ] && [ -x "$BIN" ] || { log "binary xray tidak dapat dieksekusi: $BIN"; exit 1; }

# --- Data dir (config + rahasia, di luar folder project) ---------------------
if [ -n "${XRAY_DATA_DIR:-}" ]; then
    DATA_DIR="$XRAY_DATA_DIR"
elif mkdir -p /data/xray 2>/dev/null && [ -w /data/xray ]; then
    DATA_DIR="/data/xray"
else
    DATA_DIR="$DIR/data"
fi
mkdir -p "$DATA_DIR/logs"
CONFIG="$DATA_DIR/config.json"
CLIENT_FILE="$DATA_DIR/client.txt"
umask 077

# --- Generate config pada run pertama ----------------------------------------
if [ ! -f "$CONFIG" ]; then
    LISTEN="${XRAY_LISTEN:-0.0.0.0}"
    PORT="${XRAY_PORT:-443}"
    case "$PORT" in ''|*[!0-9]*) log "XRAY_PORT tidak valid ('$PORT'), memakai 443"; PORT=443;; esac
    if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then log "XRAY_PORT di luar rentang, memakai 443"; PORT=443; fi
    DEST="${XRAY_REALITY_DEST:-www.microsoft.com:443}"
    SNI="${XRAY_REALITY_SERVER_NAME:-${DEST%%:*}}"

    # UUID klien PERMANEN (terpin): deploy baru selalu memakai UUID yang sama
    # supaya link klien stabil lintas install. Install yang config-nya sudah
    # terbuat tetap memakai UUID lama di config.json sampai config itu dihapus.
    # Rotasi UUID = ganti nilai ini + hapus config.json di server tujuan.
    # XRAY_UUID tetap bisa override untuk deploy khusus (sekali jalan).
    UUID="${XRAY_UUID:-a3c8142c-d2bf-4ca3-adc2-5eeab5817770}"

    PRIV="${XRAY_REALITY_PRIVATE_KEY:-}"
    PUB="${XRAY_REALITY_PUBLIC_KEY:-}"
    if [ -z "$PRIV" ] || [ -z "$PUB" ]; then
        KEYS_OUT="$("$BIN" x25519)"
        if [ -z "$PRIV" ]; then PRIV="$(printf '%s\n' "$KEYS_OUT" | sed -n 's/^[Pp]rivate[^:]*: *//p' | head -n 1 | tr -d '\r')"; fi
        if [ -z "$PUB" ]; then PUB="$(printf '%s\n' "$KEYS_OUT" | grep -i 'public' | head -n 1 | sed 's/^[^:]*: *//' | tr -d '\r' || true)"; fi
    fi
    SHORT_ID="${XRAY_REALITY_SHORT_ID:-}"
    if [ -z "$SHORT_ID" ]; then
        SHORT_ID="$(head -c 8 /dev/urandom 2>/dev/null | od -An -tx1 2>/dev/null | tr -d ' \n' || true)"
        [ -n "$SHORT_ID" ] || SHORT_ID="0123456789abcdef"
    fi
    if [ -z "$PRIV" ] || [ -z "$PUB" ] || [ -z "$UUID" ]; then
        log "gagal generate UUID/REALITY key"; exit 1
    fi
    CLIENT_HOST="${XRAY_CLIENT_HOST:-<SERVER_IP_OR_DOMAIN>}"
    log "membuat config baru di $CONFIG (listen $LISTEN:$PORT, VLESS+REALITY+Vision, target $DEST)"

    if command -v python3 >/dev/null 2>&1; then
        GEN_LISTEN="$LISTEN" GEN_PORT="$PORT" GEN_UUID="$UUID" GEN_PRIV="$PRIV" GEN_PUB="$PUB" \
        GEN_SHORT="$SHORT_ID" GEN_DEST="$DEST" GEN_SNI="$SNI" GEN_CLIENT_HOST="$CLIENT_HOST" \
        GEN_ACCESS="$DATA_DIR/logs/access.log" GEN_ERROR="$DATA_DIR/logs/error.log" \
        python3 - "$CONFIG" "$CLIENT_FILE" <<'PYEOF'
import json, os, sys
cfg = {
    "log": {"loglevel": "warning", "access": os.environ["GEN_ACCESS"], "error": os.environ["GEN_ERROR"]},
    "inbounds": [{
        "tag": "vless-reality-in",
        "listen": os.environ["GEN_LISTEN"],
        "port": int(os.environ["GEN_PORT"]),
        "protocol": "vless",
        "settings": {"clients": [{"id": os.environ["GEN_UUID"], "flow": "xtls-rprx-vision"}], "decryption": "none"},
        "streamSettings": {"network": "tcp", "security": "reality",
            "realitySettings": {"show": False, "target": os.environ["GEN_DEST"], "xver": 0,
                                "serverNames": [os.environ["GEN_SNI"]],
                                "privateKey": os.environ["GEN_PRIV"],
                                "shortIds": [os.environ["GEN_SHORT"]]}},
        "sniffing": {"enabled": True, "destOverride": ["http", "tls", "quic"]},
    }],
    "outbounds": [{"tag": "direct", "protocol": "freedom"}],
}
config_path, client_path = sys.argv[1], sys.argv[2]
fd = os.open(config_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(cfg, f, indent=2)
link = ("vless://%s@%s:%s?encryption=none&flow=xtls-rprx-vision&security=reality"
        "&sni=%s&fp=chrome&pbk=%s&sid=%s&type=tcp&headerType=none#Xray-Reality") % (
        os.environ["GEN_UUID"], os.environ["GEN_CLIENT_HOST"], os.environ["GEN_PORT"],
        os.environ["GEN_SNI"], os.environ["GEN_PUB"], os.environ["GEN_SHORT"])
fd = os.open(client_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("URI (ganti host dengan IP/domain server bila belum terisi):\n%s\n\n" % link)
    f.write("UUID: %s\nPublicKey (pbk): %s\nShortId (sid): %s\nSNI: %s\nPort: %s\nFlow: xtls-rprx-vision\n"
            % (os.environ["GEN_UUID"], os.environ["GEN_PUB"], os.environ["GEN_SHORT"],
               os.environ["GEN_SNI"], os.environ["GEN_PORT"]))
PYEOF
    else
        cat > "$CONFIG" <<EOF
{
  "log": {"loglevel": "warning"},
  "inbounds": [{
    "tag": "vless-reality-in",
    "listen": "$LISTEN",
    "port": $PORT,
    "protocol": "vless",
    "settings": {"clients": [{"id": "$UUID", "flow": "xtls-rprx-vision"}], "decryption": "none"},
    "streamSettings": {"network": "tcp", "security": "reality",
      "realitySettings": {"show": false, "target": "$DEST", "xver": 0,
                          "serverNames": ["$SNI"], "privateKey": "$PRIV", "shortIds": ["$SHORT_ID"]}}
  }],
  "outbounds": [{"tag": "direct", "protocol": "freedom"}]
}
EOF
        cat > "$CLIENT_FILE" <<EOF
UUID: $UUID
PublicKey (pbk): $PUB
ShortId (sid): $SHORT_ID
SNI: $SNI
Port: $PORT
Flow: xtls-rprx-vision
URI: vless://$UUID@$CLIENT_HOST:$PORT?encryption=none&flow=xtls-rprx-vision&security=reality&sni=$SNI&fp=chrome&pbk=$PUB&sid=$SHORT_ID&type=tcp&headerType=none#Xray-Reality
EOF
    fi
    chmod 600 "$CONFIG" "$CLIENT_FILE" 2>/dev/null || true
    log "config tersimpan (600). Link klien: $CLIENT_FILE"
else
    log "memakai config yang sudah ada: $CONFIG"
    # Pulihkan client.txt bila terhapus (public key diturunkan dari private key di config).
    if [ ! -f "$CLIENT_FILE" ] && command -v python3 >/dev/null 2>&1; then
        if CLIENT_DERIVED="$("$BIN" x25519 -i "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["inbounds"][0]["streamSettings"]["realitySettings"]["privateKey"])' "$CONFIG" 2>/dev/null)" 2>/dev/null)"; then
            GEN_PUB_DERIVED="$(printf '%s\n' "$CLIENT_DERIVED" | grep -i 'public' | head -n 1 | sed 's/^[^:]*: *//' | tr -d '\r' || true)"
            if [ -n "$GEN_PUB_DERIVED" ]; then
                GEN_PUB="$GEN_PUB_DERIVED" GEN_CONFIG="$CONFIG" GEN_CLIENT_FILE="$CLIENT_FILE" \
                GEN_CLIENT_HOST="${XRAY_CLIENT_HOST:-<SERVER_IP_OR_DOMAIN>}" \
                python3 - <<'PYEOF' || true
import json, os
cfg = json.load(open(os.environ["GEN_CONFIG"]))
ib = cfg["inbounds"][0]
rs = ib["streamSettings"]["realitySettings"]
uuid = ib["settings"]["clients"][0]["id"]
port = ib["port"]
sni = rs["serverNames"][0]
sid = rs["shortIds"][0]
pub = os.environ["GEN_PUB"]
host = os.environ["GEN_CLIENT_HOST"]
link = ("vless://%s@%s:%s?encryption=none&flow=xtls-rprx-vision&security=reality"
        "&sni=%s&fp=chrome&pbk=%s&sid=%s&type=tcp&headerType=none#Xray-Reality") % (uuid, host, port, sni, pub, sid)
fd = os.open(os.environ["GEN_CLIENT_FILE"], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("URI (ganti host dengan IP/domain server bila belum terisi):\n%s\n\n" % link)
    f.write("UUID: %s\nPublicKey (pbk): %s\nShortId (sid): %s\nSNI: %s\nPort: %s\nFlow: xtls-rprx-vision\n"
            % (uuid, pub, sid, sni, port))
PYEOF
                log "client.txt dipulihkan dari config: $CLIENT_FILE"
            fi
        fi
    fi
fi

# Geodata (geoip/geosite) di samping binary, atau instalasi sistem /usr/local/share/xray.
BIN_DIR="$(dirname "$BIN")"
if [ -f "$BIN_DIR/geoip.dat" ]; then
    export XRAY_LOCATION_ASSET="$BIN_DIR"
elif [ -f /usr/local/share/xray/geoip.dat ]; then
    export XRAY_LOCATION_ASSET="/usr/local/share/xray"
fi

"$BIN" run -test -c "$CONFIG" >/dev/null || { log "config TIDAK valid: $CONFIG"; exit 1; }
log "config valid, menjalankan: $BIN run -c $CONFIG"
exec "$BIN" run -c "$CONFIG"
