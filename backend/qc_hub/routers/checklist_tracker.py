"""Post-processing -> Checklist tracker (who did each step of the checklist for each sample) and the
Checklist automation (the checklist form filled from the run's QC data, as a PDF).
See app/checklist_tracker.py for what is stored and printed."""
import io
import json
import logging
import re
import zipfile
from datetime import date
from typing import Dict, List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from fastapi.responses import Response
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .. import checklist_tracker as T
from .. import consolidated as C
from .. import models
from .. import tat_sheet as TS
from ..config import org_data_dir
from ..database import get_db
from ..shared_export import save_export
from ..tenancy import DEFAULT_ORG, current_org
from . import consolidated as CR

router = APIRouter(prefix="/api/runs/{run_number}/consolidated/checklist-tracker", tags=["checklist-tracker"])
overview_router = APIRouter(prefix="/api/checklist-tracker", tags=["checklist-tracker"])
log = logging.getLogger(__name__)

EXTRA_KEYS = [k for k, _ in C.CHECKLIST_EXTRA]
EXTRA_LABEL = dict(C.CHECKLIST_EXTRA)


def _store(data: dict) -> dict:
    ct = data.setdefault("checklist_tracker", {})
    ct.setdefault("rows", {})      # {sample_id: {field: value, "<field>_at": DD-MM-YYYY}}
    ct.setdefault("defaults", {})  # {assembly, bed}: the two values the template prints for every sample
    return ct


def _context(run: models.Run, d: models.ConsolidatedDraft):
    al, data = CR._samples(d), CR._data(d)
    tv = CR._tat_view(run, d)  # TAT / raw data received / couple / trio, and who is on the sheet at all
    tat_by = {r["sample_id"]: r for r in tv["rows"]}
    ct = _store(data)
    defaults = {**T.DEFAULTS, **{k: v for k, v in ct["defaults"].items() if v is not None}}
    ordered = [s for s in C.ordered_samples(al["samples"], data["sample_info"]) if s["sample_id"] in tat_by]
    return al, data, tv, tat_by, ct, defaults, ordered


def _effective(stored: dict, tat_row: dict, info: dict) -> dict:
    """Tracker value, else the one the run's data already has (TAT sheet / Sample Info)."""
    out = {k: stored.get(k) or "" for k in T.ALL_KEYS}
    out["raw_received"] = out["raw_received"] or tat_row.get("received") or ""
    out["tat"] = out["tat"] or tat_row.get("tat") or ""
    out["repeat"] = out["repeat"] or info.get("repeat_results") or ""
    return out


def _view(run: models.Run, d: models.ConsolidatedDraft) -> dict:
    al, data, tv, tat_by, ct, defaults, ordered = _context(run, d)
    statuses = CR._checklist_statuses(d)
    reasons = CR._checklist_fail_reasons(d, statuses)
    rows = []
    for s in ordered:
        sid = s["sample_id"]
        stored = ct["rows"].get(sid) or {}
        info = data["sample_info"].get(sid) or {}
        tr = tat_by[sid]
        done = sum(1 for k in T.PEOPLE_KEYS if stored.get(k))
        rows.append({
            "sample_id": sid, "anderson_id": s.get("anderson_id"), "sample_name": s.get("sample_name"),
            "gen_id": info.get("gen_id"), "test": info.get("test"), "status": statuses.get(sid),
            "reason": reasons.get(sid, ""),
            "gender": [info.get("gender_trf") or "", info.get("gender_igv") or ""],
            "extra": {k: (data["checklist_extra"].get(sid) or {}).get(k) or "" for k in EXTRA_KEYS},
            "values": _effective(stored, tr, info),
            "auto": {"raw_received": tr.get("received") or "", "tat": tr.get("tat") or "", "repeat": info.get("repeat_results") or ""},
            "downloaded": ct.get("downloads", {}).get(sid),
            "stamps": {k: stored.get(k + "_at") for k in T.PEOPLE_KEYS if stored.get(k) and stored.get(k + "_at")},
            "done": done, "total": len(T.PEOPLE_KEYS),
            "state": "complete" if done == len(T.PEOPLE_KEYS) else "in_progress" if done else "not_started",
        })
    return {
        "run_number": run.run_number, "run_no": tv["run_no"], "defaults": defaults,
        "people": [{"key": k, "label": lbl, "group": g} for k, lbl, g in T.PEOPLE], "groups": T.GROUPS,
        "rows": rows, "failed": tv["failed"],
        "counts": {st: sum(1 for r in rows if r["state"] == st) for st in ("not_started", "in_progress", "complete")},
    }


@router.get("")
def get_tracker(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    run = CR._run(db, run_number)
    return _view(run, CR._draft(db, run))


class TrackerBody(BaseModel):
    defaults: Optional[Dict[str, str]] = None
    rows: List[dict] = []  # {sample_id, fields?: {key: value}, form?: {key: value}} — only what changed; "" clears one


def _clean(key: str, value) -> str:
    v = str(value or "").strip()
    if len(v) > T.LIMITS.get(key, T.DEFAULT_LIMIT):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{key} is limited to {T.LIMITS.get(key, T.DEFAULT_LIMIT)} characters")
    if key in T.DATE_KEYS and v:  # typed by hand: day first, stored as DD-MM-YYYY
        dt = TS._date(v.replace("/", "-").replace(".", "-"))
        if not dt:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"'{v}' is not a date; use DD-MM-YYYY")
        v = TS.fmt(dt)
    if key == "project_gender" and v and T.gender_word(v) == "":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Gender must be Male or Female")
    if key == "project_gender" and v:
        v = T.gender_word(v)
    return re.sub(r"\s+", " ", v)


def _apply_form(row: dict, form: dict):
    """Per-sample edits of the printed form's own fields (see T.OVERRIDE_KEYS); "" gives the generated value back."""
    ov = row.setdefault("form", {})
    for key, value in form.items():
        if key not in T.OVERRIDE_KEYS:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"'{key}' cannot be edited here")
        v = re.sub(r"\s+", " ", str(value or "").strip())
        if len(v) > T.DEFAULT_LIMIT + 20:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{key} is limited to {T.DEFAULT_LIMIT + 20} characters")
        if key in T.GENDER_FORM_KEYS and v:
            if not T.gender_word(v):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "Gender must be Male or Female")
            v = T.gender_word(v)
        if key in T.YES_NO_FORM_KEYS and v:
            if v.lower() not in ("yes", "no"):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "Choose Yes or No")
            v = v.capitalize()
        if key == "family" and v:
            match = next((c for c in T.FAMILY_CHOICES if c.lower() == v.lower()), None)
            if not match:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "Family must be Single, Couple or Trio")
            v = match
        if key in T.STATUS_FORM_KEYS and v:
            if v.upper() not in ("PASS", "FAIL"):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "md5sum status must be PASS or FAIL")
            v = v.upper()
        if v:
            ov[key] = v
        else:
            ov.pop(key, None)
    if not ov:
        row.pop("form", None)


def _apply(ct: dict, sid: str, fields: dict, form: Optional[dict] = None):
    row = ct["rows"].setdefault(sid, {})
    if form:
        _apply_form(row, form)
    today = date.today().strftime("%d-%m-%Y")
    for key, value in fields.items():
        if key not in T.ALL_KEYS:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown field '{key}'")
        v = _clean(key, value)
        before = row.get(key) or ""
        if v:
            row[key] = v
        else:
            row.pop(key, None)
        if key in T.PEOPLE_KEYS:  # when a step got its name: the date it was filled in
            if v and v != before:
                row[key + "_at"] = today
            elif not v:
                row.pop(key + "_at", None)
    if not row:
        ct["rows"].pop(sid, None)


@router.put("")
def save_tracker(run_number: str, body: TrackerBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    run = CR._run(db, run_number)
    d = CR._draft(db, run)
    data = CR._data(d)
    ct = _store(data)
    ids = {s["sample_id"] for s in CR._samples(d)["samples"]}
    if body.defaults is not None:
        for k, v in body.defaults.items():
            if k not in T.DEFAULTS:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown default '{k}'")
            v = re.sub(r"\s+", " ", str(v or "").strip())
            if len(v) > 60:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{k} is limited to 60 characters")
            ct["defaults"][k] = v if v else None  # empty = back to the template's value
        ct["defaults"] = {k: v for k, v in ct["defaults"].items() if v}
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        _apply(ct, sid, row.get("fields") or {}, row.get("form") or {})
    CR._save(db, d, data, user)
    return _view(run, d)


@router.post("/upload")
async def upload_dates(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                       user: models.User = Depends(CR.readers)):
    """Excel / CSV with Anderson ID (or Gen_ID / Sample ID) and any of Sample Receive Date, TAT, Repeat Expansion,
    Raw Data Receive Date. Matched samples get those values; blank cells change nothing."""
    run = CR._run(db, run_number)
    d = CR._draft(db, run)
    raw = await CR._read_upload(file)
    data = CR._data(d)
    ct = _store(data)
    al = CR._samples(d)
    try:
        rows = TS._rows(raw, file.filename or "")
        res = T.parse_upload(rows, al["samples"], data["sample_info"])
    except T.UploadError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e))
    except Exception:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "This file could not be read. Upload an .xlsx, .csv or .tsv file.")
    for sid, fields in res["rows"].items():
        _apply(ct, sid, fields)
    if res["rows"]:
        CR._save(db, d, data, user)
    return {"upload": {k: res[k] for k in ("stats", "unmatched", "problems")}, "view": _view(run, d)}


def _forms(run: models.Run, d: models.ConsolidatedDraft, sample_ids: Optional[List[str]] = None) -> Dict[str, dict]:
    al, data, tv, tat_by, ct, defaults, ordered = _context(run, d)
    want = set(sample_ids) if sample_ids is not None else None
    out = {}
    for s in ordered:
        if want is not None and s["sample_id"] not in want:
            continue
        sid = s["sample_id"]
        stored = ct["rows"].get(sid) or {}
        out[sid] = {**T.form_values(tv["run_no"], s, data, tat_by[sid], stored, defaults), **(stored.get("form") or {})}
    return out


@router.get("/form")
def get_forms(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """What the automation fills in for every sample, for the preview."""
    run = CR._run(db, run_number)
    d = CR._draft(db, run)
    forms = _forms(run, d)
    ct = _store(CR._data(d))
    edited = {sid: r["form"] for sid, r in ct["rows"].items() if r.get("form")}  # keys changed by hand, per sample
    return {"edited": edited, "fields": [{"key": k, "label": lbl, "section": sec} for k, lbl, sec in T.AUTO_FIELDS], "forms": forms}


class PdfBody(BaseModel):
    sample_ids: Optional[List[str]] = None  # None = every sample
    preview: bool = False  # only looked at on screen: no copy goes to the shared drive


def _pdf(db: Session, user: models.User, run: models.Run, d: models.ConsolidatedDraft, sample_ids: Optional[List[str]], keep: bool = True):
    forms = _forms(run, d, sample_ids)
    if not forms:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No samples to print")
    pdf = T.build_pdf(list(forms.values()), letterhead=current_org.get() == DEFAULT_ORG)  # Anderson's paper only
    first = next(iter(forms.values()))
    stem = first["anderson_id"] if len(forms) == 1 and first["anderson_id"] else first["run_no"] or run.run_number
    name = re.sub(r'[\\/:*?"<>|]+', "_", f"{stem} - Checklist").strip() + ".pdf"
    if keep:
        save_export(pdf, name, run.run_number)
        CR.mark_downloaded(db, d, user, list(forms))
    return pdf, name


@router.post("/pdf")
def checklist_pdf(run_number: str, body: PdfBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """The filled-in checklist form (two pages per sample) as one PDF; a download is also kept on the shared drive."""
    run = CR._run(db, run_number)
    pdf, name = _pdf(db, user, run, CR._draft(db, run), body.sample_ids, keep=not body.preview)
    return Response(pdf, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{name}"'})


# --------------------------------------------------------------------------- dashboard (every run)

def _run_state(counts: dict) -> str:
    total = sum(counts.values())
    if total and counts["complete"] == total:
        return "complete"
    return "not_started" if not counts["in_progress"] and not counts["complete"] else "in_progress"


def _all_views(db: Session) -> List[dict]:
    """The tracker view of every run that has a RAW Excel, newest activity first. A run that cannot be read
    is skipped (and logged) so one bad run never empties the dashboard."""
    runs = {r.id: r for r in db.query(models.Run).all()}
    out = []
    for d in sorted(db.query(models.ConsolidatedDraft).all(), key=lambda x: str(x.updated_at or x.standard_al_at or ""), reverse=True):
        run = runs.get(d.run_id)
        if run is None:
            continue
        try:
            out.append(_view(run, d))
        except Exception:
            log.exception("Checklist dashboard: run %s skipped", run.run_number)
    return out


# Tracker stages: the hand-over of the printed checklist, then the nine steps of the form. (key, label, kind)
HANDOVER = [("collected_by", "Checklist given to GA", "name"), ("received", "Checklist received", "name"),
            ("project_file_status", "Project file status", "yes_no")]
STAGES = HANDOVER + [(k, lbl, "step") for k, lbl, _ in T.PEOPLE]


def _stage_value(row: dict, key: str) -> str:
    return row["extra"].get(key, "") if key in EXTRA_KEYS else row["values"].get(key) or ""


def _stage_done(row: dict, key: str, kind: str) -> bool:
    v = _stage_value(row, key)
    return v == "Yes" if kind == "yes_no" else bool(v)


def _stage_counts(rows: List[dict]) -> dict:
    return {k: {"done": sum(_stage_done(r, k, kind) for r in rows), "no": sum(_stage_value(r, k) == "No" for r in rows)}
            for k, _, kind in STAGES}


def _qc(status_text) -> str:
    s = str(status_text or "").strip().upper()
    return "PASS" if s.startswith("PASS") else "FAIL" if s else ""


@overview_router.get("/dashboard")
def dashboard(db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Run-wise and sample-wise totals of the checklist tracker, with one row per sample for filtering."""
    runs, samples = [], []
    for v in _all_views(db):
        qc = [_qc(r["status"]) for r in v["rows"]]
        runs.append({
            "run_number": v["run_number"], "run_no": v["run_no"], "samples": len(v["rows"]), "counts": v["counts"],
            "state": _run_state(v["counts"]), "qc_pass": qc.count("PASS"), "qc_fail": qc.count("FAIL"),
            "stage_counts": _stage_counts(v["rows"]),
        })
        for r, q in zip(v["rows"], qc):
            samples.append({
                "run_number": v["run_number"], "sample_id": r["sample_id"], "anderson_id": r["anderson_id"],
                "sample_name": r["sample_name"], "gen_id": r["gen_id"], "test": r["test"], "qc": q,
                "status": r["status"] or "", "reason": r["reason"], "gender": r["gender"],
                "state": r["state"], "done": r["done"], "total": r["total"], "values": r["values"], "stamps": r["stamps"],
                "extra": r["extra"], "downloaded": r["downloaded"],
            })
    return {
        "people": [{"key": k, "label": lbl, "group": g} for k, lbl, g in T.PEOPLE],
        "stages": [{"key": k, "label": lbl, "kind": kind} for k, lbl, kind in STAGES],
        "extra_labels": EXTRA_LABEL, "team": _team(),
        "runs": runs, "samples": samples,
    }


class ExportBody(BaseModel):
    selection: Optional[Dict[str, Optional[List[str]]]] = None  # {run_number: [sample_id] | None (whole run)}; None = everything


HEAD_FILL = PatternFill("solid", fgColor="1F4E79")
DETAILS = [("receive_date", "Sample Receive Date"), ("raw_received", "Raw Data Receive Date"), ("tat", "TAT"),
           ("repeat", "Repeat Expansion"), ("project_gender", "Project file gender")]


def _sheet(ws, header: List[str], rows: List[list]):
    ws.append(header)
    for c in ws[1]:
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = HEAD_FILL
        c.alignment = Alignment(wrap_text=True, vertical="center")
    for r in rows:
        ws.append(r)
    ws.freeze_panes = "A2"
    if rows:
        ws.auto_filter.ref = f"A1:{get_column_letter(len(header))}{len(rows) + 1}"
    for i, h in enumerate(header, 1):
        width = max([len(str(h))] + [len(str(r[i - 1] or "")) for r in rows[:300]])
        ws.column_dimensions[get_column_letter(i)].width = min(max(width + 2, 10), 40)


# The form's fields that DETAILS does not already list.
FORM_COLUMNS = [(k, lbl) for k, lbl, _ in T.AUTO_FIELDS if k not in dict(DETAILS)]


def _workbook(views: List[dict], selection: Optional[dict], forms: Dict[str, Dict[str, dict]]) -> bytes:
    people = [(k, lbl) for k, lbl, _ in T.PEOPLE]
    run_rows, sample_rows = [], []
    for v in views:
        want = None if selection is None else selection.get(v["run_number"], False)
        if want is False:
            continue
        rows = [r for r in v["rows"] if want is None or r["sample_id"] in set(want)]
        if not rows:
            continue
        counts = {st: sum(1 for r in rows if r["state"] == st) for st in ("not_started", "in_progress", "complete")}
        qc = [_qc(r["status"]) for r in rows]
        run_rows.append([v["run_number"], v["run_no"], len(rows), counts["complete"], counts["in_progress"], counts["not_started"],
                         qc.count("PASS"), qc.count("FAIL"), STATE_LABEL[_run_state(counts)]])
        for r, q in zip(rows, qc):
            val, form = r["values"], forms[v["run_number"]].get(r["sample_id"]) or {}
            sample_rows.append(
                [v["run_number"], v["run_no"], r["anderson_id"], r["sample_name"], r["gen_id"], r["test"], q]
                + [form.get("client") or ""] + [form.get(k) or "" for k, _ in FORM_COLUMNS]
                + [val.get(k) or "" for k, _ in DETAILS]
                + [val.get(k) or "" for k, _ in people]
                + [r["stamps"].get(k) or "" for k, _ in people]
                + [r["extra"].get(k) or "" for k in EXTRA_KEYS]
                + [f'{r["done"]}/{r["total"]}', STATE_LABEL[r["state"]]]
            )
    wb = Workbook()
    ws = wb.active
    ws.title = "Samples"
    _sheet(ws, ["Run", "Run No", "Anderson ID", "Sample Name", "Gen ID", "Test", "QC Status", "Client"]
           + [lbl for _, lbl in FORM_COLUMNS] + [lbl for _, lbl in DETAILS] + [lbl for _, lbl in people]
           + [f"{lbl} (filled on)" for _, lbl in people] + [EXTRA_LABEL[k] for k in EXTRA_KEYS] + ["Steps done", "Checklist"], sample_rows)
    _sheet(wb.create_sheet("Runs"), ["Run", "Run No", "Samples", "Complete", "In progress", "Not started", "QC pass", "QC fail", "Checklist"], run_rows)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


STATE_LABEL = {"not_started": "Not started", "in_progress": "In progress", "complete": "Complete"}


@overview_router.post("/export")
def export_checklists(body: ExportBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Excel of the checklists: one sheet with a row per sample (every field of the form, who did each step, when,
    the hand-over) and one with a row per run.
    `selection` limits it to chosen samples / whole runs."""
    sel = body.selection
    views = _all_views(db)
    if sel is not None:
        views = [v for v in views if v["run_number"] in sel]
    forms, drafts = {}, []
    for v in views:
        run = CR._run(db, v["run_number"])
        d = CR._draft(db, run)
        ids = None if sel is None else sel[v["run_number"]]
        forms[v["run_number"]] = _forms(run, d, ids)
        drafts.append((d, list(forms[v["run_number"]])))
    if not any(forms.values()):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No checklists to export")
    data = _workbook(views, sel, forms)
    one = len(views) == 1
    name = re.sub(r'[\\/:*?"<>|]+', "_", f"Checklist tracker - {views[0]['run_number'] if one else 'all runs'} - {date.today():%d.%m.%Y}") + ".xlsx"
    save_export(data, name, views[0]["run_number"] if one else None)
    for d, ids in drafts:
        CR.mark_downloaded(db, d, user, ids)
    return Response(data, media_type=CR.XLSX_TYPE, headers={"Content-Disposition": f'attachment; filename="{name}"'})


OVERVIEW_HEAD = ["Run", "Total Checklists", "Downloaded", "Checklist Given To", "Checklist Received", "Checklist Not Received"]


def _overview_row(run_number: str, rows: List[dict]) -> list:
    total = len(rows)
    received = sum(bool(r["extra"].get("received")) for r in rows)
    return [run_number, total, sum(bool(r["downloaded"]) for r in rows), sum(bool(r["extra"].get("collected_by")) for r in rows),
            received, total - received]


SAMPLE_HEAD = (["Run", "Anderson ID", "Gen ID", "Sample Name", "Test", "QC Status", "Downloaded", "Downloaded on", "Downloaded by",
                "Checklist Given To", "Checklist Received", "Received By", "Project File Status"]
               + [lbl for _, lbl, _ in T.PEOPLE])


def _sample_row(run_number: str, r: dict) -> list:
    x, got = r["extra"], r["downloaded"] or {}
    return [
        run_number, r["anderson_id"], r["gen_id"], r["sample_name"], r["test"], _qc(r["status"]),
        "Yes" if got else "No", got.get("on") or "", got.get("by") or "", x.get("collected_by") or "",
        "Received" if x.get("received") else "Not received", x.get("received") or "",
        x.get("project_file_status") or "",
    ] + [r["values"].get(k) or "" for k in T.PEOPLE_KEYS]


class ListBody(BaseModel):
    title: str
    selection: Dict[str, List[str]]  # {run_number: [sample_id]}


@overview_router.post("/list-export")
def export_list(body: ListBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """The samples behind one of the tracker's counts, as Excel. A list, not the checklists, so nothing is
    marked as downloaded."""
    rows = []
    for v in _all_views(db):
        want = set(body.selection.get(v["run_number"], []))
        rows += [_sample_row(v["run_number"], r) + [C.reason_cell(r["status"], r["reason"])] for r in v["rows"] if r["sample_id"] in want]
    if not rows:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No samples to export")
    wb = Workbook()
    ws = wb.active
    ws.title = "Samples"
    _sheet(ws, SAMPLE_HEAD + ["Reason for fail"], rows)
    buf = io.BytesIO()
    wb.save(buf)
    name = re.sub(r'[\\/:*?"<>|]+', "_", f"Checklists - {body.title[:80]} - {date.today():%d.%m.%Y}") + ".xlsx"
    save_export(buf.getvalue(), name, None)
    return Response(buf.getvalue(), media_type=CR.XLSX_TYPE, headers={"Content-Disposition": f'attachment; filename="{name}"'})


@overview_router.get("/dashboard-export")
def export_dashboard(db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Everything on the Checklist Tracker, as Excel: the run view and the sample view."""
    views = _all_views(db)
    if not any(v["rows"] for v in views):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No checklists to export")
    every = [r for v in views for r in v["rows"]]
    wb = Workbook()
    ws = wb.active
    ws.title = "Run view"
    _sheet(ws, OVERVIEW_HEAD, [_overview_row(v["run_number"], v["rows"]) for v in views] + [_overview_row("Total", every)])
    _sheet(wb.create_sheet("Sample view"), SAMPLE_HEAD, [_sample_row(v["run_number"], r) for v in views for r in v["rows"]])
    buf = io.BytesIO()
    wb.save(buf)
    name = f"Checklist tracker dashboard - {date.today():%d.%m.%Y}.xlsx"
    save_export(buf.getvalue(), name, None)
    return Response(buf.getvalue(), media_type=CR.XLSX_TYPE, headers={"Content-Disposition": f'attachment; filename="{name}"'})


# --------------------------------------------------------------------------- team list, hand-over details

# Anderson's names until the list is saved from the "Team members" dialog.
DEFAULT_TEAM = [
    "Naveen Kumar", "Sanjai", "Diwakar M", "Raghavi Baskaran", "Dhivya",
    "Vignesh V", "Sanjay Kumar", "Dhanushkumar", "Gayathri S", "Shruti H",
    "Vikramadhithya", "Nivedhana R", "Tamilarasu Pandian V", "Sethupathy S", "Tarakesh K",
    "Mohammed Muddassir", "Dr. Subashini M", "Chandravamshi", "Nikhil Arjun", "Dr. Sudha",
    "Jeeva V", "Nandhana S",
]


def _team_path():
    return org_data_dir(current_org.get()) / "checklist_team.json"


def _team() -> List[str]:
    """The names offered in the 'Checklist Given To' and 'Received By' dropdowns (kept per organization)."""
    try:
        names = json.loads(_team_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return list(DEFAULT_TEAM) if current_org.get() == DEFAULT_ORG else []
    except (OSError, ValueError):
        return []
    return [n for n in names if isinstance(n, str)] if isinstance(names, list) else []


class TeamBody(BaseModel):
    names: List[str]


@overview_router.get("/team")
def get_team(user: models.User = Depends(CR.readers)):
    return {"names": _team()}


@overview_router.put("/team")
def save_team(body: TeamBody, user: models.User = Depends(CR.readers)):
    names, seen = [], set()
    for n in body.names:
        n = re.sub(r"\s+", " ", str(n or "").strip())
        if len(n) > 60:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "A name is limited to 60 characters")
        if n and n.lower() not in seen:
            seen.add(n.lower())
            names.append(n)
    if len(names) > 200:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The team list is limited to 200 names")
    _team_path().write_text(json.dumps(names, indent=1), encoding="utf-8")
    return {"names": names}


class SampleUpdate(BaseModel):
    run_number: str
    sample_id: str
    fields: Dict[str, str]  # collected_by, received, project_file_status


@overview_router.put("/sample")
def update_sample(body: SampleUpdate, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Checklist Given To / Received By / Project File Status of one sample (any stage of the run)."""
    run = CR._run(db, body.run_number)
    d = CR._draft(db, run)
    data = CR._data(d)
    if body.sample_id not in {s["sample_id"] for s in CR._samples(d)["samples"]}:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{body.sample_id}'")
    unknown = [k for k in body.fields if k not in EXTRA_KEYS]
    if unknown:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown field '{unknown[0]}'")
    CR._apply_extra(data, body.sample_id, body.fields)
    CR._save(db, d, data, user)
    return {"extra": {k: (data["checklist_extra"].get(body.sample_id) or {}).get(k) or "" for k in EXTRA_KEYS}}


class AssignBody(BaseModel):
    selection: Dict[str, List[str]]  # {run_number: [sample_id]}
    fields: Dict[str, str]  # collected_by, received, project_file_status; a blank one is left as it is


@overview_router.put("/assign")
def assign_samples(body: AssignBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Assigns Checklist Given To / Received By / Project File Status to many samples at once."""
    unknown = [k for k in body.fields if k not in EXTRA_KEYS]
    if unknown:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown field '{unknown[0]}'")
    fields = {k: v.strip() for k, v in body.fields.items() if v.strip()}
    if not fields or not any(body.selection.values()):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Choose at least one sample and one value to assign")
    drafts = []  # every run and sample is checked before any is changed
    for run_number, ids in body.selection.items():
        d = CR._draft(db, CR._run(db, run_number))
        unknown = set(ids) - {s["sample_id"] for s in CR._samples(d)["samples"]}
        if unknown:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sorted(unknown)[0]}'")
        drafts.append((d, ids))
    for d, ids in drafts:
        data = CR._data(d)
        for sid in ids:
            CR._apply_extra(data, sid, fields)
        CR._save(db, d, data, user)
    return {"samples": sum(len(ids) for _, ids in drafts)}


class ZipBody(BaseModel):
    run_numbers: List[str]


@overview_router.post("/pdf-zip")
def checklists_zip(body: ZipBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Bulk download: the checklist PDF of every chosen run, in one ZIP."""
    if not body.run_numbers:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Choose at least one run")
    if len(body.run_numbers) > 100:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Choose at most 100 runs at a time")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for rn in dict.fromkeys(body.run_numbers):
            run = CR._run(db, rn)
            pdf, name = _pdf(db, user, run, CR._draft(db, run), None)
            z.writestr(name, pdf)
    name = f"Checklists - {len(set(body.run_numbers))} runs - {date.today():%d.%m.%Y}.zip"
    return Response(buf.getvalue(), media_type="application/zip", headers={"Content-Disposition": f'attachment; filename="{name}"'})


class DetailsBody(BaseModel):
    run_number: str
    sample_ids: List[str]


@overview_router.post("/details")
def sample_details(body: DetailsBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """Every field of the given samples' checklists, grouped as on the form: {sample_id: {sections: [{name, fields: [{label, value, on?}]}]}}."""
    run = CR._run(db, body.run_number)
    d = CR._draft(db, run)
    forms = _forms(run, d, body.sample_ids)
    ct = _store(CR._data(d))
    extras = CR._data(d)["checklist_extra"]
    out = {}
    for sid, f in forms.items():
        stored = ct["rows"].get(sid) or {}
        sections = [{"name": "Sample", "fields": [
            {"label": "Anderson ID", "value": f["anderson_id"]}, {"label": "Patient", "value": f["patient"]},
            {"label": "Client", "value": f["client"]}, {"label": "Test", "value": f["test"]},
            {"label": "Run", "value": f["run_no"]}, {"label": "TAT", "value": f["tat"]},
        ]}]
        for name in dict.fromkeys(sec for _, _, sec in T.AUTO_FIELDS):
            sections.append({"name": name, "fields": [{"label": lbl, "value": f.get(k, "")} for k, lbl, sec in T.AUTO_FIELDS if sec == name]})
        sections.append({"name": "Checklist steps", "fields": [
            {"label": lbl, "value": f.get(k, ""), "on": stored.get(k + "_at") or ""} for k, lbl, _ in T.PEOPLE]})
        mine = extras.get(sid) or {}
        sections.append({"name": "Hand-over", "fields": [{"label": lbl, "value": mine.get(k) or ""} for k, lbl in C.CHECKLIST_EXTRA]})
        out[sid] = {"sections": sections}
    return out
