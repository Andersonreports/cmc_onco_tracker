
from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

import exome_notifications
import exome_teams
import reports_client
from exome_roles import (can_edit, can_upload, forbidden, require_tracker_access,
                         role_for, username_for)

router = APIRouter(prefix="/exome-tracker/api", dependencies=[Depends(require_tracker_access)])

class ReportIn(BaseModel):
    sno: str = ""
    name: str = ""
    test: str = ""
    gen_id: str = ""
    and_id: str = ""
    client: str = ""
    tat: str = ""
    rep_exp: str = ""
    cnv_status: str = ""
    analyst: str = ""
    analyst_raw: str = ""
    assign_date: str = ""
    ana_date: str = ""
    pri_rev: str = ""
    final: str = ""
    couple_id: str = ""
    remarks: str = ""
    report_release_date: str = ""
    received_date: str = ""
    history: str = ""
    bioinfo_time: str = ""
    last_updated_by: str = ""
    run_text: str = ""
    is_priority: bool = False
    is_reanalysis: bool = False
    visible: bool = True


class ReportEditIn(BaseModel):
    gen_id: str = ""
    and_id: str = ""
    rep_exp: str = ""
    tat: str = ""
    received_date: str = ""


class BulkReceivedIn(BaseModel):
    id: list[str]
    received_date: str


class BulkReviewerIn(BaseModel):
    id: list[str]
    pri_rev: str


class BulkApplyIn(BaseModel):
    id: list[str]
    report_release_date: str = ""
    remarks: str = ""
    final: str = ""
    cnv_status: str = ""


class NotificationsReadIn(BaseModel):
    ids: list[str] | None = None


class MonthIn(BaseModel):
    year: int
    month: str


class TeamIn(BaseModel):
    leader: str
    team: str = ""
    color: str = "#94a3b8"
    target: int = 40
    startsFrom: MonthIn | None = None
    retiredAfter: MonthIn | None = None


@router.get("/teams")
def get_teams():
    return {"teams": exome_teams.load()}


@router.put("/teams")
def put_teams(teams: list[TeamIn], request: Request):
    if role_for(request) != "admin":
        return forbidden("Only admins can manage teams")
    cleaned = []
    seen = set()
    for t in teams:
        leader = t.leader.strip()
        if not leader:
            return JSONResponse({"error": "Every team needs a leader name"}, status_code=422)
        if leader.lower() in seen:
            return JSONResponse({"error": f"{leader} is listed twice"}, status_code=422)
        seen.add(leader.lower())
        item = t.model_dump(exclude_none=True)
        item["leader"], item["team"] = leader, t.team.strip()
        cleaned.append(item)
    exome_teams.save(cleaned)
    return {"teams": cleaned}


@router.get("/notifications")
def list_notifications(request: Request):
    return exome_notifications.for_user(username_for(request), role_for(request))


@router.post("/notifications/read")
def read_notifications(payload: NotificationsReadIn, request: Request):
    exome_notifications.mark_read(username_for(request), role_for(request), payload.ids)
    return {"ok": True}


@router.get("/reports")
def list_reports(request: Request, fresh: bool = False):
    """The page polls this every 30 s. A tab that already has the current list
    sends its ETag back and gets an empty 304; ?fresh=1 (sent right after a
    save) skips the shared copy so the change shows at once."""
    body, etag = reports_client.list_snapshot(0 if fresh else reports_client.LIST_CACHE_SECONDS)
    headers = {"ETag": etag, "Cache-Control": "no-cache"}
    if etag in request.headers.get("if-none-match", ""):
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="application/json", headers=headers)


def _stamped(report: ReportIn, request: Request) -> dict:
    payload = report.model_dump()
    payload["last_updated_by"] = payload.get("last_updated_by") or username_for(request)
    return payload


@router.post("/reports")
def create_report(report: ReportIn, request: Request):
    if not can_upload(request):
        return forbidden()
    return reports_client.create_report(_stamped(report, request))


@router.put("/reports/bulk-apply")
def bulk_apply(payload: BulkApplyIn, request: Request):
    """Release-panel bulk action: apply whichever fields were filled in.

    Any subset of date/remark/clinical reviewer/CNV status may be set — the
    user isn't required to fill all of them to apply to the selected batch.
    """
    if not can_edit(request):
        return forbidden()
    if not payload.id:
        return JSONResponse({"error": "No valid report ids provided"}, status_code=400)

    changes = {}
    if payload.report_release_date.strip():
        changes["report_release_date"] = payload.report_release_date.strip()
    if payload.remarks.strip():
        changes["remarks"] = payload.remarks.strip()
    if payload.final.strip():
        changes["final"] = payload.final.strip()
    if payload.cnv_status.strip():
        changes["cnv_status"] = payload.cnv_status.strip()
    if not changes:
        return JSONResponse({"error": "Fill in at least one field to apply"}, status_code=400)

    count = reports_client.bulk_apply(payload.id, changes, username_for(request))
    if "report_release_date" in changes or "remarks" in changes:
        _trigger_cmc_release_sync()
    return {"ok": True, "count": count}


@router.put("/reports/bulk-received")
def bulk_received(payload: BulkReceivedIn, request: Request):
    """Received-date panel: back-fill the day the lab got a batch of samples
    that were added before the received date was captured. Either duty may do
    it — the Primary team receives the samples, the lead tidies records.
    """
    if not (can_edit(request) or can_upload(request)):
        return forbidden()
    date = payload.received_date.strip()
    if not date:
        return JSONResponse({"error": "received_date is required"}, status_code=400)
    if not payload.id:
        return JSONResponse({"error": "No valid report ids provided"}, status_code=400)

    count = reports_client.bulk_received(payload.id, date, username_for(request))
    return {"ok": True, "count": count}


@router.put("/reports/bulk-reviewer")
def bulk_reviewer(payload: BulkReviewerIn, request: Request):
    """Allocation: hand a batch of samples to one reviewer in a single pass.

    The reviewer is what the tracker counts workload by, so this is also what
    moves the samples onto that person's plate.
    """
    if not can_edit(request):
        return forbidden()
    reviewer = payload.pri_rev.strip()
    if not reviewer:
        return JSONResponse({"error": "pri_rev is required"}, status_code=400)
    if not payload.id:
        return JSONResponse({"error": "No valid report ids provided"}, status_code=400)

    count = reports_client.bulk_reviewer(payload.id, reviewer, username_for(request))
    return {"ok": True, "count": count}


def _trigger_cmc_release_sync() -> None:
    """CMC Sample Tracking shows a subset of these same samples (by Anderson
    ID) and would otherwise need this same release date / remark entered a
    second time; let it pick this one up right away instead of waiting for
    its own periodic poll. Best-effort — never lets a CMC-side problem
    affect this tracker's own save.
    """
    try:
        import cmc_sample_tracking
        cmc_sample_tracking.trigger_exome_sync_async()
    except Exception as e:
        print(f"[exome_api] CMC sync not triggered ({type(e).__name__}: {e})")


@router.put("/reports/bulk-edit")
def bulk_edit(reports: list[ReportEditIn], request: Request):
    """Primary team's day-2 pass: match existing samples by Gen ID / Anderson
    ID and fill in whichever of Repeat Expansion / TAT / Received Date the
    sheet carries.
    """
    if not can_upload(request):
        return forbidden()
    if not reports:
        return {"ok": True, "count": 0, "unmatched": []}
    result = reports_client.bulk_edit(
        [r.model_dump() for r in reports], username_for(request))
    return {"ok": True, **result}


@router.put("/reports/{report_id}")
def update_report(
    report_id: str,
    report: ReportIn,
    request: Request,
):
    if not can_edit(request):
        return forbidden()
    try:
        prev = reports_client.get_report(report_id) or {}
        previous = prev.get("pri_rev", "")
        previous_remarks = prev.get("remarks", "")
    except reports_client.ReportsAPIError:
        # Couldn't read the prior row — fall back to values that suppress a false
        # "transferred"/"flagged" alert rather than firing one on a stale guess.
        previous = report.pri_rev
        previous_remarks = report.remarks
    doc = reports_client.update_report(report_id, _stamped(report, request))
    print(f"[exome_api] PUT /reports/{report_id} returning: {doc}")
    if doc is None:
        return JSONResponse({"error": "Report not found"}, status_code=404)
    reports_client._notify([(doc, previous, doc.get("pri_rev", ""))])
    reports_client._notify_flags([(doc, previous_remarks, doc.get("remarks", ""))])
    if report.report_release_date.strip() or report.remarks.strip():
        _trigger_cmc_release_sync()
    return doc


@router.delete("/reports/{report_id}")
def delete_report(report_id: str):
    """No sample leaves the tracker from here.

    Cancelling used to hide a sample by clearing IT's visible flag, which is
    unrecoverable from this side — one stray click and a run's sample was gone
    from every list. A sample called off is recorded in its remarks instead,
    which keeps the row readable and its history intact.
    """
    return JSONResponse(
        {"error": "Samples cannot be deleted. Record the cancellation in the "
                  "sample's remarks instead."},
        status_code=405,
    )


@router.post("/reports/bulk-add")
def bulk_add(reports: list[ReportIn], request: Request):
    if not can_upload(request):
        return forbidden()
    if not reports:
        return {"ok": True, "count": 0}
    count = reports_client.bulk_add([_stamped(r, request) for r in reports])
    return {"ok": True, "count": count}
