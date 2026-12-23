#!/usr/bin/env python3
"""vast-personal VM helper.

  vast-personal-vm status [--json]     show VM / sync state
  vast-personal-vm sync [--scheduled]  run a restic sync now
  vast-personal-vm serve               HTTP agent: JSON API + status page
"""
import fcntl
import hmac
import html
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse


def _load_conf_files():
    # agent.env holds the token and is root-only; unreadable files are skipped.
    for path in ("/etc/vast-personal/vm.conf", "/etc/vast-personal/agent.env"):
        try:
            with open(path, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        os.environ.setdefault(k.strip(), v.strip())
        except OSError:
            pass


_load_conf_files()
_E = os.environ.get

TOKEN = _E("VAST_PERSONAL_AGENT_TOKEN", "")
PORT = int(_E("VAST_PERSONAL_AGENT_PORT", "47999"))
VM_HOME = _E("VAST_PERSONAL_VM_HOME", "/home/user")
STATE_DIR = _E("VAST_PERSONAL_STATE_DIR", "/var/lib/vast-personal")
STAGE_FILE = _E("VAST_PERSONAL_STAGE_FILE", "/tmp/vast-personal-stage")
ONSTART_LOG = _E("VAST_PERSONAL_ONSTART_LOG", "/tmp/vast-personal-onstart.log")
RESTIC_ENV_FILE = _E("VAST_PERSONAL_RESTIC_ENV", os.path.join(VM_HOME, ".config/restic/env"))
EXCLUDES_FILE = os.path.join(VM_HOME, ".config/restic/excludes")
RESTIC_BIN = (
    _E("VAST_PERSONAL_RESTIC_BIN")
    or shutil.which("restic", path="/usr/local/bin:/usr/bin:/bin")
    or "restic"
)
CACHE_DIR = _E("VAST_PERSONAL_RESTIC_CACHE", "/var/cache/vast-personal-restic")
KEEP_LAST = int(_E("VAST_PERSONAL_KEEP_LAST", "5"))
# Windows are relative to the newest snapshot, so an idle repo never ages out.
KEEP_HOURLY_WITHIN = _E("VAST_PERSONAL_KEEP_HOURLY_WITHIN", "12h")
KEEP_DAILY_WITHIN = _E("VAST_PERSONAL_KEEP_DAILY_WITHIN", "7d")
RETENTION_TEXT = "last %d, hourly for %s, daily for %s" % (KEEP_LAST, KEEP_HOURLY_WITHIN, KEEP_DAILY_WITHIN)
INTERVAL_SEC = int(_E("VAST_PERSONAL_SYNC_INTERVAL", "300"))
PRUNE_EVERY_SEC = int(_E("VAST_PERSONAL_PRUNE_EVERY", "3600"))
TRUST_LOCALHOST = _E("VAST_PERSONAL_TRUST_LOCALHOST", "1") == "1"
BACKUP_TIMEOUT_SEC = 1800
SNAPSHOT_HOST = "vast-vm"
SUNSHINE_PORT = 47989

STATUS_FILE = os.path.join(STATE_DIR, "sync-status.json")
LOCK_FILE = os.path.join(STATE_DIR, "sync.lock")
# Written by onstart once the home dir holds restored (or freshly initialised) state. Syncing
# before that would make an empty home the newest snapshot.
DISK_RESTORED_FLAG = os.path.join(STATE_DIR, "disk-restored")
# Written by onstart once every saved Nix package has been reinstalled on this VM.
NIX_RESTORED_FLAG = os.path.join(STATE_DIR, "nix-restored")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


# ---------------------------------------------------------------- helpers

def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, type(default)) else default
    except (OSError, ValueError):
        return default


def write_json_atomic(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def fmt_bytes(n):
    if not isinstance(n, (int, float)):
        return "?"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(n) < 1024 or unit == "TB":
            return ("%d %s" % (n, unit)) if unit == "B" else ("%.1f %s" % (n, unit))
        n /= 1024.0
    return "?"


def fmt_dur(sec):
    if not isinstance(sec, (int, float)):
        return "?"
    sec = int(max(0, sec))
    if sec < 60:
        return "%ds" % sec
    if sec < 3600:
        return "%dm %ds" % (sec // 60, sec % 60)
    return "%dh %dm" % (sec // 3600, (sec % 3600) // 60)


# ---------------------------------------------------------------- nix

def save_nix_packages():
    """Records the Nix profile in the home dir so the next VM can reinstall it (/nix is not backed up)."""
    manifest = os.path.join(VM_HOME, ".nix-profile", "manifest.json")
    if not os.path.exists(manifest):  # no profile, or links into a lost /nix: keep the last list
        return
    with open(manifest, encoding="utf-8") as f:
        elements = json.load(f)["elements"].values()
    packages = {"%s#%s" % (e["originalUrl"], e["attrPath"]) for e in elements if e.get("originalUrl")}
    state = os.path.join(VM_HOME, ".local", "state", "vast-personal")
    saved = os.path.join(state, "nix-packages.saved")
    # Until the restore has fully succeeded, only add: a missing package must not be forgotten.
    if not os.path.exists(NIX_RESTORED_FLAG) and os.path.exists(saved):
        with open(saved, encoding="utf-8") as f:
            packages.update(f.read().split())
    owner = os.stat(VM_HOME)
    for d in (os.path.join(VM_HOME, ".local"), os.path.join(VM_HOME, ".local", "state"), state):
        if not os.path.isdir(d):
            os.mkdir(d)
            os.chown(d, owner.st_uid, owner.st_gid)
    with open(saved + ".tmp", "w", encoding="utf-8") as f:
        f.write("".join(p + "\n" for p in sorted(packages)))
    os.chown(saved + ".tmp", owner.st_uid, owner.st_gid)
    os.replace(saved + ".tmp", saved)


# ---------------------------------------------------------------- restic

def restic_env():
    env = {k: v for k, v in os.environ.items() if k != "VAST_PERSONAL_AGENT_TOKEN"}
    with open(RESTIC_ENV_FILE, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = shlex.split(line)
            if len(parts) == 1 and "=" in parts[0]:
                k, v = parts[0].split("=", 1)
                env[k] = v
    for required in ("RESTIC_REPOSITORY", "RESTIC_PASSWORD"):
        if not env.get(required):
            raise RuntimeError("%s missing from %s" % (required, RESTIC_ENV_FILE))
    env["RESTIC_CACHE_DIR"] = CACHE_DIR
    env["PATH"] = "/usr/local/bin:" + env.get("PATH", "/usr/bin:/bin")
    return env


def run_restic(args, env, timeout):
    try:
        p = subprocess.run(
            [RESTIC_BIN] + list(args),
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        return -9, "", "restic %s timed out after %ds" % (args[0], timeout)
    except OSError as exc:
        return -1, "", "cannot run restic: %s" % exc


def parse_summary(stdout):
    for line in reversed(stdout.splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if isinstance(msg, dict) and msg.get("message_type") == "summary":
            return msg
    return None


def error_text(stdout, stderr, limit=400):
    lines = []
    for ln in (stderr + "\n" + stdout).splitlines():
        ln = ANSI_RE.sub("", ln).strip()
        if not ln:
            continue
        if ln.startswith("{"):
            try:
                m = json.loads(ln)
            except ValueError:
                m = None
            if isinstance(m, dict):
                if m.get("message_type") not in ("error", "exit_error"):
                    continue
                err = m.get("error") if isinstance(m.get("error"), dict) else {}
                ln = m.get("message") or err.get("message") or ln
        lines.append(ln)
    return (" | ".join(lines[-4:]))[:limit] or "no output"


def describe_run(run):
    if not run:
        return "never"
    if not run.get("ok"):
        return "FAILED (exit %s): %s" % (run.get("exit_code"), run.get("error") or "unknown error")
    parts = ["snapshot %s" % (run.get("snapshot_id") or "?")[:8]]
    if run.get("data_added") is not None:
        parts.append("+" + fmt_bytes(run.get("data_added")))
    if run.get("files_new") is not None:
        parts.append("%s new / %s changed files" % (run.get("files_new"), run.get("files_changed")))
    parts.append("in " + fmt_dur(run.get("duration")))
    text = ", ".join(parts)
    if run.get("warning"):
        text += " (warning: %s)" % run["warning"]
    return text


# ---------------------------------------------------------------- sync

def _acquire_lock(wait):
    os.makedirs(STATE_DIR, exist_ok=True)
    fd = open(LOCK_FILE, "a+")
    deadline = time.time() + BACKUP_TIMEOUT_SEC
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if not wait or time.time() > deadline:
                fd.close()
                return None
            time.sleep(1)


def run_sync(trigger, wait):
    """Backs up the home dir, then applies retention. Serialized across processes by a file lock."""
    if not os.path.exists(DISK_RESTORED_FLAG):
        return {
            "ok": False,
            "skipped": True,
            "exit_code": -2,
            "output": "Refusing to sync before the initial restic restore/init completed "
            "(would make an empty home the newest snapshot).",
        }
    fd = _acquire_lock(wait)
    if fd is None:
        return {"ok": False, "skipped": True, "exit_code": -3, "output": "Sync already in progress."}
    try:
        return _sync_locked(trigger)
    finally:
        fd.close()


def _sync_locked(trigger):
    status = read_json(STATUS_FILE, {})
    started = time.time()
    status["running"] = {"trigger": trigger, "started_at": started, "pid": os.getpid()}
    write_json_atomic(STATUS_FILE, status)

    run = {"trigger": trigger, "started_at": started, "ok": False, "exit_code": -1}
    warnings = []
    try:
        try:
            save_nix_packages()
        except Exception as exc:  # never let this block the backup
            warnings.append("could not save Nix package list: %s" % exc)
        env = restic_env()
        # Only removes stale locks (dead PIDs / >30 min old), e.g. from a VM destroyed mid-backup.
        run_restic(["unlock"], env, 120)
        rc, out, err = run_restic(
            ["backup", "--host", SNAPSHOT_HOST, "--json", "--quiet",
             "--exclude-file", EXCLUDES_FILE, VM_HOME],
            env,
            BACKUP_TIMEOUT_SEC,
        )
        summary = parse_summary(out)
        run["exit_code"] = rc
        if summary:
            run.update(
                snapshot_id=summary.get("snapshot_id"),
                files_new=summary.get("files_new"),
                files_changed=summary.get("files_changed"),
                data_added=summary.get("data_added_packed", summary.get("data_added")),
                total_bytes=summary.get("total_bytes_processed"),
            )
        # Exit 3: snapshot was written but some files could not be read.
        run["ok"] = rc == 0 or (rc == 3 and summary is not None)
        if rc == 3 and run["ok"]:
            warnings.append("some files unreadable: " + error_text(out, err, 200))
        if not run["ok"]:
            run["error"] = error_text(out, err)
        else:
            # Retention only runs after a successful backup, and --keep-last never drops the newest N.
            frc, fout, ferr = run_restic(
                ["forget", "--host", SNAPSHOT_HOST,
                 "--keep-last", str(KEEP_LAST),
                 "--keep-within-hourly", KEEP_HOURLY_WITHIN,
                 "--keep-within-daily", KEEP_DAILY_WITHIN],
                env,
                600,
            )
            if frc != 0:
                warnings.append("forget failed: " + error_text(fout, ferr, 200))
            elif started - float(status.get("last_prune_at") or 0) >= PRUNE_EVERY_SEC:
                prc, pout, perr = run_restic(["prune"], env, BACKUP_TIMEOUT_SEC)
                if prc == 0:
                    status["last_prune_at"] = time.time()
                    status["last_prune_error"] = None
                else:
                    status["last_prune_error"] = error_text(pout, perr, 200)
            src, sout, _ = run_restic(["snapshots", "--host", SNAPSHOT_HOST, "--json"], env, 300)
            if src == 0:
                try:
                    snaps = json.loads(sout) or []
                    snaps.sort(key=lambda s: s.get("time", ""), reverse=True)
                    status["snapshots"] = [
                        {"id": s.get("short_id") or str(s.get("id", ""))[:8], "time": s.get("time")}
                        for s in snaps[:40]
                    ]
                except (ValueError, AttributeError, TypeError):
                    pass
    except Exception as exc:  # noqa: BLE001 - any failure must be recorded, never crash the timer
        run["ok"] = False
        run["error"] = "%s: %s" % (type(exc).__name__, exc)

    if warnings:
        run["warning"] = "; ".join(warnings)
    run["finished_at"] = time.time()
    run["duration"] = run["finished_at"] - started
    status["running"] = None
    status["last_attempt"] = run
    if run["ok"]:
        status["last_success"] = run
        status["consecutive_failures"] = 0
    else:
        status["consecutive_failures"] = int(status.get("consecutive_failures") or 0) + 1
    status["history"] = ([run] + list(status.get("history") or []))[:12]
    write_json_atomic(STATUS_FILE, status)

    text = describe_run(run)
    print("[vast-personal] sync (%s): %s" % (trigger, text), flush=True)
    return {"ok": run["ok"], "exit_code": 0 if run["ok"] else (run["exit_code"] or 1), "output": text}


# ---------------------------------------------------------------- status

def read_stage():
    try:
        with open(STAGE_FILE, encoding="utf-8") as f:
            raw = f.read().strip()
    except OSError:
        return "booting", None
    if raw.startswith("error:"):
        return "error", raw[6:].strip()
    return (raw or "booting"), None


def read_log_tail(max_lines=8):
    try:
        with open(ONSTART_LOG, encoding="utf-8", errors="replace") as f:
            lines = [ANSI_RE.sub("", ln).strip() for ln in f.readlines()[-200:]]
        return [ln[:180] for ln in lines if ln][-max_lines:]
    except OSError:
        return []


def sunshine_listening():
    try:
        with socket.create_connection(("127.0.0.1", SUNSHINE_PORT), timeout=0.5):
            return True
    except OSError:
        return False


def tailscale_info():
    try:
        p = subprocess.run(
            ["tailscale", "status", "--json"], capture_output=True, text=True, timeout=3
        )
        data = json.loads(p.stdout)
        me = data.get("Self") or {}
        ips = me.get("TailscaleIPs") or []
        ip = next((a for a in ips if ":" not in a), ips[0] if ips else None)
        return {"state": data.get("BackendState"), "ip": ip, "online": bool(me.get("Online"))}
    except Exception:  # noqa: BLE001 - tailscale missing / not running
        return None


def disk_info():
    try:
        u = shutil.disk_usage(VM_HOME)
        return {"total": u.total, "used": u.used, "free": u.free}
    except OSError:
        return None


def uptime_sec():
    try:
        with open("/proc/uptime", encoding="utf-8") as f:
            return float(f.read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


def sync_info(now):
    st = read_json(STATUS_FILE, {})
    running = st.get("running")
    if running and not pid_alive(running.get("pid")):
        running = None
    enabled = os.path.exists(DISK_RESTORED_FLAG)
    last = st.get("last_attempt") or None
    last_ok = st.get("last_success") or None
    healthy = bool(
        enabled and last_ok and now - float(last_ok.get("finished_at") or 0) <= 3 * INTERVAL_SEC
    )
    next_at = None
    if enabled and not running:
        base = float((last or {}).get("finished_at") or 0)
        next_at = max(now, base + INTERVAL_SEC) if base else None
    return {
        "enabled": enabled,
        "healthy": healthy,
        "interval_sec": INTERVAL_SEC,
        "keep_last": KEEP_LAST,
        "retention": RETENTION_TEXT,
        "running": running,
        "last_attempt": last,
        "last_success": last_ok,
        "consecutive_failures": int(st.get("consecutive_failures") or 0),
        "snapshots": st.get("snapshots") or [],
        "last_prune_at": st.get("last_prune_at"),
        "last_prune_error": st.get("last_prune_error"),
        "next_at": next_at,
        "history": st.get("history") or [],
    }


def collect_status():
    now = time.time()
    stage, err = read_stage()
    return {
        "stage": stage,
        "error": err,
        "sunshine_ready": sunshine_listening(),
        "restored": os.path.exists(DISK_RESTORED_FLAG),
        "log_tail": read_log_tail(),
        "sync": sync_info(now),
        "tailscale": tailscale_info(),
        "disk": disk_info(),
        "uptime_sec": uptime_sec(),
        "now": now,
    }


def sync_headline(sync, now):
    if not sync["enabled"]:
        return "waiting for initial restore"
    if sync["running"]:
        r = sync["running"]
        return "syncing now (%s, %s)" % (r.get("trigger"), fmt_dur(now - float(r.get("started_at") or now)))
    last, ok = sync["last_attempt"], sync["last_success"]
    if not last:
        return "no sync yet (first in ~%s)" % fmt_dur((sync["next_at"] or now) - now)
    if not last.get("ok"):
        since = ("last ok %s ago" % fmt_dur(now - float(ok["finished_at"]))) if ok else "never succeeded"
        return "FAILING x%d (%s): %s" % (sync["consecutive_failures"], since, last.get("error"))
    return "ok, last %s ago" % fmt_dur(now - float(last.get("finished_at") or now))


def format_status_text(st):
    now = st["now"]
    sync = st["sync"]
    ts = st["tailscale"]
    disk = st["disk"]
    lines = [
        "Stage:      %s%s" % (st["stage"], (" (%s)" % st["error"]) if st["error"] else ""),
        "Sunshine:   %s" % ("listening" if st["sunshine_ready"] else "not listening"),
        "Tailscale:  %s" % (("%s (%s)" % (ts.get("ip") or "-", ts.get("state"))) if ts else "unavailable"),
        "Disk:       %s" % (
            ("%s used / %s" % (fmt_bytes(disk["used"]), fmt_bytes(disk["total"]))) if disk else "?"
        ),
        "Uptime:     %s" % fmt_dur(st["uptime_sec"]),
        "",
        "Sync:       %s" % sync_headline(sync, now),
        "Schedule:   every %s, keeping %s%s" % (
            fmt_dur(sync["interval_sec"]),
            sync["retention"],
            (", next in ~%s" % fmt_dur(sync["next_at"] - now)) if sync["next_at"] else "",
        ),
        "Last OK:    %s" % describe_run(sync["last_success"]),
    ]
    if sync.get("last_prune_error"):
        lines.append("Prune:      FAILED: %s" % sync["last_prune_error"])
    if sync["snapshots"]:
        lines.append("Snapshots:  " + ", ".join(
            "%s (%s)" % (s.get("id"), str(s.get("time") or "")[:19].replace("T", " "))
            for s in sync["snapshots"]
        ))
    return "\n".join(lines)


# ---------------------------------------------------------------- web

PAGE_CSS = """
body{font:14px/1.5 system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;color:#222}
h1{font-size:20px}h2{font-size:16px;margin-top:24px}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:4px 8px;border-bottom:1px solid #eee;vertical-align:top}
.ok{color:#1a7f37;font-weight:600}.bad{color:#cf222e;font-weight:600}.warn{color:#9a6700;font-weight:600}
pre{background:#f6f8fa;padding:8px;overflow-x:auto;font-size:12px}button{font:inherit;padding:4px 12px}
"""


def render_page(st):
    e = html.escape
    now = st["now"]
    sync = st["sync"]
    head = sync_headline(sync, now)
    cls = "ok" if sync["healthy"] and not head.startswith("FAILING") else (
        "bad" if head.startswith("FAILING") else "warn")
    rows = [
        ("Stage", "%s%s" % (e(st["stage"]), (" &mdash; " + e(st["error"])) if st["error"] else "")),
        ("Sunshine", "listening" if st["sunshine_ready"] else "not listening"),
        ("Tailscale", e(("%s (%s)" % (st["tailscale"].get("ip"), st["tailscale"].get("state")))
                        if st["tailscale"] else "unavailable")),
        ("Disk", e(("%s used / %s" % (fmt_bytes(st["disk"]["used"]), fmt_bytes(st["disk"]["total"])))
                   if st["disk"] else "?")),
        ("Uptime", e(fmt_dur(st["uptime_sec"]))),
    ]
    hist = "".join(
        "<tr><td>%s ago</td><td>%s</td><td class='%s'>%s</td></tr>" % (
            e(fmt_dur(now - float(r.get("finished_at") or now))),
            e(str(r.get("trigger"))),
            "ok" if r.get("ok") else "bad",
            e(describe_run(r)),
        )
        for r in sync["history"]
    )
    snaps = "".join(
        "<tr><td><code>%s</code></td><td>%s</td></tr>" % (
            e(str(s.get("id"))), e(str(s.get("time") or "")[:19].replace("T", " ")))
        for s in sync["snapshots"]
    )
    return """<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="15">
<title>vast-personal</title><style>%s</style></head><body>
<h1>vast-personal VM</h1>
<table>%s</table>
<h2>Sync <span class="%s">%s</span></h2>
<p>Every %s, keeping %s.%s</p>
<form method="post" action="/sync"><button %s>Sync now</button></form>
<h2>Recent syncs</h2><table>%s</table>
<h2>Snapshots</h2><table>%s</table>
<h2>Onstart log</h2><pre>%s</pre>
<p style="color:#888">Refreshes every 15s.</p></body></html>""" % (
        PAGE_CSS,
        "".join("<tr><th>%s</th><td>%s</td></tr>" % (k, v) for k, v in rows),
        cls, e(head),
        e(fmt_dur(sync["interval_sec"])), e(sync["retention"]),
        (" Next in ~%s." % e(fmt_dur(sync["next_at"] - now))) if sync["next_at"] else "",
        "disabled" if (sync["running"] or not sync["enabled"]) else "",
        hist or "<tr><td>none yet</td></tr>",
        snaps or "<tr><td>none yet</td></tr>",
        e("\n".join(st["log_tail"])),
    )


class Handler(BaseHTTPRequestHandler):
    server_version = "vast-personal"

    def log_message(self, fmt, *args):
        pass

    def _token_ok(self, candidate):
        return bool(TOKEN) and hmac.compare_digest(
            candidate.encode("utf-8", "replace"), TOKEN.encode("utf-8"))

    def _authorized(self):
        if TRUST_LOCALHOST and self.client_address[0] in ("127.0.0.1", "::1"):
            return True
        auth = self.headers.get("Authorization", "")
        if auth.startswith("Bearer ") and self._token_ok(auth[7:]):
            return True
        try:
            morsel = SimpleCookie(self.headers.get("Cookie", "")).get("vp_token")
        except Exception:  # noqa: BLE001 - malformed cookie header
            morsel = None
        return bool(morsel) and self._token_ok(morsel.value)

    def _send(self, code, body, ctype, extra=None):
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _json(self, code, payload):
        self._send(code, json.dumps(payload), "application/json")

    def _redirect_home(self, extra=None):
        headers = {"Location": "/"}
        headers.update(extra or {})
        self._send(303, "", "text/plain", headers)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/" and "token" in parse_qs(url.query):
            if not self._token_ok(parse_qs(url.query)["token"][0]):
                return self._send(401, "Invalid token.", "text/plain")
            # Swap the URL token for a cookie so it doesn't linger in the address bar.
            return self._redirect_home({
                "Set-Cookie": "vp_token=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000" % TOKEN,
            })
        if not self._authorized():
            if url.path == "/":
                return self._send(401, "Unauthorized: open this page with `vast-personal web`.", "text/plain")
            return self._json(401, {"error": "unauthorized"})
        if url.path == "/status":
            return self._json(200, collect_status())
        if url.path == "/":
            return self._send(200, render_page(collect_status()), "text/html; charset=utf-8")
        return self._json(404, {"error": "not_found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(min(length, 65536))
        if not self._authorized():
            return self._json(401, {"error": "unauthorized"})
        path = urlparse(self.path).path
        if path == "/backup":
            res = run_sync("manual", wait=True)
            code = 200 if res["ok"] else (409 if res.get("skipped") else 500)
            return self._json(code, res)
        if path == "/sync":
            threading.Thread(target=run_sync, args=("web", False), daemon=True).start()
            return self._redirect_home()
        return self._json(404, {"error": "not_found"})


def serve():
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    server.serve_forever()


# ---------------------------------------------------------------- cli

def _sync_via_agent():
    req = urllib.request.Request("http://127.0.0.1:%d/backup" % PORT, data=b"", method="POST")
    try:
        with urllib.request.urlopen(req, timeout=BACKUP_TIMEOUT_SEC + 600) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            return json.loads(exc.read().decode("utf-8"))
        except ValueError:
            return {"ok": False, "output": "agent returned HTTP %d" % exc.code}
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return {"ok": False, "output": "VM agent not reachable on port %d: %s" % (PORT, exc)}


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "status"
    if cmd == "serve":
        serve()
        return 0
    if cmd == "sync":
        scheduled = "--scheduled" in argv
        if os.geteuid() == 0 or os.access(STATE_DIR, os.W_OK):
            res = run_sync("scheduled" if scheduled else "cli", wait=not scheduled)
        else:
            res = _sync_via_agent()
        print(res.get("output", ""))
        # A skipped scheduled run (busy / not restored yet) is not a failure for the timer.
        return 0 if res.get("ok") or (scheduled and res.get("skipped")) else 1
    if cmd == "status":
        st = collect_status()
        print(json.dumps(st, indent=2) if "--json" in argv else format_status_text(st))
        return 0
    print(__doc__.strip())
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
