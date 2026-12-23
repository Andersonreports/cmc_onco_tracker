"""Post-processing -> Checklist tracker (who did each step of the checklist for each sample) and the
Checklist automation (the checklist form filled from the run's QC data, as a PDF).
See app/checklist_tracker.py for what is stored and printed."""
import re
from datetime import date
from typing import Dict, List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .. import checklist_tracker as T
from .. import consolidated as C
from .. import models
from .. import tat_sheet as TS
from ..database import get_db
from ..shared_export import save_export
from . import consolidated as CR

router = APIRouter(prefix="/api/runs/{run_number}/consolidated/checklist-tracker", tags=["checklist-tracker"])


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
            "values": _effective(stored, tr, info),
            "auto": {"raw_received": tr.get("received") or "", "tat": tr.get("tat") or "", "repeat": info.get("repeat_results") or ""},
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


@router.post("/pdf")
def checklist_pdf(run_number: str, body: PdfBody, db: Session = Depends(get_db), user: models.User = Depends(CR.readers)):
    """The filled-in checklist form (two pages per sample) as one PDF; also kept on the shared drive."""
    run = CR._run(db, run_number)
    d = CR._draft(db, run)
    forms = _forms(run, d, body.sample_ids)
    if not forms:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No samples to print")
    pdf = T.build_pdf(list(forms.values()))
    first = next(iter(forms.values()))
    stem = first["anderson_id"] if len(forms) == 1 and first["anderson_id"] else first["run_no"] or run.run_number
    name = re.sub(r'[\\/:*?"<>|]+', "_", f"{stem} - Checklist").strip() + ".pdf"
    save_export(pdf, name, run.run_number)
    return Response(pdf, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{name}"'})
