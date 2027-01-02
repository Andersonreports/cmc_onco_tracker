"""Internal VSWarehouse Token Monitor service.

The token monitor's logic (usage CSV parsing, live Google Sheet reading, reconciliation,
PDF report) is the original Node code, kept in backend/qc_hub/vswarehouse. The backend starts it as a
loopback-only child process guarded by a random per-start token, and the routes in
routers/vswarehouse.py are the only way to reach it — after login, and always with the
organization taken from the authenticated session.
"""
import json
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from .config import PKG_DIR

SERVICE_DIR = PKG_DIR / "vswarehouse"
# A pinned VSW_PORT is honored when set; otherwise the service binds a fresh
# loopback port on every start. Nothing external talks to the Node service
# directly — the FastAPI proxy reaches it over 127.0.0.1 with a per-start token —
# so a dynamic port means a stray or orphaned instance from an earlier run (even
# a separate standalone copy of the token monitor) can never block start-up by
# squatting a hard-coded port.
_FIXED_PORT = os.environ.get("VSW_PORT")
_TOKEN = secrets.token_hex(24)
_port: int | None = None
_base_url: str | None = None
_proc: subprocess.Popen | None = None
_log = None
_lock = threading.Lock()
_wanted = False  # True between start() and stop(): a service that died in between is started again
_installing = False
_last_launch = float("-inf")
_install_retry_at = 0.0  # after a failed install, keep showing why for a while before trying again
_RELAUNCH_EVERY = 5  # seconds between restarts, so a service that cannot run is not respawned per request
_problem = "Token monitor service is not running."  # why it is down, shown to the (admin-only) user


def _pick_port() -> int:
    if _FIXED_PORT:
        return int(_FIXED_PORT)
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _find_node() -> str | None:
    """Node.js from VSW_NODE, PATH, or the usual places a service's shorter PATH leaves out (nvm, /usr/local)."""
    pinned = os.environ.get("VSW_NODE")
    if pinned:
        return shutil.which(pinned)
    found = shutil.which("node")
    if found or os.name == "nt":
        return found
    nvm = Path(os.environ.get("NVM_DIR") or Path.home() / ".nvm") / "versions" / "node"

    def version(p: Path):
        return [int(n) if n.isdigit() else 0 for n in p.name.lstrip("v").split(".")]

    dirs = [d / "bin" for d in sorted(nvm.glob("v*"), key=version, reverse=True)]
    dirs += [Path("/usr/local/bin"), Path("/usr/bin"), Path("/opt/homebrew/bin"), Path("/snap/bin")]
    return shutil.which("node", path=os.pathsep.join(map(str, dirs)))


def _set_problem(message: str) -> None:
    global _problem
    _problem = message
    print(f"VSWarehouse: {message}")


def _install_packages(node: str) -> None:
    """Install the service's npm packages, then start it. Runs in its own thread.

    The install happens in a temporary folder and is moved into place when complete, so several
    server workers doing this at once cannot leave a half-written node_modules behind.
    """
    global _installing, _install_retry_at
    _install_retry_at = time.monotonic() + 300
    try:
        path = os.pathsep.join([str(Path(node).parent), os.environ.get("PATH", "")])
        npm = shutil.which("npm", path=path)
        if not npm:
            _set_problem("Token monitor packages are missing and npm was not found on the server. "
                         "Install npm, then run `npm ci` in backend/qc_hub/vswarehouse.")
            return
        with tempfile.TemporaryDirectory(prefix=".install-", dir=SERVICE_DIR, ignore_cleanup_errors=True) as tmp:
            for name in ("package.json", "package-lock.json"):
                shutil.copy(SERVICE_DIR / name, tmp)
            with open(PKG_DIR / "vswarehouse.log", "ab") as log:
                subprocess.run([npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], cwd=tmp,
                               env=dict(os.environ, PATH=path), stdin=subprocess.DEVNULL,
                               stdout=log, stderr=log, timeout=600, check=True)
            try:
                os.rename(Path(tmp) / "node_modules", SERVICE_DIR / "node_modules")
            except OSError:
                if not (SERVICE_DIR / "node_modules").is_dir():  # else another worker finished first
                    raise
        with _lock:
            if _wanted:
                _launch(node)
    except Exception as e:
        _set_problem(f"Token monitor packages could not be installed ({type(e).__name__}). Run `npm ci` in "
                     "backend/qc_hub/vswarehouse on the server; details are in backend/qc_hub/vswarehouse.log.")
    finally:
        _installing = False


def _launch(node: str) -> None:
    global _proc, _log, _port, _base_url, _problem
    _port = _pick_port()
    _base_url = f"http://127.0.0.1:{_port}"
    env = dict(os.environ, VSW_PORT=str(_port), VSW_INTERNAL_TOKEN=_TOKEN)
    env.setdefault("VSW_DATA_DIR", str(SERVICE_DIR / "data"))
    if _log is None:
        _log = open(PKG_DIR / "vswarehouse.log", "ab")
    _proc = subprocess.Popen([node, "server.js"], cwd=SERVICE_DIR, env=env, stdout=_log, stderr=_log)
    _problem = ("Token monitor service stopped unexpectedly; details are in backend/qc_hub/vswarehouse.log "
                "on the server.")
    print(f"VSWarehouse: token monitor starting on 127.0.0.1:{_port}.")


def _ensure_running() -> bool:
    """Start the service if it should be up and is not. Returns whether its process is alive."""
    global _installing, _last_launch
    with _lock:
        if _proc is not None and _proc.poll() is None:
            return True
        if not _wanted or _installing or time.monotonic() - _last_launch < _RELAUNCH_EVERY:
            return False
        _last_launch = time.monotonic()
        node = _find_node()
        if not node:
            _set_problem("Token monitor needs Node.js, which was not found on the server. "
                         "Install Node.js 20 or newer, or set VSW_NODE to its full path.")
            return False
        if not (SERVICE_DIR / "node_modules").is_dir():
            if time.monotonic() < _install_retry_at:
                return False
            _set_problem("Token monitor is being set up on the server. Try again in a minute.")
            _installing = True
            threading.Thread(target=_install_packages, args=(node,), daemon=True).start()
            return False
        _launch(node)
        return True


def start() -> None:
    global _wanted, _last_launch
    _wanted = True
    _last_launch = float("-inf")
    _ensure_running()


def stop() -> None:
    global _proc, _wanted
    with _lock:
        _wanted = False
        if _proc and _proc.poll() is None:
            _proc.terminate()
            try:
                _proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _proc.kill()
        _proc = None


def _unavailable():
    return 503, "application/json", None, json.dumps({"error": _problem}).encode()


def request(method: str, path: str, body: bytes | None = None, content_type: str | None = None):
    """Call the internal service. Returns (status, content_type, content_disposition, bytes)."""
    if not _ensure_running():
        return _unavailable()
    headers = {"x-internal-token": _TOKEN}
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(_base_url + path, data=body, method=method, headers=headers)
    last_err = None
    for _ in range(10):  # the service may still be binding its port just after start-up
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, r.headers.get("Content-Type"), r.headers.get("Content-Disposition"), r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Content-Type"), None, e.read()
        except urllib.error.URLError as e:
            last_err = e
            if _proc is None or _proc.poll() is not None:
                return _unavailable()
            time.sleep(0.5)
    return 503, "application/json", None, json.dumps({"error": f"Token monitor service unavailable: {last_err}"}).encode()
