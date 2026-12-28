"""Run Completion Report email. Opened by the approving head (Primary Team Head or Bioinfo
Head) right after the consolidated Excel approval: GET builds the preview from the run's saved
data, POST sends exactly that report — never automatically. It stays available while that Excel
approval stands (also once the PDF is uploaded / approved). One mail per Excel approval, enforced
here: if that approval is withdrawn (revert, send-back, Excel reopened) and the Excel is later
approved again, the earlier mail no longer covers the run and a fresh report can be sent."""
import json
import logging
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import config, email_notify, mail_report, models, qc_summary, run_pdf
from ..database import get_db
from ..deps import require_role
from ..workflow import document_states
from .consolidated import _draft

logger = logging.getLogger("ngsqc.mail")
router = APIRouter(prefix="/api/mail", tags=["mail"])

HEADS = require_role("bioinfo_head", "primary_head")
STALE_CLAIM = timedelta(minutes=5)  # a "sending" claim older than this is a crashed attempt


def _utc(dt):
    return dt if dt is None or dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _current_approval(run: models.Run):
    """The head approval of the consolidated Excel that currently stands (None if withdrawn)."""
    excel = document_states(run.history)["excel"]
    return excel["decision"] if excel["state"] == "approved" else None


def _completed_run(db: Session, run_number: str) -> models.Run:
    """The run, once a head's approval of its consolidated Excel stands."""
    run = db.query(models.Run).filter(models.Run.run_number == run_number).first()
    if not run:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Run not found")
    if _current_approval(run) is None:
        raise HTTPException(status.HTTP_409_CONFLICT,
                            "The report can be sent only once a head has approved the consolidated Excel")
    return run


def _approver(run: models.Run) -> dict:
    """The head whose approval of the consolidated Excel stands."""
    last = _current_approval(run)
    return {"role": last.actor_role, "name": last.actor_name} if last else {}


def _mail_row(db: Session, run: models.Run) -> models.RunMail:
    row = db.query(models.RunMail).filter(models.RunMail.run_id == run.id).first()
    if row:
        # A mail sent before the approval was reverted / the run was sent back belongs to the old
        # approval. The run has been approved again since, so the report is unsent again.
        approval = _current_approval(run)
        if row.state == "sent" and row.sent_at and approval is not None \
                and _utc(approval.created_at) > _utc(row.sent_at):
            logger.info("Report mail for %s re-opened: approval was reverted after it was sent", run.run_number)
            row.state, row.sent_at, row.error, row.claimed_at = "pending", None, None, None
            db.commit()
        return row
    row = models.RunMail(run_id=run.id, state="pending")
    db.add(row)
    try:
        db.commit()
    except IntegrityError:  # a concurrent request created it first
        db.rollback()
        row = db.query(models.RunMail).filter(models.RunMail.run_id == run.id).first()
    return row


def _status_out(row: models.RunMail) -> dict:
    return {
        "state": row.state, "sent_at": row.sent_at, "to": row.to_addr, "error": row.error,
        "approved_by_role": row.approved_by_role, "approved_by_name": row.approved_by_name,
        "initiated_by_role": row.initiated_by_role, "initiated_by_name": row.initiated_by_name,
    }


def _qc_summary(run: models.Run):
    """Stage-wise QC summary of the approved consolidated Excel (the same one the PDF and the Summary tab show).
    None when it cannot be built — the report is sent without it rather than not at all."""
    from .runs import _submitted_excel
    att = _submitted_excel(run)
    if att is None:
        return None
    try:
        return qc_summary.build(att.stored_path)
    except Exception:  # noqa: BLE001
        logger.warning("QC summary for %s could not be built for the report mail", run.run_number, exc_info=True)
        return None


def _pdf_summary(run: models.Run, edits: dict | None):
    """The PDF's QC Summary page as (kind, runs) lines; None when it cannot be built."""
    from .runs import _submitted_excel
    att = _submitted_excel(run)
    if att is None:
        return None
    try:
        return run_pdf._summary_items(run_pdf.summary_plan(run.run_number, att.stored_path, edits))
    except Exception:  # noqa: BLE001 - the mail then keeps the stage-wise sentences
        logger.warning("PDF summary for %s could not be built for the report mail", run.run_number, exc_info=True)
        return None


def _report(db: Session, run: models.Run):
    draft = _draft(db, run, required=False)
    if draft is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "This run has no consolidated data to report on")
    report = mail_report.build_report(run, draft, _approver(run))
    edits = json.loads(draft.data_json or "{}").get("summary_edits")
    report["qc_summary"] = qc_summary.apply_edits(_qc_summary(run), edits)
    report["summary_items"] = _pdf_summary(run, edits)
    return report, mail_report.render_html(report), mail_report.render_text(report)


@router.get("/report/{run_number}")
def report_preview(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(HEADS)):
    run = _completed_run(db, run_number)
    report, html, _ = _report(db, run)
    row = _mail_row(db, run)
    return {
        "run_number": run.run_number,
        "to": config.RUN_REPORT_EMAIL,
        "from": config.SMTP_FROM,
        "subject": report["subject"],
        "html": html,
        "configured": bool(config.SMTP_HOST) and bool(config.RUN_REPORT_EMAIL),
        "approver": report["approver"],
        "attention": report["attention"],
        "mail": _status_out(row),
    }


@router.post("/report/{run_number}/send")
def report_send(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(HEADS)):
    run = _completed_run(db, run_number)
    to = config.RUN_REPORT_EMAIL
    if not config.SMTP_HOST or not to:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Mail is not configured on this server (SMTP_HOST / recipient missing)")
    report, html, text = _report(db, run)
    row = _mail_row(db, run)
    approver = report["approver"]

    # Atomic claim: only one request can move pending/failed (or a stale claim) to "sending",
    # so double clicks and both heads acting at once can never send two mails.
    now = datetime.now(timezone.utc)
    claimed = (
        db.query(models.RunMail)
        .filter(models.RunMail.id == row.id)
        .filter((models.RunMail.state.in_(["pending", "failed"])) | (
            (models.RunMail.state == "sending") & (models.RunMail.claimed_at < now - STALE_CLAIM)))
        .update({
            "state": "sending", "claimed_at": now, "error": None, "to_addr": to, "subject": report["subject"],
            "approved_by_role": approver.get("role"), "approved_by_name": approver.get("name"),
            "initiated_by_role": user.role, "initiated_by_name": user.full_name,
        }, synchronize_session=False)
    )
    db.commit()
    if not claimed:
        db.refresh(row)
        msg = "This report has already been sent." if row.state == "sent" else "This report is already being sent."
        raise HTTPException(status.HTTP_409_CONFLICT, msg)

    try:
        email_notify.send_user_email([to], [], report["subject"], text, html=html)
    except RuntimeError as exc:
        db.query(models.RunMail).filter(models.RunMail.id == row.id).update({"state": "failed", "error": str(exc)})
        db.commit()
        logger.warning("Report mail for %s failed (%s by %s)", run.run_number, user.role, user.username)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc))
    db.query(models.RunMail).filter(models.RunMail.id == row.id).update({"state": "sent", "sent_at": datetime.now(timezone.utc)})
    db.commit()
    db.refresh(row)
    logger.info("Report mail for %s sent by %s (%s) to %s", run.run_number, user.username, user.role, to)
    return {"ok": True, "mail": _status_out(row)}
