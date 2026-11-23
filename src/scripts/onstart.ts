import { gzipSync } from "node:zlib";

export interface OnstartOptions {
  hostname: string;
  agentPort: number;
}

/**
 * Generates an idempotent bash onstart script for Vast.ai Ubuntu Desktop VMs.
 *
 * Design notes:
 * - Starts a tiny stdlib Python3 HTTP agent (GET /status, POST /backup) guarded by a Bearer token.
 * - Starts Tailscale early (right after apt) so the local CLI/TUI can poll live boot progress.
 * - Installs Tailscale and Sunshine only if not already present.
 * - Initializes restic on an empty R2 bucket or restores latest snapshot if one exists.
 */
export function buildOnstartInnerScript(opts: OnstartOptions): string {
  const hostname = opts.hostname.replace(/[^a-zA-Z0-9-]/g, "") || "vast-gpu";
  const agentPort = opts.agentPort;

  return `#!/usr/bin/env bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_SUSPEND=1
export NEEDRESTART_MODE=l
# Vast.ai KVM VMs write injected env vars into /etc/environment (PAM format, not bash syntax)
if [ -f /etc/environment ]; then
  while IFS='=' read -r _k _v || [ -n "\$_k" ]; do
    _k="\${_k#export }"
    case "\$_k" in
      ""|*[!A-Za-z0-9_]*|[0-9]*) continue ;;
    esac
    _v="\${_v%\\"}"
    _v="\${_v#\\"}"
    _v="\${_v%'}"
    _v="\${_v#'}"
    export "\$_k=\$_v"
  done < /etc/environment
fi
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:\${PATH:-}"

STAGE_FILE="/tmp/vast-personal-stage"
RESTORED_FLAG="/tmp/vast-personal-restored"
# Survives reboots (unlike /tmp): once the disk holds restored state, a restart must not restore over it
DISK_RESTORED_FLAG="/var/lib/vast-personal/disk-restored"
LOG_FILE="/tmp/vast-personal-onstart.log"
exec > >(tee -a "$LOG_FILE") 2>&1

set_stage() {
  printf '%s\\n' "$1" > "$STAGE_FILE"
  printf '[vast-personal] stage=%s\\n' "$1"
}

on_error() {
  local code=$?
  local line=\${1:-unknown}
  local cmd=\${2:-}
  cmd="\${cmd:0:120}"
  printf 'error:line %s exited with %s (%s)\\n' "$line" "$code" "$cmd" > "$STAGE_FILE"
  printf '[vast-personal] ERROR: line %s exited with %s (%s)\\n' "$line" "$code" "$cmd"
  exit "$code"
}
trap 'on_error $LINENO "$BASH_COMMAND"' ERR

write_env_kv() {
  local _ek="$1" _ev="$2" _sq="'"
  _ev="\${_ev//\$_sq/\$_sq\\\\\$_sq\$_sq}"
  printf "%s='%s'\\n" "$_ek" "$_ev"
}

rm -f "$RESTORED_FLAG"
set_stage "apt"

# Detect desktop user, primary group, and home directory dynamically
VM_USER="user"
if ! id -u "$VM_USER" >/dev/null 2>&1; then
  VM_USER=$(awk -F: '$3 >= 1000 && $3 < 65000 && index($6, "/home/") == 1 {print $1; exit}' /etc/passwd)
  VM_USER="\${VM_USER:-root}"
fi
VM_GROUP=$(id -gn "$VM_USER")
VM_HOME=$(getent passwd "$VM_USER" | cut -d: -f6)
VM_HOME="\${VM_HOME:-/home/$VM_USER}"
printf '[vast-personal] user=%s group=%s home=%s\\n' "$VM_USER" "$VM_GROUP" "$VM_HOME"

# 1. Start tiny transport-agnostic HTTP agent (GET /status, POST /backup)
cat <<'PYEOF' > /usr/local/bin/vast-personal-agent.py
#!/usr/bin/env python3
import hmac, json, os, re, socket, subprocess, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ANSI_RE = re.compile(r"\\x1b\\[[0-9;?]*[A-Za-z]")

TOKEN = os.environ.get("VAST_PERSONAL_AGENT_TOKEN", "")
PORT = int(os.environ.get("VAST_PERSONAL_AGENT_PORT", "${agentPort}"))
VM_USER = os.environ.get("VAST_PERSONAL_VM_USER", "user")
VM_HOME = os.environ.get("VAST_PERSONAL_VM_HOME", "/home/user")
STAGE_FILE = "/tmp/vast-personal-stage"
RESTORED_FLAG = "/tmp/vast-personal-restored"
BACKUP_LOCK = threading.Lock()

def sunshine_listening():
    try:
        with socket.create_connection(("127.0.0.1", 47989), timeout=0.5):
            return True
    except OSError:
        return False

def read_stage():
    try:
        raw = open(STAGE_FILE, "r", encoding="utf-8").read().strip()
    except OSError:
        return "booting", None
    if raw.startswith("error:"):
        return "error", raw[6:].strip()
    return (raw or "booting"), None

def read_log_tail(max_lines=8):
    try:
        with open("/tmp/vast-personal-onstart.log", "r", encoding="utf-8", errors="replace") as f:
            lines = [ANSI_RE.sub("", ln).strip() for ln in f.readlines()]
            lines = [ln for ln in lines if ln]
        return [ln[:180] for ln in lines[-max_lines:]]
    except OSError:
        return []

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _authorized(self):
        auth = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        return bool(TOKEN) and hmac.compare_digest(auth, expected)

    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        if self.path == "/status":
            stage, err = read_stage()
            return self._send(200, {
                "stage": stage,
                "error": err,
                "sunshine_ready": sunshine_listening(),
                "restored": os.path.exists(RESTORED_FLAG),
                "log_tail": read_log_tail(),
            })
        return self._send(404, {"error": "not_found"})

    def do_POST(self):
        if not self._authorized():
            return self._send(401, {"error": "unauthorized"})
        if self.path != "/backup":
            return self._send(404, {"error": "not_found"})
        if not os.path.exists(RESTORED_FLAG):
            return self._send(409, {
                "ok": False,
                "exit_code": -2,
                "output": "Refusing to backup before initial restic restore/init completed (prevents overwriting snapshots with empty home).",
            })
        if not BACKUP_LOCK.acquire(blocking=False):
            return self._send(409, {"ok": False, "exit_code": -3, "output": "Backup already in progress."})
        try:
            cmd = (
                f'export PATH="/usr/local/bin:$PATH"; '
                f"set -a; . {VM_HOME}/.config/restic/env; set +a; "
                f"restic unlock >/dev/null 2>&1 || true; "
                f"restic backup --host vast-vm "
                f"--exclude-file {VM_HOME}/.config/restic/excludes {VM_HOME}"
            )
            proc = subprocess.run(
                ["su", "-", VM_USER, "-c", cmd],
                capture_output=True,
                text=True,
                timeout=1800,
            )
            output = (proc.stdout + "\\n" + proc.stderr).strip()
            if proc.returncode in (0, 3):
                return self._send(200, {"ok": True, "exit_code": 0, "output": output})
            return self._send(500, {"ok": False, "exit_code": proc.returncode, "output": output})
        except Exception as exc:
            return self._send(500, {"ok": False, "exit_code": -1, "output": str(exc)})
        finally:
            BACKUP_LOCK.release()

if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
PYEOF
chmod 700 /usr/local/bin/vast-personal-agent.py
pkill -f /usr/local/bin/vast-personal-agent.py || true
VAST_PERSONAL_AGENT_PORT="${agentPort}" VAST_PERSONAL_AGENT_TOKEN="\${VAST_PERSONAL_AGENT_TOKEN:-}" VAST_PERSONAL_VM_USER="$VM_USER" VAST_PERSONAL_VM_HOME="$VM_HOME" nohup python3 /usr/local/bin/vast-personal-agent.py </dev/null >/tmp/vast-personal-agent.log 2>&1 &

# 2. Ensure base tools (only run apt-get if something is actually missing)
MISSING_PKGS=""
command -v curl >/dev/null 2>&1 || MISSING_PKGS="$MISSING_PKGS curl"
command -v git >/dev/null 2>&1 || MISSING_PKGS="$MISSING_PKGS git"
command -v bunzip2 >/dev/null 2>&1 || MISSING_PKGS="$MISSING_PKGS bzip2"
command -v xz >/dev/null 2>&1 || MISSING_PKGS="$MISSING_PKGS xz-utils"
command -v jq >/dev/null 2>&1 || MISSING_PKGS="$MISSING_PKGS jq"
[ -d /etc/ssl/certs ] || MISSING_PKGS="$MISSING_PKGS ca-certificates"
if [ -n "$MISSING_PKGS" ]; then
  apt-get -o DPkg::Lock::Timeout=120 update -qq
  # shellcheck disable=SC2086
  apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends $MISSING_PKGS
fi

# 3. Tailscale early startup (bring agent online over Tailscale ASAP before any large downloads)
if [ -n "\${TS_AUTHKEY:-}" ]; then
  set_stage "tailscale"
  if ! command -v tailscale >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --max-time 120 --retry 2 --retry-delay 3 https://tailscale.com/install.sh | sh
  fi
  if ! pgrep -x tailscaled >/dev/null 2>&1; then
    systemctl start tailscaled 2>/dev/null || (nohup tailscaled --state=/var/lib/tailscale/tailscaled.state </dev/null >/tmp/tailscaled.log 2>&1 & sleep 2)
  fi
  TS_ERR=$(timeout 45 tailscale up --authkey="$TS_AUTHKEY" --hostname="${hostname}" --accept-routes=false 2>&1) || {
    printf '%s\\n' "$TS_ERR"
    TS_ONE_LINE=$(printf '%s' "$TS_ERR" | tr '\\n' ' ' | cut -c1-200)
    printf 'error:tailscale up failed: %s\\n' "$TS_ONE_LINE" > "$STAGE_FILE"
    printf '[vast-personal] ERROR: tailscale up failed: %s\\n' "$TS_ONE_LINE"
    exit 1
  }
fi

# 4. Modern restic (Ubuntu 22.04 apt ships 0.12.1 which lacks R2 fixes & exit code 10)
set_stage "restic_init"
if ! command -v restic >/dev/null 2>&1 || restic version 2>/dev/null | grep -Eq 'restic 0\\.(1[0-6]|[0-9])\\.'; then
  if curl -fsSL --connect-timeout 15 --max-time 90 --retry 2 --retry-delay 3 "https://github.com/restic/restic/releases/download/v0.17.3/restic_0.17.3_linux_amd64.bz2" | bunzip2 > /usr/local/bin/restic.tmp; then
    chmod 755 /usr/local/bin/restic.tmp
    mv /usr/local/bin/restic.tmp /usr/local/bin/restic
  else
    rm -f /usr/local/bin/restic.tmp
    apt-get -o DPkg::Lock::Timeout=120 update -qq
    apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends restic
  fi
fi

# 5. Independent restic setup & restore
case "\${RESTIC_REPOSITORY:-}" in
  http://*|https://*) RESTIC_REPOSITORY="s3:\${RESTIC_REPOSITORY}" ;;
esac
install -d -o "$VM_USER" -g "$VM_GROUP" -m 700 "$VM_HOME/.config/restic"
{
  write_env_kv "AWS_ACCESS_KEY_ID" "\${AWS_ACCESS_KEY_ID:-}"
  write_env_kv "AWS_SECRET_ACCESS_KEY" "\${AWS_SECRET_ACCESS_KEY:-}"
  write_env_kv "AWS_DEFAULT_REGION" "us-east-1"
  write_env_kv "RESTIC_REPOSITORY" "\${RESTIC_REPOSITORY:-}"
  write_env_kv "RESTIC_PASSWORD" "\${RESTIC_PASSWORD:-}"
} > "$VM_HOME/.config/restic/env"
chown "$VM_USER:$VM_GROUP" "$VM_HOME/.config/restic/env"
chmod 600 "$VM_HOME/.config/restic/env"

cat <<EXCEOF > "$VM_HOME/.config/restic/excludes"
$VM_HOME/.cache
$VM_HOME/.nv
$VM_HOME/.config/restic
$VM_HOME/.Xauthority
$VM_HOME/.ICEauthority
$VM_HOME/.dbus
$VM_HOME/.local/share/Trash
$VM_HOME/.local/share/Steam/steamapps/common
$VM_HOME/Games
EXCEOF
chown "$VM_USER:$VM_GROUP" "$VM_HOME" "$VM_HOME/.config" 2>/dev/null || true
chown -R "$VM_USER:$VM_GROUP" "$VM_HOME/.config/restic"

CAT_RC=0
CAT_OUT=""
if [ -f "$DISK_RESTORED_FLAG" ]; then
  printf '[vast-personal] disk already restored on a previous boot — skipping restic restore\\n'
else
CAT_OUT=$(su - "$VM_USER" -c 'export PATH="/usr/local/bin:$PATH"; set -a; . ~/.config/restic/env; set +a; restic cat config' 2>&1) || CAT_RC=$?

if [ "$CAT_RC" -ne 0 ] && printf '%s' "$CAT_OUT" | grep -qiE 'Access Denied|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|403|Forbidden'; then
  CAT_ONE_LINE=$(printf '%s' "$CAT_OUT" | tr '\\n' ' ' | cut -c1-200)
  printf 'error:R2/S3 access denied — check AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, bucket name, and Object Read & Write permissions (%s)\\n' "$CAT_ONE_LINE" > "$STAGE_FILE"
  printf '[vast-personal] ERROR: R2/S3 access denied (%s)\\n' "$CAT_ONE_LINE"
  exit "$CAT_RC"
elif [ "$CAT_RC" -eq 10 ] || { [ "$CAT_RC" -ne 0 ] && printf '%s' "$CAT_OUT" | grep -qiE 'Is there a repository|config file.*does not exist|The specified key does not exist|no such key'; }; then
  # Repo does not exist yet on empty R2 bucket
  INIT_RC=0
  INIT_OUT=$(su - "$VM_USER" -c 'export PATH="/usr/local/bin:$PATH"; set -a; . ~/.config/restic/env; set +a; restic init' 2>&1) || INIT_RC=$?
  printf '%s\\n' "$INIT_OUT"
  if [ "$INIT_RC" -ne 0 ]; then
    INIT_ONE_LINE=$(printf '%s' "$INIT_OUT" | tr '\\n' ' ' | cut -c1-200)
    printf 'error:restic init failed (exit %s): %s\\n' "$INIT_RC" "$INIT_ONE_LINE" > "$STAGE_FILE"
    printf '[vast-personal] ERROR: restic init failed (exit %s): %s\\n' "$INIT_RC" "$INIT_ONE_LINE"
    exit "$INIT_RC"
  fi
elif [ "$CAT_RC" -eq 0 ]; then
  su - "$VM_USER" -c 'export PATH="/usr/local/bin:$PATH"; set -a; . ~/.config/restic/env; set +a; restic unlock >/dev/null 2>&1 || true'
  SNAPSHOTS_JSON=$(su - "$VM_USER" -c 'export PATH="/usr/local/bin:$PATH"; set -a; . ~/.config/restic/env; set +a; restic snapshots --host vast-vm --json')
  SNAP_COUNT=$(printf '%s' "$SNAPSHOTS_JSON" | jq 'length')
  if [ "$SNAP_COUNT" -gt 0 ]; then
    set_stage "restic_restore"
    SDDM_MANAGED=0
    if systemctl is-active --quiet sddm 2>/dev/null || systemctl is-enabled --quiet sddm 2>/dev/null; then
      SDDM_MANAGED=1
      systemctl stop sddm 2>/dev/null || true
      pkill -u "$VM_USER" -x plasmashell 2>/dev/null || true
      sleep 1
      rm -f "$VM_HOME/.Xauthority" /tmp/xauth_* 2>/dev/null || true
    fi
    RESTORE_RC=0
    RESTORE_OUT=$(su - "$VM_USER" -c 'export PATH="/usr/local/bin:$PATH"; set -a; . ~/.config/restic/env; set +a; restic restore latest --host vast-vm --target /' 2>&1) || RESTORE_RC=$?
    printf '%s\\n' "$RESTORE_OUT"
    if [ "$RESTORE_RC" -ne 0 ]; then
      [ "$SDDM_MANAGED" -eq 1 ] && systemctl start sddm 2>/dev/null || true
      RESTORE_ONE_LINE=$(printf '%s' "$RESTORE_OUT" | tr '\\n' ' ' | cut -c1-200)
      printf 'error:restic restore failed (exit %s): %s\\n' "$RESTORE_RC" "$RESTORE_ONE_LINE" > "$STAGE_FILE"
      printf '[vast-personal] ERROR: restic restore failed (exit %s): %s\\n' "$RESTORE_RC" "$RESTORE_ONE_LINE"
      exit "$RESTORE_RC"
    fi
  fi
else
  CAT_ONE_LINE=$(printf '%s' "$CAT_OUT" | tr '\\n' ' ' | cut -c1-200)
  printf 'error:restic repo check failed (exit %s): %s\\n' "$CAT_RC" "$CAT_ONE_LINE" > "$STAGE_FILE"
  printf '[vast-personal] ERROR: restic repo check failed (exit %s): %s\\n' "$CAT_RC" "$CAT_ONE_LINE"
  exit "$CAT_RC"
fi
install -d -m 755 "$(dirname "$DISK_RESTORED_FLAG")"
touch "$DISK_RESTORED_FLAG"
fi

touch "$RESTORED_FLAG"

# 6. Nix install & package sync
set_stage "nix_sync"
if ! command -v nix >/dev/null 2>&1 && [ ! -x /nix/var/nix/profiles/default/bin/nix ]; then
  curl --proto '=https' --tlsv1.2 -sSfL --connect-timeout 15 --max-time 120 --retry 2 --retry-delay 3 https://install.determinate.systems/nix | sh -s -- install linux --no-confirm
fi
if [ -f "$VM_HOME/nix-packages.txt" ]; then
  su - "$VM_USER" -c '
    [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ] && . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh
    PKGS=$(grep -Ev "^[[:space:]]*(#|$)" ~/nix-packages.txt || true)
    if [ -n "$PKGS" ]; then
      printf "%s\\n" "$PKGS" | xargs -r nix profile install
    fi
  '
fi

# Start display manager after restore + nix sync so KDE Plasma loads restored ~/.config cleanly
if [ "\${SDDM_MANAGED:-0}" -eq 1 ]; then
  systemctl start sddm 2>/dev/null || true
fi

# 7. Sunshine startup (only install if missing; resolves latest SunshineStream release tag via redirect)
set_stage "sunshine"
if ! command -v sunshine >/dev/null 2>&1; then
  UBU_VER=$(. /etc/os-release 2>/dev/null && printf '%s' "\${VERSION_ID:-22.04}" || echo "22.04")
  SUN_TAG=$(curl -fsSLI --connect-timeout 15 --max-time 30 -o /dev/null -w '%{url_effective}' "https://github.com/SunshineStream/Sunshine/releases/latest" | sed 's|.*/tag/||' || true)
  SUN_VER="\${SUN_TAG#v}"
  SUN_DL_OK=0
  if [ -n "$SUN_VER" ]; then
    for _try_ver in "$UBU_VER" "22.04"; do
      if curl -fsSL --connect-timeout 15 --max-time 120 --retry 2 --retry-delay 3 -o /tmp/sunshine.deb "https://github.com/SunshineStream/Sunshine/releases/download/\${SUN_TAG}/sunshine_\${SUN_VER}-1+ubuntu\${_try_ver}_amd64.deb"; then
        SUN_DL_OK=1
        break
      fi
    done
  fi
  if [ "$SUN_DL_OK" -ne 1 ]; then
    SUN_API_URL=$(curl -fsSL --connect-timeout 15 --max-time 30 "https://api.github.com/repos/SunshineStream/Sunshine/releases/latest" | jq -r --arg v "ubuntu\${UBU_VER}" '(.assets[] | select(.name | test($v + ".*amd64\\.deb$")) | .browser_download_url), (.assets[] | select(.name | test("ubuntu22\\.04.*amd64\\.deb$")) | .browser_download_url)' | head -n 1 || true)
    if [ -n "$SUN_API_URL" ]; then
      curl -fsSL --connect-timeout 15 --max-time 120 --retry 2 --retry-delay 3 -o /tmp/sunshine.deb "$SUN_API_URL"
      SUN_DL_OK=1
    fi
  fi
  if [ "$SUN_DL_OK" -ne 1 ]; then
    printf 'error:failed to download Sunshine .deb for Ubuntu %s\\n' "$UBU_VER" > "$STAGE_FILE"
    printf '[vast-personal] ERROR: failed to download Sunshine .deb for Ubuntu %s\\n' "$UBU_VER"
    exit 1
  fi
  apt-get -o DPkg::Lock::Timeout=120 update -qq
  apt-get -o DPkg::Lock::Timeout=120 install -y /tmp/sunshine.deb
  rm -f /tmp/sunshine.deb
fi

if ! pgrep -x sunshine >/dev/null 2>&1; then
  X_DISP=":0"
  X_AUTH=""
  for _w in $(seq 1 25); do
    _found_x=0
    for _xsock in /tmp/.X11-unix/X*; do
      if [ -S "\$_xsock" ]; then
        X_DISP=":\${_xsock##*/X}"
        _found_x=1
        break
      fi
    done
    X_AUTH=""
    for _xa in "$VM_HOME/.Xauthority" /run/user/*/gdm/Xauthority /run/user/*/xauth_* /tmp/xauth_*; do
      if [ -r "\$_xa" ]; then
        X_AUTH="\$_xa"
        break
      fi
    done
    [ "$_found_x" -eq 1 ] && [ -n "$X_AUTH" ] && break
    sleep 1
  done
  VM_UID=$(id -u "$VM_USER")
  # Wait briefly for KDE session to settle, then apply saved kscreen resolution (default 1920x1080)
  for _p in $(seq 1 5); do
    pgrep -u "$VM_USER" -x plasmashell >/dev/null 2>&1 && break
    sleep 1
  done
  read -r DISP_W DISP_H DISP_HZ < <(python3 - "$VM_HOME/.local/share/kscreen" <<'KSCEOF' || echo "1920 1080 60"
import glob, json, os, sys
kdir = sys.argv[1]
w, h, hz = 1920, 1080, 60
if os.path.isdir(kdir):
    files = [f for f in glob.glob(os.path.join(kdir, "*")) if os.path.isfile(f)]
    files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
    for fp in files:
        try:
            data = json.load(open(fp, "r", encoding="utf-8"))
        except Exception:
            continue
        entries = data if isinstance(data, list) else [data] if isinstance(data, dict) else []
        for e in entries:
            if not isinstance(e, dict) or e.get("enabled") is False:
                continue
            mode = e.get("mode") if isinstance(e.get("mode"), dict) else {}
            sz = mode.get("size") if isinstance(mode.get("size"), dict) else {}
            mw, mh = sz.get("width"), sz.get("height")
            if isinstance(mw, (int, float)) and isinstance(mh, (int, float)) and mw >= 640 and mh >= 480:
                w, h = int(mw), int(mh)
                r = mode.get("refresh")
                if isinstance(r, (int, float)) and 24 <= r <= 360:
                    hz = int(round(r))
                print(w, h, hz)
                sys.exit(0)
print(w, h, hz)
KSCEOF
  )
  printf '[vast-personal] applying display mode %sx%s@%sHz on DISPLAY=%s\\n' "$DISP_W" "$DISP_H" "$DISP_HZ" "$X_DISP"
  cat <<'DISPEOF' > /tmp/vast-personal-display.sh
W="$1"; H="$2"; HZ="$3"
OUT=$(xrandr --query 2>/dev/null | awk '/ connected/{print $1; exit}')
[ -z "$OUT" ] && exit 0
MODE="\${W}x\${H}"
if command -v kscreen-doctor >/dev/null 2>&1; then
  kscreen-doctor "output.\${OUT}.mode.\${MODE}@\${HZ}" 2>/dev/null && exit 0
fi
if xrandr --output "$OUT" --mode "$MODE" --rate "$HZ" 2>/dev/null || xrandr --output "$OUT" --mode "$MODE" 2>/dev/null; then
  exit 0
fi
if command -v cvt >/dev/null 2>&1; then
  ML=$(cvt "$W" "$H" "$HZ" 2>/dev/null | awk '/Modeline/{sub(/^.*Modeline /,""); print}')
  if [ -n "$ML" ]; then
    MNAME=$(printf '%s' "$ML" | awk '{print $1}')
    eval "xrandr --newmode $ML" 2>/dev/null || true
    eval "xrandr --addmode \"$OUT\" $MNAME" 2>/dev/null || true
    eval "xrandr --output \"$OUT\" --mode $MNAME" 2>/dev/null || true
  fi
fi
DISPEOF
  chmod 755 /tmp/vast-personal-display.sh
  su - "$VM_USER" -c "DISPLAY='$X_DISP' XDG_RUNTIME_DIR='/run/user/$VM_UID' \${X_AUTH:+XAUTHORITY='$X_AUTH'} bash /tmp/vast-personal-display.sh '$DISP_W' '$DISP_H' '$DISP_HZ'" || true
  rm -f /tmp/vast-personal-display.sh
  printf '[vast-personal] starting sunshine on DISPLAY=%s XAUTHORITY=%s XDG_RUNTIME_DIR=/run/user/%s\\n' "$X_DISP" "\${X_AUTH:-none}" "$VM_UID"
  su - "$VM_USER" -c "DISPLAY='$X_DISP' XDG_RUNTIME_DIR='/run/user/$VM_UID' \${X_AUTH:+XAUTHORITY='$X_AUTH'} nohup sunshine </dev/null >/tmp/sunshine.log 2>&1 &"
fi

SUNSHINE_OK=0
for _ in $(seq 1 45); do
  if python3 -c "import socket; socket.create_connection(('127.0.0.1', 47989), 0.5).close()" 2>/dev/null; then
    SUNSHINE_OK=1
    break
  fi
  sleep 1
done

if [ "$SUNSHINE_OK" -ne 1 ]; then
  SUN_TAIL=$(tail -n 5 /tmp/sunshine.log 2>/dev/null | tr '\\n' ' ' | cut -c1-200 || true)
  printf 'error:Sunshine did not open port 47989 after 45s (%s)\\n' "\${SUN_TAIL:-empty /tmp/sunshine.log}" > "$STAGE_FILE"
  printf '[vast-personal] ERROR: Sunshine did not open port 47989 after 45s (%s)\\n' "\${SUN_TAIL:-empty /tmp/sunshine.log}"
  exit 1
fi

set_stage "ready"
`;
}

/**
 * Two-line gzip+base64 wrapper starting with mandatory `#!/bin/bash` (required by Vast.ai KVM VMs).
 * Keeps payload well under Vast.ai's 16 KB onstart limit (~4.5 KB vs ~15 KB raw).
 */
export function buildOnstartScript(opts: OnstartOptions): string {
  const inner = buildOnstartInnerScript(opts);
  const gzB64 = gzipSync(Buffer.from(inner, "utf8"), { level: 9 }).toString("base64");
  return `#!/bin/bash\nprintf '%s' '${gzB64}' | base64 -d | gunzip > /usr/local/bin/vast-personal-onstart.sh && chmod 700 /usr/local/bin/vast-personal-onstart.sh && exec bash /usr/local/bin/vast-personal-onstart.sh\n`;
}
