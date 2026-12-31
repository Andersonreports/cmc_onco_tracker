"""Automatic Consolidated PDF for workflow step 8-9 (pdf_uploaded).

GET  /api/runs/{run}/auto-pdf           analysis: which samples have FastQC output in the uploaded folders,
                                        which are left out, warnings, the random quality picks
GET  /api/runs/{run}/auto-pdf/preview   the PDF, without submitting it
POST /api/runs/{run}/auto-pdf/submit    builds the PDF and submits it as the step's file
POST /api/runs/{run}/auto-pdf/upload/{side}  a Before/After folder uploaded from the user's computer
                                        (then pass before/after = "@upload")

Only the Before / After folders the user uploaded are read; nothing is read from a share.

`seed` makes the random quality-page picks repeatable, so the preview and the submitted
PDF are the same document. Primary Team or Primary Team Lead; the heads approve the PDF at step 10.
"""
import io
import random
from typing import Optional

from typing import List

from fastapi import APIRouter, Depends, File, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session
from starlette.datastructures import Headers
from starlette.datastructures import UploadFile as StarletteUpload
from fastapi import UploadFile

from .. import models, run_pdf
from ..database import get_db
from ..deps import get_current_user
from ..config import MAX_UPLOAD_BYTES
from .runs import _run_or_404, _submitted_excel, complete_current_stage

router = APIRouter(prefix="/api/runs", tags=["auto-pdf"])

STAGE = "pdf_uploaded"
ROLES = {"primary_team", "primary_head"}


def _guard(db: Session, run_number: str, user: models.User) -> models.Run:
    if user.role not in ROLES:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the Primary Team or the Primary Team Lead can generate the PDF")
    run = _run_or_404(db, run_number)
    if run.status == "completed" or run.current_stage != STAGE:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The run is not at the Consolidated PDF step")
    return run


def _summary_edits(db: Session, run: models.Run) -> Optional[dict]:
    """The wording edited by hand in Build QC: the summary's, and the Gender reasons, which the
    consolidated Excel has no column for (read here, in the request's own thread)."""
    import json
    draft = db.query(models.ConsolidatedDraft).filter(models.ConsolidatedDraft.run_id == run.id).first()
    if draft is None:
        return None
    data = json.loads(draft.data_json or "{}")
    return {"summary": data.get("summary_edits"), "gender": (data.get("reason_edits") or {}).get("gender") or {}}


def _plan(run: models.Run, seed: Optional[int], before: Optional[str], after: Optional[str], edits: Optional[dict] = None) -> run_pdf.Plan:
    att = _submitted_excel(run)
    if att is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No approved consolidated Excel found for this run")
    try:
        plan = run_pdf.analyse(run.run_number, att.stored_path, seed, before, after)
    except run_pdf.PdfError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e
    from .. import qc_summary
    edits = edits or {}
    plan.qc_summary = qc_summary.apply_edits(plan.qc_summary, edits.get("summary"))
    plan.gender_reasons = edits.get("gender") or {}
    return plan


@router.post("/{run_number}/auto-pdf/upload/{side}")
async def upload_folder(run_number: str, side: str, files: List[UploadFile] = File(default=[]),
                        part: int = 0, last: bool = True,
                        db: Session = Depends(get_db), user: models.User = Depends(get_current_user)):
    if side not in ("before", "after"):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown folder")
    run = _guard(db, run_number, user)
    payload = []
    for f in files:
        data = await f.read()
        if len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, f"{f.filename} is too large")
        payload.append((f.filename or "", data))
    try:
        count = await run_in_threadpool(run_pdf.save_part, run.run_number, side, payload, part, last)
    except run_pdf.PdfError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e
    return {"side": side, "files": count, "folder": run_pdf.UPLOADED}


@router.get("/{run_number}/auto-pdf")
def analyse(run_number: str, seed: Optional[int] = None, before: Optional[str] = None,
            after: Optional[str] = None, db: Session = Depends(get_db),
            user: models.User = Depends(get_current_user)):
    run = _guard(db, run_number, user)
    seed = seed if seed is not None else random.randrange(1, 2**31)
    return {"seed": seed, **_plan(run, seed, before, after, _summary_edits(db, run)).summary()}


@router.get("/{run_number}/auto-pdf/preview")
def preview(run_number: str, seed: int, before: Optional[str] = None, after: Optional[str] = None,
            db: Session = Depends(get_db), user: models.User = Depends(get_current_user)):
    run = _guard(db, run_number, user)
    plan = _plan(run, seed, before, after, _summary_edits(db, run))
    data = run_pdf.build_pdf(plan)
    return Response(data, media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="{run_pdf.file_name(plan)}"'})


class ReuseBody(BaseModel):
    note: Optional[str] = None


@router.post("/{run_number}/auto-pdf/reuse")
async def reuse_previous(run_number: str, body: ReuseBody, db: Session = Depends(get_db),
                         user: models.User = Depends(get_current_user)):
    """Re-submits the PDF already on this run (e.g. after the Excel approval was reverted and
    re-approved) for head approval, without building a new one."""
    from pathlib import Path
    run = _guard(db, run_number, user)
    atts = sorted(
        (a for h in run.history if h.stage_id == STAGE and h.action == "completed" for a in h.attachments
         if a.filename.lower().endswith(".pdf") and Path(a.stored_path).exists()),
        key=lambda a: a.created_at,
    )
    if not atts:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "There is no earlier PDF on this run to reuse")
    prev = atts[-1]
    data = Path(prev.stored_path).read_bytes()
    note = (body.note or "").strip() or None
    note = f"Earlier PDF reused. {note}" if note else "Earlier PDF reused."
    upload = StarletteUpload(file=io.BytesIO(data), filename=prev.filename,
                             headers=Headers({"content-type": "application/pdf"}))
    return await complete_current_stage(db, run, user, note, None, [upload])


class SubmitBody(BaseModel):
    seed: int
    note: Optional[str] = None
    before: Optional[str] = None
    after: Optional[str] = None


@router.post("/{run_number}/auto-pdf/submit")
async def submit(run_number: str, body: SubmitBody, db: Session = Depends(get_db),
                 user: models.User = Depends(get_current_user)):
    run = _guard(db, run_number, user)
    plan = await run_in_threadpool(_plan, run, body.seed, body.before, body.after, _summary_edits(db, run))
    data = await run_in_threadpool(run_pdf.build_pdf, plan)
    # Only the user's own note goes in the run history; the analysis details stay in the panel.
    note = (body.note or "").strip() or None
    upload = StarletteUpload(file=io.BytesIO(data), filename=run_pdf.file_name(plan),
                             headers=Headers({"content-type": "application/pdf"}))
    result = await complete_current_stage(db, run, user, note, None, [upload])
    run_pdf.clear_uploads(run.run_number)  # the uploaded FastQC copies are no longer needed
    return result
