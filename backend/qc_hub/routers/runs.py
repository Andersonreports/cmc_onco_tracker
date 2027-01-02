import json
import shutil
import uuid
from collections import defaultdict
from pathlib import Path
from datetime import timedelta
from typing import List, Optional

import openpyxl
from fastapi import APIRouter, Depends, HTTPException, status, Form, UploadFile, File
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session, joinedload

from .. import models, schemas
from ..config import uploads_dir, MAX_UPLOAD_BYTES
from ..database import get_db
from ..deps import get_current_user, require_role
from ..workflow import (
    STAGE_BY_ID, STAGE_INDEX, ROLES, FIRST_STAGE_ID, REVIEW_STAGE_IDS, FILE_REQUIRED_STAGES, next_stage_after,
    actor_name_for, can_see_stage, visible_history, stage_roles, wetlab_can_review,
    WETLAB_REVIEW_DOC_STAGE, WETLAB_REVIEWER_NAME, RUN_INPUT_ROLES,
    DOCUMENTS, DOC_ORDER, document_for_stage, document_states, documents_out,
)
from ..sheet_ingest import ingest_consolidated_excel, looks_like_excel
from ..email_notify import send_new_transfer_email
from ..file_naming import with_consolidated_suffix
from ..shared_export import copy_approved

router = APIRouter(prefix="/api/runs", tags=["runs"])

ROLE_LABELS = {
    "wetlab": "Wet Lab",
    "primary_team": "Primary Team",
    "primary_head": "Primary Team Lead",
    "bioinfo_head": "Bioinfo Team Head",
}


def _run_or_404(db: Session, run_number: str) -> models.Run:
    run = (
        db.query(models.Run)
        .options(joinedload(models.Run.history).joinedload(models.HistoryEntry.attachments))
        .filter(models.Run.run_number == run_number)
        .first()
    )
    if not run:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"No run found with run number '{run_number}'")
    return run


def _unique_path(directory: Path, filename: str) -> Path:
    """Keep the uploader's filename so each run folder reads like a plain drop folder;
    only add a counter if that exact name is already taken (e.g. a re-upload after a send-back)."""
    candidate = directory / filename
    if not candidate.exists():
        return candidate
    stem, suffix = candidate.stem, candidate.suffix
    n = 2
    while (directory / f"{stem}_v{n}{suffix}").exists():
        n += 1
    return directory / f"{stem}_v{n}{suffix}"


def _push_notification(db: Session, run: models.Run, role: str, text: str, kind: str = "update"):
    if not role:
        return
    db.add(models.Notification(run_id=run.id, role=role, text=text, kind=kind))


def _push_stage_notifications(db: Session, run: models.Run, stage_id: str, sent_back: bool = False, kind: str = "update"):
    """Keep every workflow role informed, while making the action owner clear."""
    stage = STAGE_BY_ID[stage_id]
    if stage_id == "completed":
        for role in ROLES:
            _push_notification(
                db, run, role,
                f"Run {run.run_number}: Samples Approved - move to tertiary team.",
            )
        return

    owners = stage_roles(stage_id)
    owner_title = stage["title"]
    owner_label = ROLE_LABELS[next(iter(owners))] if len(owners) == 1 else "either team head"
    is_review = stage_id in REVIEW_STAGE_IDS
    for role in ROLES:
        if role in owners:
            suffix = " A revision was requested." if sent_back else ""
            text = f"Run {run.run_number}: action needed ({owner_title}).{suffix}"
        elif is_review and role == "wetlab":
            # Wet Lab's review is optional and never blocks — invite, don't demand.
            text = f"Run {run.run_number}: {owner_title} — available for your review (optional)."
        else:
            text = f"Run {run.run_number} is at {owner_title}, awaiting {owner_label}."
        _push_notification(db, run, role, text, kind=kind)


def _send_back_state(history: list, run_status: str) -> dict:
    """Send-back tracking shared by the list and detail responses: how often a reviewer
    asked for changes (or Primary Team removed an already-reviewed file, which the same
    way needs a re-upload and a fresh trip through approval), and whether the file has
    been re-uploaded since the last one."""
    rejections = [h for h in history if h.action in ("rejected", "reset")]
    state = {
        "rejection_count": len(rejections),
        "last_activity_by": history[-1].actor_name if history else None,
    }
    if rejections:
        last = rejections[-1]
        reuploaded = any(
            h.created_at > last.created_at
            and h.action == "completed"
            and h.stage_id in FILE_REQUIRED_STAGES
            for h in history
        )
        state.update(
            awaiting_reupload=(not reuploaded and run_status != "completed"),
            last_rejection_note=last.note,
            last_rejection_by=last.actor_name,
            last_rejection_role=last.actor_role,
            last_rejection_at=last.created_at,
        )
    return state


def _detail_out(run: models.Run, viewer_role: str) -> schemas.RunDetailOut:
    """Builds the response for one run, scoped to what `viewer_role` is allowed to see —
    hidden-stage history entries (and therefore their files) are dropped entirely rather
    than merely hidden in the UI, so there's nothing to find by calling the API directly."""
    full_history = sorted(run.history, key=lambda h: h.created_at)
    visible = visible_history(full_history, viewer_role)
    extra = _send_back_state(full_history, run.status)  # send-back state uses the true history
    extra["file_count"] = sum(len(h.attachments) for h in visible)
    extra["documents"] = documents_out(full_history, viewer_role)
    if viewer_role != "wetlab":
        saved = _saved_validation(run)
        if saved:
            extra["validation_status"] = saved.get("overall")
            extra["validation_failing"] = saved.get("failing_stages") or []
    out = schemas.RunDetailOut.model_validate(run).model_copy(update=extra)
    out.history = [schemas.HistoryEntryOut.model_validate(h) for h in visible]
    return out


@router.get("", response_model=List[schemas.RunOut])
def list_runs(db: Session = Depends(get_db), user: models.User = Depends(get_current_user)):
    runs = db.query(models.Run).order_by(models.Run.updated_at.desc()).all()

    history_by_run: dict[str, list[models.HistoryEntry]] = defaultdict(list)
    for entry in db.query(models.HistoryEntry).options(joinedload(models.HistoryEntry.attachments)).order_by(
        models.HistoryEntry.created_at
    ).all():
        history_by_run[entry.run_id].append(entry)

    # Which runs have at least one sample marked Re-Sequencing = Yes, so the run list
    # can filter to "has gone for re-sequencing" without opening every sheet.
    resequencing_run_ids = {
        run_id
        for (run_id,) in db.query(models.Sheet.run_id)
        .join(models.SheetRow, models.SheetRow.sheet_id == models.Sheet.id)
        .filter(models.SheetRow.resequencing == "Yes")
        .distinct()
        .all()
    }

    # Which runs already have a Standard AL Excel uploaded in the website — only the two
    # roles that handle it get the flag.
    standard_al_run_ids = set()
    if user.role in ("wetlab", "primary_team"):
        standard_al_run_ids = {rid for (rid,) in db.query(models.ConsolidatedDraft.run_id).all()}
        if user.role == "primary_team":
            # A RAW Excel uploaded at the raw-file step counts as received too (shared with Build Excel).
            from .consolidated import _adopt_raw_attachment
            for r in runs:
                if r.id not in standard_al_run_ids and r.current_stage in ("drive_checked", "excel_uploaded") \
                        and _adopt_raw_attachment(db, r):
                    standard_al_run_ids.add(r.id)

    out = []
    for run in runs:
        full_history = history_by_run.get(run.id, [])
        visible = visible_history(full_history, user.role)
        extra = _send_back_state(full_history, run.status)  # send-back state uses the true history
        extra["file_count"] = sum(len(h.attachments) for h in visible)
        extra["documents"] = documents_out(full_history, user.role)
        extra["has_resequencing"] = run.id in resequencing_run_ids
        extra["standard_al_received"] = run.id in standard_al_run_ids
        if user.role != "wetlab":
            saved = _saved_validation(run)
            if saved:
                extra["validation_status"] = saved.get("overall")
                extra["validation_failing"] = saved.get("failing_stages") or []
        out.append(schemas.RunOut.model_validate(run).model_copy(update=extra))
    return out


@router.get("/files/all", response_model=List[schemas.FileOut])
def list_all_files(
    run_number: Optional[str] = None,
    db: Session = Depends(get_db),
    user: models.User = Depends(get_current_user),
):
    """Every stored upload this viewer is allowed to see, newest first — optionally
    narrowed to one run."""
    q = (
        db.query(models.Attachment, models.HistoryEntry, models.Run)
        .join(models.HistoryEntry, models.Attachment.history_entry_id == models.HistoryEntry.id)
        .join(models.Run, models.HistoryEntry.run_id == models.Run.id)
    )
    if run_number:
        q = q.filter(models.Run.run_number == run_number.strip())
    rows = q.order_by(models.Attachment.created_at.desc()).all()
    return [
        schemas.FileOut(
            id=att.id,
            run_number=run.run_number,
            stage_id=entry.stage_id,
            filename=att.filename,
            size_bytes=att.size_bytes,
            content_type=att.content_type,
            uploaded_by=entry.actor_name,
            uploaded_by_role=entry.actor_role,
            created_at=att.created_at,
        )
        for att, entry, run in rows
        if can_see_stage(entry.stage_id, user.role)
    ]


@router.post("", response_model=schemas.RunDetailOut)
def create_run(
    payload: schemas.CreateRunRequest,
    db: Session = Depends(get_db),
    user: models.User = Depends(require_role(*RUN_INPUT_ROLES)),
):
    run_number = payload.run_number.strip()
    if db.query(models.Run).filter(models.Run.run_number == run_number).first():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Run number '{run_number}' already exists")

    run = models.Run(
        run_number=run_number,
        current_stage="drive_checked",
        status="in_progress",
        created_by_id=user.id,
    )
    db.add(run)
    db.flush()

    for stage_id in (FIRST_STAGE_ID, "dashboard_updated"):
        db.add(models.HistoryEntry(
            run_id=run.id, stage_id=stage_id, action="completed",
            actor_user_id=user.id, actor_name=user.full_name, actor_role=user.role,
        ))
    # "Notification Received" is a passive, system-generated checkpoint — Primary Team
    # doesn't take a separate action for it, so it's auto-marked done and the run lands
    # directly on the actionable "Validate & Backup" (CSV/Excel upload) stage.
    db.add(models.HistoryEntry(
        run_id=run.id, stage_id="notified", action="completed",
        actor_name="System", actor_role="primary_team",
    ))

    _push_stage_notifications(db, run, run.current_stage, kind="new_transfer")
    db.commit()
    send_new_transfer_email(run.run_number, run.created_at)
    return _detail_out(_run_or_404(db, run.run_number), user.role)


def _apply_sample_qc(db: Session, run: models.Run, failed: dict):
    """Sets every sample's QC Pass from the calculated stage results: Fail when any stage failed or
    mismatched for it, otherwise Pass. The Primary Team Lead can still override a row afterwards."""
    from ..sheet_ingest import apply_failed_qc
    sheet = db.query(models.Sheet).filter(models.Sheet.run_id == run.id).first()
    if sheet:
        apply_failed_qc(db, sheet, failed)


def _save_validation(run: models.Run, path: str, filename: str, db: Optional[Session] = None) -> Optional[dict]:
    """Calculates and saves the automatic validation of a submitted consolidated Excel on the run.
    An unreadable workbook never blocks the submission — it just leaves no saved result."""
    from .. import validation
    try:
        result = {"filename": filename, **validation.evaluate_workbook(path), "sample_qc_applied": db is not None}
        run.validation_json = json.dumps(result)
        if db is not None:
            _apply_sample_qc(db, run, result.get("failed_samples") or {})
        return result
    except Exception:
        run.validation_json = None
        return None


def _saved_validation(run: models.Run) -> Optional[dict]:
    try:
        return json.loads(run.validation_json) if run.validation_json else None
    except ValueError:
        return None


@router.get("/{run_number}/validation")
def get_validation(
    run_number: str,
    db: Session = Depends(get_db),
    user: models.User = Depends(require_role("primary_team", "primary_head", "bioinfo_head")),
):
    """Automatic stage statuses + overall PASS/FAIL/PENDING of the submitted consolidated Excel.
    Calculated once at submission with the existing QC rules and saved, so the Primary Team Lead and
    the Bioinfo Head always see the identical result. Runs submitted before this existed are
    calculated on first view and saved then."""
    run = _run_or_404(db, run_number)
    saved = _saved_validation(run)
    if saved and not validation_outdated(run, saved):
        return {"available": True, **saved}
    result = recalculate_validation(db, run)
    if result is None:
        return {"available": False} if not _submitted_excel(run) else {"available": False, "error": "Could not validate the workbook"}
    db.commit()
    return {"available": True, **result}


def validation_outdated(run: models.Run, saved: Optional[dict]) -> bool:
    """A saved result from before per-sample QC was automated, or from an older version of the
    validation, is recalculated once — unless the run is already completed (its result stays as signed off)."""
    from .. import validation
    if run.status == "completed" or not saved:
        return False
    return not saved.get("sample_qc_applied") or (saved.get("version") or 1) < validation.VERSION


def _submitted_excel(run: models.Run):
    atts = sorted(
        (a for h in run.history if h.stage_id == "excel_uploaded" and h.action == "completed" for a in h.attachments
         if looks_like_excel(a.filename)),
        key=lambda a: a.created_at,
    )
    return atts[-1] if atts and Path(atts[-1].stored_path).exists() else None


def recalculate_validation(db: Session, run: models.Run) -> Optional[dict]:
    """Re-evaluates the run's latest submitted consolidated Excel and re-applies per-sample QC (no commit)."""
    att = _submitted_excel(run)
    if not att:
        return None
    previous = run.validation_json
    result = _save_validation(run, att.stored_path, att.filename, db)
    if result is None:
        run.validation_json = previous  # an unreadable workbook keeps the earlier result
    return result


@router.get("/{run_number}", response_model=schemas.RunDetailOut)
def get_run(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(get_current_user)):
    return _detail_out(_run_or_404(db, run_number), user.role)


@router.delete("/{run_number}", status_code=status.HTTP_204_NO_CONTENT)
def delete_run(
    run_number: str,
    db: Session = Depends(get_db), user: models.User = Depends(require_role("primary_head", "bioinfo_head")),
):
    """Permanently remove a run and everything on it — history, files, the live
    sheet, notifications. Primary Team Lead and Bioinfo Team Head only, since they
    approve runs and can judge that one was created in error. There's no undo."""
    run = _run_or_404(db, run_number)

    stored_paths = [
        Path(a.stored_path)
        for entry in run.history
        for a in entry.attachments
    ]

    db.query(models.Notification).filter(models.Notification.run_id == run.id).delete()
    db.query(models.ConsolidatedDraft).filter(models.ConsolidatedDraft.run_id == run.id).delete()

    sheet = db.query(models.Sheet).filter(models.Sheet.run_id == run.id).first()
    if sheet:
        db.query(models.SheetAnnotation).filter(models.SheetAnnotation.sheet_id == sheet.id).delete()
        db.query(models.SheetRow).filter(models.SheetRow.sheet_id == sheet.id).delete()
        db.delete(sheet)

    db.delete(run)  # cascades to history entries, which cascade to their attachments
    db.commit()

    for path in stored_paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
    shutil.rmtree(uploads_dir() / run_number, ignore_errors=True)


@router.post("/{run_number}/advance", response_model=schemas.RunDetailOut)
async def advance_run(
    run_number: str,
    note: Optional[str] = Form(None),
    action: Optional[str] = Form(None),
    files: List[UploadFile] = File(default=[]),
    expected_stage: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    user: models.User = Depends(get_current_user),
):
    run = _run_or_404(db, run_number)
    if run.status == "completed":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "This run is already completed")
    # The step the user was looking at when they clicked. If the run has moved on since
    # (the other head already decided, a new file was uploaded), the click must not be
    # applied to whatever step the run is at now — e.g. an Excel approval landing on the PDF.
    if isinstance(expected_stage, str) and expected_stage and expected_stage != run.current_stage:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"This run has moved on to '{STAGE_BY_ID[run.current_stage]['title']}' since you opened it — refresh and try again.",
        )

    stage = STAGE_BY_ID[run.current_stage]
    allowed_roles = stage_roles(run.current_stage)
    if user.role not in allowed_roles:
        who = " or ".join(sorted(allowed_roles)) if allowed_roles else "nobody"
        raise HTTPException(status.HTTP_403_FORBIDDEN, f"This step belongs to {who}, not {user.role}")
    return await complete_current_stage(db, run, user, note, action, files)


async def _reject_invalid_raw_excel(files: List[UploadFile]) -> None:
    """At the 'Raw CSV & Excel upload' step an Excel file is the RAW Excel, so it must read
    as one. A wrong workbook is refused here instead of moving the run on without it."""
    import tempfile
    from .. import consolidated as C

    for f in files:
        suffix = Path(f.filename or "").suffix.lower()
        if suffix not in (".xlsx", ".xlsm"):
            continue
        contents = await f.read()
        await f.seek(0)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / f"raw{suffix}"
            path.write_bytes(contents)
            try:
                C.parse_standard_al(str(path))
            except C.StageError as e:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_ENTITY,
                    {"message": "Wrong file not the RAW Excel", "details": e.details},
                )
            except Exception:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Wrong file not the RAW Excel")


async def reject_invalid_consolidated_excel(files: List[UploadFile]) -> None:
    """At the 'Consolidated Excel upload' step a workbook must open, and must not be the RAW
    Excel itself. Checked before anything is stored, so a wrong file never moves the run on."""
    import tempfile
    from .. import consolidated as C

    for f in files:
        suffix = Path(f.filename or "").suffix.lower()
        if suffix not in (".xlsx", ".xlsm"):
            continue
        contents = await f.read()
        await f.seek(0)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / f"upload{suffix}"
            path.write_bytes(contents)
            try:
                openpyxl.load_workbook(str(path), read_only=True).close()
            except Exception:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                    f"{f.filename} could not be read as an Excel workbook (.xlsx).")
            try:
                C.parse_standard_al(str(path))
            except Exception:
                continue  # not a RAW Excel: fine
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                "This is the RAW Excel, not the consolidated Excel. Build the consolidated Excel "
                                "from it, or upload the finished consolidated file.")


async def complete_current_stage(db: Session, run: models.Run, user: models.User, note: Optional[str],
                                 action: Optional[str], files: List[UploadFile]) -> schemas.RunDetailOut:
    """Records the run's current step as done (or reviewed) with its files and moves the run on.
    The caller has already checked that `user` may act on this step."""
    stage = STAGE_BY_ID[run.current_stage]
    is_review = run.current_stage in REVIEW_STAGE_IDS
    if is_review:
        if action not in ("approved", "rejected"):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "action must be 'approved' or 'rejected'")
        # The Primary Team Lead identifies corrections directly as red flags in the
        # consolidated Excel, so a free-text note is optional there. Everywhere else —
        # the Bioinfo Head, or any head on the PDF (which has no flagging surface) —
        # a send-back must be explained in the note.
        note_optional_on_reject = user.role == "primary_head" and run.current_stage == "excel_head_review"
        if action == "rejected" and not note_optional_on_reject and not (note and note.strip()):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "A note is required when requesting changes")
    else:
        action = "completed"
        if run.current_stage in FILE_REQUIRED_STAGES and len(files) == 0:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "At least one attachment is required for this step")
        if run.current_stage == "drive_checked":
            await _reject_invalid_raw_excel(files)
        elif run.current_stage == "excel_uploaded":
            await reject_invalid_consolidated_excel(files)

    # Excel/PDF uploads return here only after a reviewer has requested changes.
    # Keep the original history entry (and therefore its timestamp), but replace its
    # attachment with the corrected document the team is submitting now.
    is_reupload = (
        stage["id"] in {"excel_uploaded", "pdf_uploaded"}
        and db.query(models.HistoryEntry)
        .filter(
            models.HistoryEntry.run_id == run.id,
            models.HistoryEntry.stage_id == stage["id"],
            models.HistoryEntry.action == "completed",
        )
        .first()
        is not None
    )
    reupload_note = None
    if is_reupload:
        document = "Consolidated Excel" if stage["id"] == "excel_uploaded" else "Consolidated PDF"
        # Say why the file is being replaced: a send-back, a reopen/removal, or (for the
        # PDF) because the Excel it was built from has changed since.
        doc_state = document_states(run.history)[document_for_stage(stage["id"])]["state"]
        reason = {
            "changes_requested": "re-uploaded after requested changes",
            "awaiting_upload": "re-submitted after it was reopened",
            "stale": "re-generated because the consolidated Excel changed",
        }.get(doc_state, "re-submitted, replacing the earlier file")
        reupload_note = f"{document} has been {reason}."
        if note and note.strip():
            reupload_note = f"{reupload_note} {note.strip()}"

    entry = models.HistoryEntry(
        run_id=run.id, stage_id=run.current_stage, action=action,
        note=reupload_note if is_reupload else (note.strip() if note else None),
        actor_user_id=user.id, actor_name=actor_name_for(action, user.role, user.full_name), actor_role=user.role,
    )
    db.add(entry)
    db.flush()

    replaced_paths = []
    if is_reupload:
        replaced_attachments = (
            db.query(models.Attachment)
            .join(models.HistoryEntry, models.Attachment.history_entry_id == models.HistoryEntry.id)
            .filter(
                models.HistoryEntry.run_id == run.id,
                models.HistoryEntry.stage_id == stage["id"],
                models.HistoryEntry.id != entry.id,
            )
            .all()
        )
        replaced_paths = [Path(attachment.stored_path) for attachment in replaced_attachments]
        for attachment in replaced_attachments:
            db.delete(attachment)

    run_dir = uploads_dir() / run.run_number
    run_dir.mkdir(parents=True, exist_ok=True)
    saved = []  # (filename, stored_path, attachment_id) — kept so the consolidated Excel can be ingested below
    for f in files:
        contents = await f.read()
        if len(contents) > MAX_UPLOAD_BYTES:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{f.filename} exceeds the maximum upload size")
        # The consolidated Excel is always stored as "<name>_consolidated.xlsx" — the
        # Total Work Done dashboard finds each run's workbook by that word. Only the
        # name changes; the contents are saved exactly as uploaded.
        filename = f.filename
        if stage["id"] == "excel_uploaded" and looks_like_excel(filename):
            filename = with_consolidated_suffix(filename)
        dest = _unique_path(run_dir, Path(filename).name)
        with open(dest, "wb") as out:
            out.write(contents)
        attachment_id = uuid.uuid4().hex
        db.add(models.Attachment(
            id=attachment_id, history_entry_id=entry.id, filename=filename, stored_path=str(dest),
            size_bytes=len(contents), content_type=f.content_type,
        ))
        saved.append((filename, dest, attachment_id))

    if stage["id"] == "excel_uploaded":
        excel_file = next((item for item in saved if looks_like_excel(item[0])), None)
        if excel_file:
            name, dest, attachment_id = excel_file
            ingest_consolidated_excel(db, run, str(dest), name, attachment_id=attachment_id)
            # Same calculation whether the workbook was built stage by stage or uploaded finished.
            _save_validation(run, str(dest), name, db)

    next_stage_id = next_stage_after(run.current_stage, action)
    run.current_stage = next_stage_id
    run.status = "completed" if next_stage_id == "completed" else "in_progress"

    _push_stage_notifications(db, run, next_stage_id, sent_back=(action == "rejected"))

    db.commit()
    for path in replaced_paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            # The new attachment and complete audit trail are already committed. A
            # leftover orphan on disk is harmless and should not fail the re-upload.
            pass
    # An approved consolidated Excel / PDF is also copied to the shared drive (one folder per run).
    # Done after the commit: a failed copy never undoes the approval, the Primary Team is told instead.
    if is_review and action == "approved":
        problem = copy_approved(_run_or_404(db, run.run_number), stage["id"])
        if problem:
            _push_notification(db, run, "primary_team", f"Run {run.run_number}: {problem}. Please copy it by hand.")
            db.commit()
    return _detail_out(_run_or_404(db, run.run_number), user.role)


def reset_to_upload(db: Session, run: models.Run, user: models.User, doc_key: str, note: str,
                    notice: str, primary_notice: str):
    """Send a run back to a document's upload step because that file was removed or reopened
    for editing. One 'reset' entry records it; the document's approval (and any document
    after it — the PDF is built from the Excel) no longer holds. Shared by file removal and
    the builder's 'Edit & re-submit', so both behave the same. No commit."""
    upload_stage = DOCUMENTS[doc_key]["upload"]
    run.current_stage = upload_stage
    run.status = "in_progress"
    db.add(models.HistoryEntry(
        run_id=run.id, stage_id=upload_stage, action="reset", note=note,
        actor_user_id=user.id, actor_name=user.full_name, actor_role=user.role,
    ))
    for role in ROLLBACK_NOTIFY_ROLES.get(upload_stage, []):
        _push_notification(db, run, role, notice)
    _push_notification(db, run, "primary_team", primary_notice)


REVERT_MODES = ("review", "changes")


@router.post("/{run_number}/revert-approval", response_model=schemas.RunDetailOut)
def revert_approval(
    run_number: str,
    note: Optional[str] = Form(None),
    document: Optional[str] = Form(None),
    mode: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    user: models.User = Depends(require_role("primary_head", "bioinfo_head")),
):
    """Withdraw a head approval that still stands — either head may, just as either may approve.

    document: "excel" | "pdf" (default: the latest approved document).
    mode:     "review"  — back to that document's approval step, to decide again (default);
              "changes" — straight back to Primary Team for a corrected upload (note required).
    Withdrawing the Excel approval also withdraws the PDF's, since the PDF is built from it.
    A 'reverted' entry (plus a 'rejected' one for "changes") records who did it and when."""
    run = _run_or_404(db, run_number)
    states = document_states(run.history)
    if document is None:
        document = next((k for k in reversed(DOC_ORDER) if states[k]["state"] == "approved"), None)
        if document is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "There is no approval that can be reverted")
    if document not in DOCUMENTS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "document must be 'excel' or 'pdf'")
    mode = mode or "review"
    if mode not in REVERT_MODES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "mode must be 'review' or 'changes'")
    if states[document]["state"] != "approved":
        raise HTTPException(status.HTTP_409_CONFLICT,
                            f"The {DOCUMENTS[document]['label']} is not currently approved — refresh the run")
    note = note.strip() if note and note.strip() else None
    if mode == "changes" and not note:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "A note is required when requesting changes")

    doc = DOCUMENTS[document]
    later_approved = [k for k in DOC_ORDER[DOC_ORDER.index(document) + 1:] if states[k]["state"] == "approved"]
    now = models.now_utc()
    db.add(models.HistoryEntry(
        run_id=run.id, stage_id=doc["review"], action="reverted", note=None if mode == "changes" else note,
        actor_user_id=user.id, actor_name=user.full_name, actor_role=user.role, created_at=now,
    ))
    if mode == "changes":
        # Recorded as a normal send-back too, so "changes requested", the reviewer's note and
        # the re-upload prompt all work exactly as after a send-back from the approval step.
        db.add(models.HistoryEntry(
            run_id=run.id, stage_id=doc["review"], action="rejected", note=note,
            actor_user_id=user.id, actor_name=user.full_name, actor_role=user.role,
            created_at=now + timedelta(milliseconds=1),
        ))
        run.current_stage = doc["upload"]
    else:
        run.current_stage = doc["review"]
    run.status = "in_progress"

    also = f" The {DOCUMENTS[later_approved[0]]['label']} approval no longer holds either." if later_approved else ""
    where = "sent back to Primary Team for changes" if mode == "changes" else f"back at {STAGE_BY_ID[doc['review']]['title']}"
    for role in ROLES:
        _push_notification(
            db, run, role,
            f"Run {run.run_number}: {user.full_name} reverted the {doc['label']} approval — {where}.{also}",
        )
    db.commit()
    return _detail_out(_run_or_404(db, run.run_number), user.role)


@router.post("/{run_number}/review", response_model=schemas.RunDetailOut)
async def review_run(
    run_number: str,
    note: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    user: models.User = Depends(require_role("wetlab")),
):
    """Wet Lab's non-blocking review of the document currently awaiting head approval.
    It records a 'reviewed' entry (with an optional note) in the run's history but does
    NOT advance the run or change its status — the heads gate progress, not Wet Lab."""
    run = _run_or_404(db, run_number)
    if run.status == "completed":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "This run is already completed")
    if not wetlab_can_review(run.current_stage):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "There is no document awaiting review right now")

    doc_stage = WETLAB_REVIEW_DOC_STAGE[run.current_stage]
    document = "consolidated Excel" if doc_stage == "excel_uploaded" else "consolidated PDF"

    db.add(models.HistoryEntry(
        run_id=run.id, stage_id=doc_stage, action="reviewed",
        note=note.strip() if note and note.strip() else None,
        actor_user_id=user.id,
        actor_name=actor_name_for("reviewed", user.role, user.full_name),
        actor_role=user.role,
    ))
    _push_notification(
        db, run, "primary_team",
        f"Run {run.run_number}: {WETLAB_REVIEWER_NAME} reviewed the {document}.",
    )
    db.commit()
    return _detail_out(_run_or_404(db, run.run_number), user.role)


@router.get("/{run_number}/files/{attachment_id}")
def download_attachment(
    run_number: str, attachment_id: str,
    db: Session = Depends(get_db), user: models.User = Depends(get_current_user),
):
    row = (
        db.query(models.Attachment, models.HistoryEntry)
        .join(models.HistoryEntry, models.Attachment.history_entry_id == models.HistoryEntry.id)
        .join(models.Run, models.HistoryEntry.run_id == models.Run.id)
        .filter(models.Attachment.id == attachment_id, models.Run.run_number == run_number)
        .first()
    )
    # A hidden-stage file 404s the same as one that doesn't exist — the API shouldn't
    # reveal it's there at all to a role that isn't meant to see that step.
    if not row or not can_see_stage(row[1].stage_id, user.role):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "File not found")
    attachment, _entry = row
    if not Path(attachment.stored_path).exists():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "File not found")
    return FileResponse(attachment.stored_path, filename=attachment.filename, media_type=attachment.content_type)


# Removing the consolidated Excel or PDF invalidates whatever review happened after
# it — that review was of a file that no longer exists — so the run rolls back to
# that upload step and whoever already approved is told their approval no longer holds.
ROLLBACK_STAGES = {"excel_uploaded", "pdf_uploaded"}
ROLLBACK_NOTIFY_ROLES = {
    "excel_uploaded": ["primary_head", "bioinfo_head", "wetlab"],
    "pdf_uploaded": ["primary_head", "bioinfo_head", "wetlab"],
}


@router.delete("/{run_number}/files/{attachment_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_attachment(
    run_number: str, attachment_id: str,
    db: Session = Depends(get_db), user: models.User = Depends(require_role("primary_team")),
):
    """Remove an uploaded file — Primary Team only, since they're the only role that
    ever uploads one. If it was the consolidated Excel or PDF and the run has since
    moved on past that step (including all the way to completed), the run is rolled
    back to that upload step so it goes through the approvals again once re-uploaded.
    The removal itself is recorded in history — with its own timestamp — and anyone
    whose approval no longer holds is notified, naming who removed it."""
    row = (
        db.query(models.Attachment)
        .join(models.HistoryEntry, models.Attachment.history_entry_id == models.HistoryEntry.id)
        .join(models.Run, models.HistoryEntry.run_id == models.Run.id)
        .filter(models.Attachment.id == attachment_id, models.Run.run_number == run_number)
        .first()
    )
    if not row:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "File not found")

    stored_path = Path(row.stored_path)
    entry = row.history_entry
    run = entry.run
    stage_id = entry.stage_id
    filename = row.filename

    db.delete(row)
    db.flush()

    if stage_id in ROLLBACK_STAGES:
        latest_entry_id = (
            db.query(models.HistoryEntry.id)
            .filter(models.HistoryEntry.run_id == run.id, models.HistoryEntry.stage_id == stage_id)
            .order_by(models.HistoryEntry.created_at.desc())
            .limit(1)
            .scalar()
        )
        remaining = (
            db.query(models.Attachment)
            .filter(models.Attachment.history_entry_id == entry.id)
            .count()
        )
        # Only the latest upload for this step matters — an older, already-superseded
        # one being emptied out shouldn't undo progress made on top of the newer file.
        is_latest_and_now_empty = latest_entry_id == entry.id and remaining == 0
        already_moved_on = STAGE_INDEX[run.current_stage] > STAGE_INDEX[stage_id]

        if is_latest_and_now_empty and already_moved_on:
            reset_to_upload(
                db, run, user, document_for_stage(stage_id),
                note=f"{filename} was removed by {user.full_name}. Awaiting re-upload.",
                notice=(f"Run {run.run_number}: {user.full_name} removed {filename}. "
                        f"Any approval of it no longer holds. Primary Team must re-upload it "
                        f"before this can be reviewed again."),
                primary_notice=f"Run {run.run_number}: {filename} was removed. Re-upload it to continue.",
            )

    db.commit()
    if stored_path.exists():
        stored_path.unlink()
