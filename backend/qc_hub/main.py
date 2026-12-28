from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

from .database import Base, engines
from .tenancy import ORG_IDS, DEFAULT_ORG, current_org, normalize_org
from .migrations import run_migrations
from .routers import auth, runs, notifications, admin, sheets, reports, dashboard, qc_report, vswarehouse, consolidated, checklist_tracker, mail, preprocessing, run_pdf, exports
from . import vswarehouse_service
from .seed import seed_default_accounts, sync_seed_display_names, ensure_admin_account, migrate_cmc_logins
from .database import SessionLocal
from .file_naming import rename_existing_consolidated_files

def _init_org(org: str):
    token = current_org.set(org)
    try:
        Base.metadata.create_all(bind=engines[org])
        run_migrations(engines[org])
        seed_default_accounts()
        migrate_cmc_logins()
        sync_seed_display_names()
        ensure_admin_account()

        # Files uploaded before the "_consolidated" naming rule existed get renamed once.
        _db = SessionLocal()
        try:
            for _change in rename_existing_consolidated_files(_db):
                print("Renamed consolidated Excel:", _change)
            # Automatic QC (Fail when a stage failed/mismatched) is re-applied to every run's sheet at startup.
            from . import models as _m
            from .sheet_ingest import sync_run_qc
            from .routers.runs import _saved_validation, recalculate_validation, validation_outdated
            for _run in _db.query(_m.Run).filter(_m.Run.validation_json.isnot(None)).all():
                try:
                    # Results saved by an older version of the validation are recalculated first.
                    if validation_outdated(_run, _saved_validation(_run)) and recalculate_validation(_db, _run):
                        print("Validation recalculated for", _run.run_number)
                    sync_run_qc(_db, _run)
                except Exception as _e:
                    print("QC sync skipped for", _run.run_number, _e)
            _db.commit()
        finally:
            _db.close()
    finally:
        current_org.reset(token)


for _org in ORG_IDS:
    _init_org(_org)

@asynccontextmanager
async def lifespan(_app):
    vswarehouse_service.start()
    try:
        yield
    finally:
        vswarehouse_service.stop()


app = FastAPI(title="Germline Exome QC Hub API", lifespan=lifespan)

@app.middleware("http")
async def select_organization(request, call_next):
    """Scope the whole request to one organization's data, from the X-Org header."""
    org = normalize_org(request.headers.get("x-org")) or DEFAULT_ORG
    token = current_org.set(org)
    try:
        return await call_next(request)
    finally:
        current_org.reset(token)


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(run_pdf.router)
app.include_router(runs.router)
app.include_router(consolidated.router)
app.include_router(consolidated.overview_router)
app.include_router(checklist_tracker.router)
app.include_router(checklist_tracker.overview_router)
app.include_router(notifications.router)
app.include_router(mail.router)
app.include_router(preprocessing.router)
app.include_router(exports.router)
app.include_router(admin.router)
app.include_router(sheets.router)
app.include_router(reports.router)
app.include_router(qc_report.router)
app.include_router(vswarehouse.router)
app.include_router(dashboard.router)

FRONTEND_DIST = Path(__file__).resolve().parent.parent.parent / "frontend" / "qc-hub"  # the built files

# The built files keep the same names from build to build, so the browser must ask before reusing its copy.
REVALIDATE = {"Cache-Control": "no-cache"}

if FRONTEND_DIST.exists():
    @app.get("/{full_path:path}")
    def serve_frontend(full_path: str):
        # An unknown /api/... address must be a real 404. Answering it with the web page and a
        # 200 made a missing endpoint look like a successful (but corrupt) file download.
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not found")
        # Serves the built files (index.html, the JS and CSS next to it). Only files inside dist.
        candidate = (FRONTEND_DIST / full_path).resolve()
        if full_path and candidate.is_file() and FRONTEND_DIST.resolve() in candidate.parents:
            return FileResponse(candidate, headers=REVALIDATE)
        return FileResponse(FRONTEND_DIST / "index.html", headers=REVALIDATE)
