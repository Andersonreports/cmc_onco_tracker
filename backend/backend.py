
import json
import os
import sys
from pathlib import Path

from fastapi import FastAPI, Cookie, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from auth import router as auth_router, read_session, renew_session_cookie, COOKIE_NAME
from admin_api import router as admin_router
from exome_api import router as exome_tracker_router
from cmc_sample_tracking_api import router as cmc_sample_tracking_router
from metagenomics_api import router as metagenomics_router
import access
import exome_roles
import reports_client
import role_store
import genetics_auth_client

FRONTEND_DIR = Path(__file__).parent.parent / "frontend"
REPO_ROOT = Path(__file__).parent.parent


def _find_coverage_dir() -> Path:
    """Locate the Coverage Checker app. It normally lives in this repo under
    anderson-coverage/; COVERAGE_APP_DIR overrides, and a sibling checkout is
    still accepted so an older side-by-side layout keeps working.
    """
    env = os.getenv("COVERAGE_APP_DIR", "").strip()
    if env:
        return Path(env).expanduser()
    for candidate in (REPO_ROOT / "anderson-coverage",
                      REPO_ROOT.parent / "anderson-coverage"):
        if (candidate / "app.py").is_file():
            return candidate
    return REPO_ROOT / "anderson-coverage"


COVERAGE_DIR = _find_coverage_dir()

app = FastAPI(title="Anderson Trackings")
app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(exome_tracker_router)
app.include_router(cmc_sample_tracking_router)
app.include_router(metagenomics_router)


@app.exception_handler(reports_client.ReportsAPIUnsupported)
async def reports_api_unsupported(request: Request, exc: reports_client.ReportsAPIUnsupported):
    return JSONResponse({"error": str(exc)}, status_code=501)


@app.exception_handler(reports_client.ReportsAPIError)
async def reports_api_error(request: Request, exc: reports_client.ReportsAPIError):
    print(f"[reports] {request.url.path}: {exc}")
    if exc.status is None:
        return JSONResponse({"error": str(exc)}, status_code=503)
    # IT reports failures as {"success": false, "message": "..."}, so their body
    # passed through verbatim reads as a bare status in the tracker. Their own
    # wording is the useful part: lift it into the "error" the frontend shows.
    detail = reports_client.error_message(exc.body)
    if detail:
        return JSONResponse({"error": detail}, status_code=exc.status)
    return Response(exc.body, status_code=exc.status,
                    media_type=exc.content_type or "application/json")


@app.middleware("http")
async def renew_idle_session(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/auth/logout"):
        return response
    sess = read_session(request.cookies.get(COOKIE_NAME))
    if sess:
        renew_session_cookie(response, sess)
    return response


@app.get("/health")
def health(check: str | None = None):
    info = {
        "status": "Anderson Trackings running",
        "role_backend": role_store.backend_name(),
        "role_count": len(role_store.all()),
        "sign_in_service": genetics_auth_client.status(),
        "reports_api": reports_client.status(),
    }
    if check:
        mobile = role_store.normalize_mobile(check)
        mapping = role_store.get(mobile)
        info["check_mobile"] = mobile
        info["check_role"] = mapping["role"] if mapping else None
    return info


def _serve(rel_path: str) -> HTMLResponse:
    return HTMLResponse(
        (FRONTEND_DIR / rel_path).read_text(encoding="utf-8"),
        headers={"Cache-Control": "no-store, no-cache, must-revalidate",
                 "Pragma": "no-cache"},
    )


def _to_login() -> RedirectResponse:
    return RedirectResponse("/login")


def _home_for(sess: dict) -> RedirectResponse:
    # The role carries the landing page, so redirect on it rather than on the
    # grants it expands to.
    return RedirectResponse(access.home_for(sess.get("role") or sess.get("acc")))


def _gate(sess, allowed: bool, page: str):
    if not allowed or access.is_direct_only(sess.get("role")):
        return _home_for(sess)
    return _serve(page)


@app.get("/login", response_class=HTMLResponse)
def login_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if sess:
        return _home_for(sess)
    return _serve("login.html")


@app.get("/", response_class=HTMLResponse)
def landing(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    if not sess["acc"]:
        return _to_login()
    # Every role names its own landing page; only those that land here get the
    # shared one, which keeps a role out of a page listing sections it lacks.
    home = access.home_for(sess.get("role") or sess.get("acc"))
    if home != "/":
        return RedirectResponse(home)
    return _serve("landing.html")


@app.get("/admin", include_in_schema=False)
def admin_slash():
    return RedirectResponse("/admin/")


@app.get("/admin/", response_class=HTMLResponse)
def admin_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.is_admin(sess["acc"]), "admin.html")


@app.get("/cmc", include_in_schema=False)
def cmc_slash():
    return RedirectResponse("/cmc/")


@app.get("/cmc/", response_class=HTMLResponse)
def cmc_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_section(sess["acc"], "cmc"), "cmc.html")


@app.get("/qc-hub", include_in_schema=False)
def qc_hub_slash():
    return RedirectResponse("/qc-hub/")


@app.get("/qc-hub/", response_class=HTMLResponse)
def qc_hub_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_section(sess["acc"], "qc-hub"), "qc-hub.html")


@app.get("/cmc-onco", include_in_schema=False)
def cmc_onco_slash():
    return RedirectResponse("/cmc-onco/")


@app.get("/cmc-onco/", response_class=HTMLResponse)
def cmc_onco_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_tracker(sess["acc"], "cmc-onco"), "cmc-onco.html")


@app.get("/anderson", include_in_schema=False)
def anderson_slash():
    return RedirectResponse("/anderson/")


@app.get("/anderson/", response_class=HTMLResponse)
def anderson_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_section(sess["acc"], "anderson"), "anderson.html")


@app.get("/bioinfo", include_in_schema=False)
def bioinfo_slash():
    return RedirectResponse("/bioinfo/")


@app.get("/bioinfo/", response_class=HTMLResponse)
def bioinfo_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_section(sess["acc"], "bioinfo"), "bioinfo.html")


@app.get("/exome-tracker", include_in_schema=False)
def exome_tracker_slash():
    return RedirectResponse("/exome-tracker/")


@app.get("/exome-tracker/", response_class=HTMLResponse)
def exome_tracker_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    if not access.can_open_tracker(sess["acc"], "exome"):
        return _home_for(sess)

    mobile = sess.get("sub", "")
    mapping = role_store.get(mobile) or {}
    user = {
        "username": (mapping.get("name") or "").strip() or mobile,
        "role": exome_roles.role_for_accesses(sess["acc"], sess.get("role")),
    }
    user["leadUpload"] = exome_roles.lead_may_upload(user["role"], user["username"])
    payload = json.dumps(user).replace("</", "<\\/")

    html = (FRONTEND_DIR / "exome-tracker" / "index.html").read_text(encoding="utf-8")
    html = html.replace(
        "</head>", f"<script>window.TRACKER_USER = {payload};</script>\n</head>", 1)
    return HTMLResponse(
        html,
        headers={"Cache-Control": "no-store, no-cache, must-revalidate",
                 "Pragma": "no-cache"},
    )


@app.get("/clinical-history", include_in_schema=False)
def clinical_history_slash():
    return RedirectResponse("/clinical-history/")


@app.get("/clinical-history/", response_class=HTMLResponse)
def clinical_history_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_tracker(sess["acc"], "clinical-history"), "clinical-history.html")


@app.get("/cmc-sample-tracking", include_in_schema=False)
def cmc_sample_tracking_slash():
    return RedirectResponse("/cmc-sample-tracking/")


@app.get("/cmc-sample-tracking/", response_class=HTMLResponse)
def cmc_sample_tracking_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    if not access.can_open_tracker(sess["acc"], "cmc-sample-tracking"):
        return _home_for(sess)

    html = (FRONTEND_DIR / "cmc-sample-tracking.html").read_text(encoding="utf-8")
    html = html.replace(
        "</head>",
        "<script>window.API_BASE_URL = '/cmc-sample-tracking/api/exec';</script>\n</head>",
        1,
    )
    return HTMLResponse(
        html,
        headers={"Cache-Control": "no-store, no-cache, must-revalidate",
                 "Pragma": "no-cache"},
    )


@app.get("/metagenomics", include_in_schema=False)
def metagenomics_slash():
    return RedirectResponse("/metagenomics/")


@app.get("/metagenomics/", response_class=HTMLResponse)
def metagenomics_page(anderson_session: str | None = Cookie(default=None)):
    sess = read_session(anderson_session)
    if not sess:
        return _to_login()
    return _gate(sess, access.can_open_tracker(sess["acc"], "metagenomics"), "metagenomics/index.html")


# The QC Hub runs inside this app (qc-hub/, mounted at /qc below). Each tracker key here opens one lab's
# Hub or VSWarehouse Monitor: (lab, destination). The tracker session is the only login; the Hub starts
# its own internal session for the person in-process, from the role the tracker already knows.
QC_HUB_ENTRIES = {
    "germline-qc": ("ngs", "hub"),
    "germline-qc-cmc": ("cmc", "hub"),
    "vsw-ngs": ("ngs", "vsw"),
    "vsw-cmc": ("cmc", "vsw"),
}


def _register_qc_hub_entry(key: str, org: str, dest: str) -> None:
    path = access.TRACKERS[key]["path"]

    def slash():
        return RedirectResponse(path)

    def page(anderson_session: str | None = Cookie(default=None)):
        sess = read_session(anderson_session)
        if not sess:
            return _to_login()
        if not access.can_open_tracker(sess["acc"], key):
            return _home_for(sess)
        if qc_hub_signin is None:
            return JSONResponse({"error": f"{access.TRACKERS[key]['label']} is not available on this server."}, status_code=503)
        mapping = role_store.get(sess.get("sub", "")) or {}
        name = (mapping.get("name") or "").strip()
        resp = qc_hub_signin.sign_in(QC_HUB_MOUNT, sess.get("sub", ""), name, sess.get("role", ""), org, dest)
        renew_session_cookie(resp, sess)
        return resp

    app.add_api_route(path.rstrip("/"), slash, methods=["GET"], include_in_schema=False, name=f"{key}_slash")
    app.add_api_route(path, page, methods=["GET"], include_in_schema=False, name=f"{key}_page")


for _key, (_org, _dest) in QC_HUB_ENTRIES.items():
    _register_qc_hub_entry(_key, _org, _dest)


@app.get("/anderson-coverage", include_in_schema=False)
def coverage_slash():
    return RedirectResponse("/anderson-coverage/")


def _mount_coverage_checker() -> None:
    """Mount the Coverage Checker (anderson-coverage/, a Flask/WSGI app) behind
    this app's session gate, its only login. Imported in-process, so it needs no
    second server.
    """
    if str(COVERAGE_DIR) not in sys.path:
        sys.path.insert(0, str(COVERAGE_DIR))
    try:
        from a2wsgi import WSGIMiddleware
        import wsgi as coverage_app
    except Exception as e:
        hint = ("Install anderson-coverage/requirements.txt to enable it."
                if isinstance(e, ImportError) else
                f"Check {COVERAGE_DIR}. Only a missing dependency needs "
                f"requirements.txt; this is something else.")
        print(f"[coverage] not mounted ({type(e).__name__}: {e}). {hint}")
        return

    wsgi = WSGIMiddleware(coverage_app.app)

    async def gated_coverage(scope, receive, send):
        sess = read_session(Request(scope).cookies.get(COOKIE_NAME))
        if not sess:
            await RedirectResponse("/login")(scope, receive, send)
            return
        if not access.can_open_coverage(sess.get("acc")):
            home = access.home_for(sess.get("role") or sess.get("acc"))
            await RedirectResponse(home)(scope, receive, send)
            return
        await wsgi(scope, receive, send)

    app.mount("/anderson-coverage", gated_coverage, name="coverage")
    print("[coverage] mounted at /anderson-coverage")


_mount_coverage_checker()


QC_HUB_MOUNT = "/qc"
QC_HUB_DIR = Path(__file__).parent  # the qc_hub package sits next to this file
qc_hub_signin = None  # set by _mount_qc_hub() when the Hub's dependencies are installed
_qc_hub_vsw = None


def _mount_qc_hub() -> None:
    """Mount the QC Hub (backend/qc_hub/, everything of it in that one folder, plus its built React frontend in frontend/qc-hub/) behind this app's session
    gate. Imported in-process, so it needs no second server, no address and no shared secret. Its data
    (SQLite per lab, uploads) lives in backend/qc_hub/data and data-cmc unless NGS_DATA_DIR / CMC_DATA_DIR
    say otherwise; its own settings (mail, VSWarehouse licence, shared drive) are in backend/.env.
    """
    global qc_hub_signin, _qc_hub_vsw
    if str(QC_HUB_DIR) not in sys.path:
        sys.path.insert(0, str(QC_HUB_DIR))
    try:
        from qc_hub.main import app as hub_app
        from qc_hub import tracker_signin, vswarehouse_service
    except Exception as e:
        hint = ("Install backend/requirements.txt to enable it."
                if isinstance(e, ImportError) else f"Check {QC_HUB_DIR}.")
        print(f"[qc-hub] not mounted ({type(e).__name__}: {e}). {hint}")
        return

    async def gated_qc_hub(scope, receive, send):
        if scope["type"] != "http":
            await hub_app(scope, receive, send)
            return
        sess = read_session(Request(scope).cookies.get(COOKIE_NAME))
        is_api = "/api/" in scope.get("path", "")
        if not sess:
            resp = (JSONResponse({"detail": "Please sign in."}, status_code=401) if is_api
                    else RedirectResponse("/login"))
            await resp(scope, receive, send)
            return
        if not access.can_open_section(sess.get("acc"), "qc-hub"):
            resp = (JSONResponse({"detail": "No access to the QC Hub."}, status_code=403) if is_api
                    else RedirectResponse(access.home_for(sess.get("role") or sess.get("acc"))))
            await resp(scope, receive, send)
            return
        await hub_app(scope, receive, send)

    app.mount(QC_HUB_MOUNT, gated_qc_hub, name="qc-hub")
    qc_hub_signin, _qc_hub_vsw = tracker_signin, vswarehouse_service
    print(f"[qc-hub] mounted at {QC_HUB_MOUNT}")


_mount_qc_hub()


@app.on_event("startup")
def _qc_hub_start_vswarehouse() -> None:
    # A mounted sub-app does not get its own startup, so the Hub's VSWarehouse service starts here.
    if _qc_hub_vsw is not None:
        _qc_hub_vsw.start()


@app.on_event("shutdown")
def _qc_hub_stop_vswarehouse() -> None:
    if _qc_hub_vsw is not None:
        _qc_hub_vsw.stop()


def _start_cmc_sample_tracking_alerts() -> None:
    import cmc_sample_tracking
    try:
        cmc_sample_tracking.schedule_tat_alerts()
    except Exception as e:
        print(f"[cmc-sample-tracking] TAT alert job not started ({type(e).__name__}: {e})")
    try:
        cmc_sample_tracking.schedule_exome_release_sync()
    except Exception as e:
        print(f"[cmc-sample-tracking] exome sync job not started ({type(e).__name__}: {e})")


_start_cmc_sample_tracking_alerts()


class AssetFiles(StaticFiles):
    async def get_response(self, path, scope):
        # frontend/qc-hub/ holds the QC Hub's built screens; they are served only through the gated /qc mount,
        # never as plain static files.
        if path.replace("\\", "/").startswith("qc-hub/") or path in ("", "."):
            from starlette.responses import PlainTextResponse
            return PlainTextResponse("Not found", status_code=404)
        if path.lower().endswith((".html", ".htm")) or path in ("", "."):
            from starlette.responses import PlainTextResponse
            return PlainTextResponse("Not found", status_code=404)
        return await super().get_response(path, scope)


app.mount("/", AssetFiles(directory=FRONTEND_DIR, html=False), name="assets")
