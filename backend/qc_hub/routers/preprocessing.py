"""Saved pre-processing files, kept per run and per workflow in the organization's upload
folder: uploads/preprocessing/<run>/<workflow>/<file>. Saving a file with the same name
replaces it, so the saved copy is always the latest edited version."""
import io
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import List

import openpyxl
from fastapi import APIRouter, Depends, File, HTTPException, Response, UploadFile, status
from fastapi.responses import FileResponse
from openpyxl.styles import Font, PatternFill
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from .. import config, models, run_summary
from ..database import get_db
from ..deps import get_current_user
from ..shared_export import save_export  # every exported file is also kept on the shared drive
from .qc_report import build_preprocessing_pdf

router = APIRouter(prefix="/api/preprocessing", tags=["preprocessing"])

MAX_BYTES = 50 * 1024 * 1024
# run-summary is the Pre-processing stage (the sequencer's demultiplex summary); the other two
# back the Index / MD5 steps inside Build QC info.
RUN_SUMMARY = "run-summary"
REASON_ROLES = ("primary_team", "primary_head", "bioinfo_head")  # may type a "Reason for fail"
WORKFLOWS = {"wetlab-input", "md5-verification", RUN_SUMMARY}
_RUN = re.compile(r"^[\w][\w.\- ]{0,63}$")


def _dir(run: str, workflow: str, create: bool = False) -> Path:
    if workflow not in WORKFLOWS:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown pre-processing workflow")
    if not _RUN.match(run) or ".." in run:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid run number")
    d = config.uploads_dir() / "preprocessing" / run / workflow
    if create:
        d.mkdir(parents=True, exist_ok=True)
    return d


def _safe_name(name: str) -> str:
    n = re.sub(r"[^\w.\- ]", "_", Path(name or "").name).strip(" .")
    if not n:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid file name")
    return n[:150]


def _info(p: Path) -> dict:
    st = p.stat()
    return {"name": p.name, "size": st.st_size, "saved_at": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat()}


class _Sheet(BaseModel):
    name: str = "Sheet1"
    rows: List[List[str]]


class XlsxBody(BaseModel):
    sheets: List[_Sheet]


MAX_CELLS = 2_000_000
STATUS_COLUMNS = {"md5status", "indexstatus", "qcstatus"}
GOOD = {"OK", "PASS"}
_OK = (PatternFill("solid", fgColor="C6EFCE"), Font(bold=True, color="006100"))
_BAD = (PatternFill("solid", fgColor="FFC7CE"), Font(bold=True, color="9C0006"))


@router.post("/xlsx")
def to_xlsx(body: XlsxBody, name: str | None = None, run: str | None = None,
            _user: models.User = Depends(get_current_user)):
    """The viewer's table as .xlsx; md5_status / index_status cells coloured (OK green, anything else red).
    `name` (the download's file name) and `run`: when given, the file is also kept on the shared drive."""
    if sum(len(r) for s in body.sheets for r in s.rows) > MAX_CELLS:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "Sheet is too large to export")
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    for i, sh in enumerate(body.sheets or [_Sheet(rows=[])]):
        name = re.sub(r"[\[\]:*?/\\]", "_", sh.name or "")[:31] or f"Sheet{i + 1}"
        ws = wb.create_sheet(name if name not in wb.sheetnames else f"Sheet{i + 1}")
        head = [re.sub(r"[^a-z0-9]", "", (c or "").lower()) for c in (sh.rows[0] if sh.rows else [])]
        status_cols = {j for j, k in enumerate(head) if k in STATUS_COLUMNS}
        for r, row in enumerate(sh.rows, 1):
            for c, val in enumerate(row, 1):
                cell = ws.cell(r, c, val)
                if r == 1:
                    cell.font = Font(bold=True)
                elif c - 1 in status_cols and (val or "").strip():
                    cell.fill, cell.font = _OK if val.strip().upper() in GOOD else _BAD
    buf = io.BytesIO()
    wb.save(buf)
    if name:
        save_export(buf.getvalue(), name, (run or "").strip() or None)
    return Response(buf.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")


@router.get("/status")
def status_all(_user: models.User = Depends(get_current_user)):
    """{run: {workflow: saved file count}} read from disk, so completion reflects what is really saved."""
    root = config.uploads_dir() / "preprocessing"
    out: dict = {}
    if not root.is_dir():
        return out
    for run_dir in root.iterdir():
        if not run_dir.is_dir():
            continue
        out[run_dir.name] = {
            wf: sum(1 for p in (run_dir / wf).iterdir() if p.is_file()) if (run_dir / wf).is_dir() else 0
            for wf in WORKFLOWS
        }
    return out


def _root() -> Path:
    return config.uploads_dir() / "preprocessing"


def _workflow_run_names(db: Session) -> set:
    return {n.lower() for (n,) in db.query(models.Run.run_number).all()}


class NewRunBody(BaseModel):
    run_number: str


@router.get("/runs")
def standalone_runs(db: Session = Depends(get_db), _user: models.User = Depends(get_current_user)):
    """Pre-processing-only runs: created here, before Wet Lab starts the run. They live only in the
    pre-processing folder and never touch the workflow (no Run row, no stages, no notifications)."""
    root = _root()
    if not root.is_dir():
        return []
    taken = _workflow_run_names(db)
    out = []
    for d in root.iterdir():
        if d.is_dir() and (d / RUN_SUMMARY).is_dir() and d.name.lower() not in taken:
            out.append({"run_number": d.name, "updated_at": datetime.fromtimestamp(d.stat().st_mtime, timezone.utc).isoformat()})
    return sorted(out, key=lambda r: r["updated_at"], reverse=True)


@router.post("/runs", status_code=status.HTTP_201_CREATED)
def create_standalone_run(body: NewRunBody, db: Session = Depends(get_db), _user: models.User = Depends(get_current_user)):
    run = (body.run_number or "").strip()
    if not _RUN.match(run) or ".." in run:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Use letters, numbers, '_', '-', '.' or spaces (max 64).")
    if run.lower() in _workflow_run_names(db):
        raise HTTPException(status.HTTP_409_CONFLICT, f"Run {run} already exists")
    root = _root()
    # Only a folder already holding a run summary (i.e. listed) is taken. A leftover folder with just
    # Index/MD5 files from an old run is not shown in the list, so reuse it under the typed name.
    for d in (root.iterdir() if root.is_dir() else []):
        if d.is_dir() and d.name.lower() == run.lower():
            if (d / RUN_SUMMARY).is_dir():
                raise HTTPException(status.HTTP_409_CONFLICT, f"Run {d.name} already exists")
            if d.name != run:
                d.rename(root / run)
            break
    _dir(run, RUN_SUMMARY, create=True)
    return {"run_number": run}


@router.delete("/runs/{run}", status_code=status.HTTP_204_NO_CONTENT)
def delete_standalone_run(run: str, db: Session = Depends(get_db), _user: models.User = Depends(get_current_user)):
    """Removes a pre-processing-only run and its files. Workflow runs are never removed here."""
    if not _RUN.match(run) or ".." in run:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid run number")
    if db.query(models.Run).filter(func.lower(models.Run.run_number) == run.lower()).first():
        raise HTTPException(status.HTTP_409_CONFLICT, "This run is in the workflow and can't be removed here")
    d = _root() / run
    if d.is_dir():
        shutil.rmtree(d)


@router.get("/{run}/{workflow}")
def list_files(run: str, workflow: str, _user: models.User = Depends(get_current_user)):
    d = _dir(run, workflow)
    if not d.is_dir():
        return []
    return sorted((_info(p) for p in d.iterdir() if p.is_file()), key=lambda i: i["saved_at"])


@router.put("/{run}/{workflow}/files")
async def save_file(run: str, workflow: str, file: UploadFile = File(...), _user: models.User = Depends(get_current_user)):
    name = _safe_name(file.filename)
    if workflow == RUN_SUMMARY and Path(name).suffix.lower() not in run_summary.ACCEPTED_EXT | {".xls"}:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Upload the run summary as .csv, .txt or .xlsx.")
    data = await file.read(MAX_BYTES + 1)
    if not data:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "File is empty")
    if len(data) > MAX_BYTES:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "File is larger than 50 MB")
    d = _dir(run, workflow, create=True)
    path = d / name
    path.write_bytes(data)
    if workflow == RUN_SUMMARY:  # one run summary per run: a new upload replaces the old one
        for p in d.iterdir():
            if p.is_file() and p.name != path.name:
                p.unlink()
    return _info(path)


def _reason_edits(run: str) -> dict:
    """{sample: "Reason for fail" typed by hand}, kept beside the run's workflow folders."""
    f = _root() / run / "reason_edits.json"
    return json.loads(f.read_text("utf-8")) if f.is_file() else {}


class ReasonBody(BaseModel):
    sample: str
    reason: str = ""  # empty = back to the automatic reason


@router.put("/{run}/run-summary/reason")
def save_reason(run: str, body: ReasonBody, user: models.User = Depends(get_current_user)):
    if user.role not in REASON_ROLES:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You are not permitted to perform this action")
    if not _dir(run, RUN_SUMMARY).is_dir():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No run summary uploaded for this run yet")
    typed = _reason_edits(run)
    text = " ".join(body.reason.split())[:500]
    if text:
        typed[body.sample] = text
    else:
        typed.pop(body.sample, None)
    (_root() / run / "reason_edits.json").write_text(json.dumps(typed), "utf-8")
    return run_summary_report(run, user)


@router.get("/{run}/run-summary/pdf")
def run_summary_pdf(run: str, user: models.User = Depends(get_current_user)):
    """The run summary's libraries as a QC report PDF with the Anderson header and footer."""
    pdf = build_preprocessing_pdf(run, run_summary_report(run, user), user.full_name)
    name = f"Pre-processing_QC_Report_{run}_{datetime.now().strftime('%Y-%m-%d')}.pdf"
    save_export(pdf, name, run)
    return Response(pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/{run}/run-summary/report")
def run_summary_report(run: str, _user: models.User = Depends(get_current_user)):
    """The saved run summary, read into run totals and the AND-TP / CAG-TP libraries, each with a status from the
    Pre-processing thresholds (edited like the Fastp ones, under /api/consolidated/fastp-thresholds/preprocessing)."""
    d = _dir(run, RUN_SUMMARY)
    files = sorted((p for p in d.iterdir() if p.is_file()), key=lambda p: p.stat().st_mtime) if d.is_dir() else []
    if not files:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No run summary uploaded for this run yet")
    path = files[-1]
    try:
        report = run_summary.parse(path.name, path.read_bytes())
    except run_summary.SummaryError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    report["file"] = _info(path)
    typed = _reason_edits(run)
    for s in report["samples"]:
        s["reason_typed"] = typed.get(s["sample"], "")
    report["run_matches"] = run_summary.matches_run(report["run_info"].get("flowcell", ""), run)
    return report


@router.get("/{run}/{workflow}/files/{name}")
def get_file(run: str, workflow: str, name: str, _user: models.User = Depends(get_current_user)):
    path = _dir(run, workflow) / _safe_name(name)
    if not path.is_file():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "File not found")
    return FileResponse(path, filename=path.name)


@router.delete("/{run}/{workflow}/files/{name}", status_code=status.HTTP_204_NO_CONTENT)
def delete_file(run: str, workflow: str, name: str, _user: models.User = Depends(get_current_user)):
    path = _dir(run, workflow) / _safe_name(name)
    if path.is_file():
        path.unlink()
