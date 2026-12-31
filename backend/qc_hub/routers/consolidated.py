"""Stage-by-stage consolidated Excel (Workflow 2).

Wet Lab (or Primary Team) uploads the RAW Excel workbook; Primary Team then builds the
consolidated Excel in four saved stages and submits it. Submission hands the generated
workbook to the existing `advance_run` handler as if it had been uploaded directly, so
everything after it (history, notifications, ingest, approvals, PDF…) is unchanged.
"""
import asyncio
import csv
import hashlib
import io
import json
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional

import openpyxl
from openpyxl.styles import Alignment, Font
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified
from starlette.datastructures import Headers

from .. import checklist_pdf as CP
from .. import consolidated as C
from .. import models
from .. import qc_rules as QR
from .. import tat_sheet as TS
from ..config import MAX_UPLOAD_BYTES, uploads_dir, POST_PASSED_ONLY
from ..database import get_db
from ..deps import get_current_user, require_role
from .. import fastp_scripts as FS
from ..fastp_scripts import thresholds as FT
from ..workflow import RUN_INPUT_ROLES, STAGE_INDEX
from ..shared_export import save_export  # every exported file is also kept on the shared drive
from . import runs as runs_router

router = APIRouter(prefix="/api/runs/{run_number}/consolidated", tags=["consolidated"])
overview_router = APIRouter(prefix="/api/consolidated", tags=["consolidated"])

XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_submit_locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)


# --------------------------------------------------------------------------- plumbing

def _run(db: Session, run_number: str) -> models.Run:
    run = db.query(models.Run).filter(models.Run.run_number == run_number).first()
    if not run:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"No run found with run number '{run_number}'")
    return run


# Raw-step attachments that failed to parse as a RAW Excel (stored paths are unique per upload).
_not_raw_excel: set[str] = set()


def _adopt_raw_attachment(db: Session, run: models.Run) -> Optional[models.ConsolidatedDraft]:
    """A raw .xlsx already uploaded at the 'Raw CSV & Excel upload' step is the RAW Excel.
    Share it with the Build Excel module (as a draft) so nobody uploads it a second time.
    Files that are not a valid RAW Excel are skipped, so the normal upload flow still applies."""
    rows = (
        db.query(models.Attachment, models.HistoryEntry)
        .join(models.HistoryEntry, models.Attachment.history_entry_id == models.HistoryEntry.id)
        .filter(models.HistoryEntry.run_id == run.id, models.HistoryEntry.stage_id == "drive_checked")
        .order_by(models.HistoryEntry.created_at.desc())
        .all()
    )
    for att, entry in rows:
        src = Path(att.stored_path)
        if src.suffix.lower() not in (".xlsx", ".xlsm") or not src.exists():
            continue
        if str(src) in _not_raw_excel:  # already tried: not a RAW Excel, don't re-read on every list
            continue
        run_dir = uploads_dir() / run.run_number / "standard_al"
        run_dir.mkdir(parents=True, exist_ok=True)
        dest = run_dir / Path(att.filename).name
        n = 2
        while dest.exists():
            dest = run_dir / f"{Path(att.filename).stem}_v{n}{Path(att.filename).suffix}"
            n += 1
        dest.write_bytes(src.read_bytes())  # a copy: the original attachment stays untouched
        try:
            al = C.parse_standard_al(str(dest))
        except Exception:
            dest.unlink(missing_ok=True)
            _not_raw_excel.add(str(src))
            continue
        d = models.ConsolidatedDraft(
            run_id=run.id, standard_al_path=str(dest), standard_al_filename=Path(att.filename).name,
            standard_al_source=entry.actor_role, standard_al_by=entry.actor_name,
            samples_json=json.dumps(al), data_json=json.dumps({}),
        )
        db.add(d)
        db.commit()
        return d
    return None


def _draft(db: Session, run: models.Run, required: bool = True) -> Optional[models.ConsolidatedDraft]:
    d = db.query(models.ConsolidatedDraft).filter(models.ConsolidatedDraft.run_id == run.id).first()
    if d is None:
        d = _adopt_raw_attachment(db, run)
    if d is None and required:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No RAW Excel has been uploaded for this run yet")
    return d


def _data(d: models.ConsolidatedDraft) -> dict:
    data = json.loads(d.data_json or "{}")
    data.setdefault("sample_info", {})
    data.setdefault("fastp", {})
    data.setdefault("hs", {})
    data.setdefault("tat", {})
    data.setdefault("review", {})
    data.setdefault("status_override", {})  # {sample_id: "PASS" | "FAIL"} chosen by hand in the Checklist
    data.setdefault("checklist_extra", {})  # {sample_id: {collected_by, received, project_file_status}} typed in the Checklist
    data.setdefault("done", {})
    data.setdefault("hs_files", [])
    data.setdefault("hs_notes", {})  # {sample_id: {status, review}} typed by hand in the HS Metrics table
    data.setdefault("only_processed", False)  # Fastp finished partially: later stages / submit cover only samples with Fastp data
    data.setdefault("fastp_status_override", {})  # {sample_id: "pass" | "fail"} Fastp Status flipped by hand
    data.setdefault("fastp_review", {})  # {sample_id: review text} — survives re-uploads
    data.setdefault("fastp_html", {})  # {file name: {sha, size, status, sample_id, genid, values, ...}}
    data.setdefault("vcf", {})  # {sample_id: {total_records, alt_variants, merged_vcf_mb, deduped_bam_gb}} — optional stage
    data.setdefault("vcf_files", {})  # {file name: {name, sha, genid, status, sample_id, message, values, samples, ...}}
    data.setdefault("gender_snapshots", {})  # {sample_id: {sry, amely}} IGV picture names from the gender file (app only)
    data.setdefault("tat_sheet", {})  # Post-processing TAT sheet: {file, by, at, stats, run_no, rows: {ANDERSON ID: ...}, notes: {sample_id: {remarks, couple_id}}}
    data.setdefault("removed", {})  # {sample_id: {reason, by, at}} — taken out of the run (e.g. failed MD5sum)
    data.setdefault("reason_edits", {})  # {stage: {sample_id: "Reason for fail" typed by hand}}
    data.setdefault("hs_status_override", {})  # {sample_id: "pass" | "fail"} BAM QC - HS metrics status set by hand
    data.setdefault("vcf_status_override", {})  # {sample_id: "pass" | "fail"} VCF QC status set by hand
    return data


def _save(db: Session, d: models.ConsolidatedDraft, data: dict, user: models.User):
    d.data_json = json.dumps(data)
    d.updated_by = user.full_name
    db.commit()


def _editable(run: models.Run):
    if run.status == "completed" or STAGE_INDEX[run.current_stage] > STAGE_INDEX["excel_uploaded"]:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "The consolidated Excel has already been submitted for this run; it can only be edited again "
            "if a reviewer sends it back.",
        )


def _all_samples(d: models.ConsolidatedDraft) -> dict:
    """Every sample of the RAW Excel, removed ones included."""
    return json.loads(d.samples_json)


def _samples(d: models.ConsolidatedDraft) -> dict:
    """The run's samples without those removed from it (see C.active_samples)."""
    return C.active_samples(_all_samples(d), json.loads(d.data_json or "{}"))


async def _read_upload(f: UploadFile) -> bytes:
    raw = await f.read()
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{f.filename} exceeds the maximum upload size")
    if not raw:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{f.filename} is empty")
    return raw


def _eff(al: dict, data: dict) -> dict:
    """The samples the later stages and the submitted workbook cover. Normally all of them; once Fastp was
    finished partially, only those that have Fastp data (the rest are left out until their reports arrive)."""
    if not data.get("only_processed"):
        return al
    return {**al, "samples": [s for s in al["samples"] if data["fastp"].get(s["sample_id"])]}


def _stage_errors(stage: str, al: dict, data: dict) -> tuple[list, list]:
    samples = al["samples"]
    if stage == "sample_info":
        return C.validate_sample_info(samples, data["sample_info"])
    if stage == "fastp":
        return C.validate_fastp(samples, data["fastp"])
    if stage == "hs_metrics":
        return C.validate_hs(samples, data["hs"], data["fastp"])
    if stage == "checklist":
        errs = []
        for prior in ("sample_info", "fastp"):
            if not data["done"].get(prior):
                errs.append(f"Complete the '{C.STAGE_TITLES[prior]}' stage first — the checklist is built from it.")
        warns = [] if data["hs"] else ["1X and 20X are filled from the BAM QC - HS metrics stage (not uploaded yet)."]
        return errs, warns
    raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown stage")


def _has_data(stage: str, data: dict) -> bool:
    return bool({"sample_info": data["sample_info"], "fastp": data["fastp"], "hs_metrics": data["hs"],
                 "checklist": data["tat"] or data["done"].get("checklist")}[stage])


def _status(stage: str, data: dict) -> str:
    if data["done"].get(stage):
        return "completed"
    return "in_progress" if _has_data(stage, data) else "pending"


def _invalidate(data: dict, *stages: str):
    for s in stages:
        data["done"][s] = False
    # The checklist is derived from Sample Info and Fastp, so editing either re-opens it.
    # HS Metrics only supplies its 1X/20X columns, which always show the latest values,
    # so an HS upload does not undo a finished checklist review.
    if any(s != "hs_metrics" for s in stages):
        data["done"]["checklist"] = False


def _review_text(v) -> str:
    """The review is typed text; empty means still pending. (Older 'pending' marks count as empty.)"""
    return "" if not v or v == "pending" else str(v)


# Checklist columns a failed QC metric belongs to, for pointing at the cell that failed.
_FASTP_COL = {"q30": "Q30", "pp_q30": "Q30", "total_gb": "After Data"}
_HS_COL = {"PCT_TARGET_BASES_1X": "1X", "PCT_TARGET_BASES_20X": "20X"}
_OP_SIGN = {"gt": ">", "gte": "≥", "lt": "<", "lte": "≤", "eq": "=", "neq": "≠"}


from ..sheet_ingest import is_ntc  # noqa: E402


def _fastp_eval(fp_cfg, data: dict, sid: str):
    """The Fastp status of a sample from the thresholds; "pass" / "fail" chosen by hand (Edit mode)
    flips it to the configured passing / failing tier."""
    if is_ntc(sid):  # negative control: no status
        return None
    after = (data["fastp"].get(sid) or {}).get("after") or {}
    auto = FT.evaluate(fp_cfg, after) if fp_cfg else None
    want = (data.get("fastp_status_override") or {}).get(sid)
    tiers = (fp_cfg or {}).get("tiers", [])
    if want not in ("pass", "fail") or not tiers:
        return auto
    ok = want == "pass"
    if auto and auto.get("pass") is ok:
        t = next(t for t in tiers if t["key"] == auto["key"])
    else:  # fail: the first failing tier; pass: the last (least good) passing tier
        group = [t for t in tiers if t["pass"] is ok]
        if not group:
            return auto
        t = group[-1] if ok else group[0]
    return {"key": t["key"], "label": t["label"], "color": t["color"], "pass": t["pass"],
            "details": (auto or {}).get("details", {}), "manual": True}


def _checklist_failed_cells(ordered: list[dict], data: dict, fp_cfg, hs_cfg) -> dict:
    """{sample_id: {Checklist column: why}} for metrics that failed their QC rule and have a Checklist
    column (Fastp: Q30, total data; HS metrics: 1X, 20X). A Status typed by hand in the HS table wins
    over its rules, so those samples get no HS cell marks."""
    out = {}
    tiers = {t["key"]: t for t in (fp_cfg or {}).get("tiers", [])}
    for s in ordered:
        sid, cells = s["sample_id"], {}
        after = (data["fastp"].get(sid) or {}).get("after") or {}
        res = _fastp_eval(fp_cfg, data, sid) if fp_cfg else None
        if res and res.get("manual"):
            res = None  # a Status chosen by hand wins: no per-metric marks
        for p in (fp_cfg or {}).get("parameters", []) if res else []:
            t = tiers.get(res["details"].get(p["key"]))
            col = _FASTP_COL.get(p["key"])
            if col and p.get("enabled", True) and t and t["pass"] is False:
                try:
                    v = FT.METRICS[p["key"]](after)
                    shown = f"{v:g}" if isinstance(v, (int, float)) else str(v)
                except (KeyError, ValueError, TypeError):
                    shown = "?"
                cells[col] = f"Fastp: {p['label']} {shown} {p.get('unit') or ''}".rstrip() + f" — {t['label']}"
        values = data["hs"].get(sid)
        manual = ((data["hs_notes"].get(sid) or {}).get("status"))
        qc = _hs_eval(hs_cfg, data, sid) if hs_cfg and values and not manual else None
        if qc and qc.get("manual"):
            qc = None  # a Status chosen by hand wins: no per-metric marks
        if qc and hs_cfg.get("mode") == "mean":
            for metric, res in qc["details"].items():
                col = _HS_COL.get(metric)
                if col and res == "fail":
                    cells[col] = f"HS metrics: {col} {values.get(metric)} is below the column mean {hs_cfg['means'][metric]:.6g}"
        else:
            for r in hs_cfg.get("rules", []) if qc else []:
                col = _HS_COL.get(r["metric"])
                if col and qc["details"].get(r["id"]) == "fail":
                    rule = (f"{_OP_SIGN[r['op']]} the column mean {(hs_cfg.get('means') or {}).get(r['metric'], float('nan')):.6g}" if r.get("ref") == "mean"
                            else f"{_OP_SIGN[r['op']]} {r['value']:g}" if r["op"] in _OP_SIGN
                            else f"{r['op']} {r['value']:g}–{r['value2']:g}")
                    cells[col] = f"HS metrics: {col} {values.get(r['metric'])} fails the rule {rule}"
        if cells:
            out[sid] = cells
    return out


def _snv_view(samples: list[dict], data: dict) -> Optional[dict]:
    """The relatedness file with each ID tied to the run's sample whose Gen_ID it is, or ends ("7441AF" -> "..._7441AF")."""
    snv = data.get("snv")
    if not snv:
        return None
    known = []
    for s in samples:
        gen = data["sample_info"].get(s["sample_id"], {}).get("gen_id")
        if gen:
            known.append((str(gen).lower(), {"gen_id": gen, "anderson_id": s.get("anderson_id"), "sample_name": s.get("sample_name")}))

    def match(x: str):
        x = x.lower()
        return next((v for g, v in known if g == x or g.endswith("_" + x)), None)

    return {**snv, "pairs": [{**p, "sample_a": match(p["a"]), "sample_b": match(p["b"])} for p in snv["pairs"]]}


def _state(run: models.Run, d: models.ConsolidatedDraft) -> dict:
    al = _samples(d)
    data = _data(d)
    samples = al["samples"]
    ordered = C.ordered_samples(samples, data["sample_info"])
    stages = {}
    for sid in C.STAGE_IDS:
        errors, warnings = _stage_errors(sid, al if sid == "fastp" else _eff(al, data), data)
        stages[sid] = {
            "id": sid, "title": C.STAGE_TITLES[sid], "status": _status(sid, data),
            "errors": errors if _has_data(sid, data) or sid == "checklist" else [],
            "warnings": warnings,
            "can_complete": not errors,
            # Fastp finished while some samples are still waiting for their reports.
            "partial": sid == "fastp" and bool(data["done"].get(sid)) and bool(data["only_processed"]) and bool(errors),
        }
    hs_labels = C.hs_metric_labels()
    fp_analysis = data.get("fastp_analysis") or "exome"
    fp_cfg = FT.load(fp_analysis)  # AFTER-fastp status uses the active configuration of this analysis type
    hs_cfg, vcf_cfg = _hs_cfg(data), _vcf_cfg(data)  # column means; None while the stage has no data
    out = {
        "run_number": run.run_number,
        "run_stage": run.current_stage,
        "editable": not (run.status == "completed" or STAGE_INDEX[run.current_stage] > STAGE_INDEX["excel_uploaded"]),
        "can_submit_now": run.current_stage in ("drive_checked", "excel_uploaded"),
        "standard_al": {
            "filename": d.standard_al_filename, "source": d.standard_al_source, "uploaded_by": d.standard_al_by,
            "uploaded_at": d.standard_al_at, "sample_count": len(samples),
            "run_label": al.get("run_label"), "platform": al.get("platform"),
        },
        "samples": samples,
        "removed_samples": [{**s, **data["removed"][s["sample_id"]]} for s in _all_samples(d)["samples"]
                            if s["sample_id"] in data["removed"]],
        "sample_info_fields": [{"key": k, "label": h, "required": r} for k, h, r in C.SAMPLE_INFO_FIELDS],
        "stages": stages,
        "all_complete": all(stages[s]["status"] == "completed" for s in C.STAGE_IDS),
        "updated_by": d.updated_by, "updated_at": d.updated_at,
        # data
        "sample_info": [{"sample_id": s["sample_id"], **{k: data["sample_info"].get(s["sample_id"], {}).get(k) for k in C.FIELD_KEYS}}
                        for s in samples],
        "fastp": [{
            "sample_id": s["sample_id"], "sample_name": s["sample_name"],
            "gen_id": data["sample_info"].get(s["sample_id"], {}).get("gen_id"),
            **{part: {f: (data["fastp"].get(s["sample_id"], {}).get(part) or {}).get(f) for f in C.FASTP_PARTS}
               for part in ("before", "after")},
            "status": _fastp_eval(fp_cfg, data, s["sample_id"]),
            "reason": FT.explain(fp_cfg, data["fastp"].get(s["sample_id"], {}).get("after") or {},
                                 _fastp_eval(fp_cfg, data, s["sample_id"])),
            "review": _review_text(data["fastp_review"].get(s["sample_id"])),
        } for s in ordered],
        "checklist_columns": ["S.No", "Anderson_ID", "Sample_Name", "Test", "TAT", "Gen_ID", "Gender_TRF", "Gender_IGV",
                              "Before Data", "After Data", "Q30", "1X", "20X", "ITDose status", "Repeat Expansion", "Status", "Review",
                              *[h for _, h in C.CHECKLIST_EXTRA]],
        "checklist_failed": _checklist_failed_cells(ordered, data, fp_cfg, hs_cfg),
        "post_passed_only": POST_PASSED_ONLY,  # Post-processing shows only PASS samples (config.POST_PASSED_ONLY)
        "status_override": {s["sample_id"]: data["status_override"][s["sample_id"]]
                            for s in ordered if s["sample_id"] in data["status_override"]},
        "checklist": [{"sample_id": s["sample_id"], "values": row}
                      for s, row in zip(ordered, C.checklist_rows(ordered, C.info_with_extras(data["sample_info"], _all_samples(d)), data["fastp"], data["hs"], data["tat"], data["review"], data["checklist_extra"]))],
        "hs": [{
            "sample_id": s["sample_id"],
            "present": s["sample_id"] in data["hs"],
            "missing": [l for l in hs_labels if l != C.HS_FORMULA_METRIC and (data["hs"].get(s["sample_id"]) or {}).get(l) is None]
            if s["sample_id"] in data["hs"] else None,
            "qc": _hs_eval(hs_cfg, data, s["sample_id"]),
            "total_reads": (data["hs"].get(s["sample_id"]) or {}).get("TOTAL_READS"),
            "x1": (data["hs"].get(s["sample_id"]) or {}).get("PCT_TARGET_BASES_1X"),
            "x20": (data["hs"].get(s["sample_id"]) or {}).get("PCT_TARGET_BASES_20X"),
        } for s in ordered],
        "hs_files": data["hs_files"],
        "hs_metric_labels": [l for l in hs_labels if l != C.HS_FORMULA_METRIC],
        "hs_values": {sid: m for sid, m in data["hs"].items()},
        "hs_notes": data["hs_notes"],
        "gender_snapshots": data["gender_snapshots"],
        "fastp_html": _html_summary(data),
        "snv": _snv_view(samples, data),
        "vcf": [{"sample_id": s["sample_id"], "gen_id": data["sample_info"].get(s["sample_id"], {}).get("gen_id"),
                 "present": s["sample_id"] in data["vcf"], "qc": _vcf_eval(vcf_cfg, data, s["sample_id"]),
                 **{k: (data["vcf"].get(s["sample_id"]) or {}).get(k) for k in C.VCF_KEYS}}
                for s in ordered],
        "vcf_columns": [{"key": f[1], "label": f[2]} for f in C.vcf_fields_shown(data["vcf"])],
        "vcf_files": [{k: m.get(k) for k in ("name", "size", "genid", "status", "sample_id", "message", "samples", "values", "uploaded_at", "uploaded_by")}
                      for m in sorted(data["vcf_files"].values(), key=lambda m: m["name"].lower())],
        "fastp_thresholds": {"analysis": fp_analysis, "config": fp_cfg},
        "qc_rules": {st: (QR.payload(st) | {"mode": "rules", "means": (QR.mean_config(st, _live(data, key), hidden) or {}).get("means", {})}
                      if QR.uses_rules(QR.load(st)) else QR.payload(st) | {"mode": "none"} if QR.is_none(st)
                      else QR.mean_payload(st, _live(data, key), hidden))
                     for st, key, hidden in (("hs_metrics", "hs", ()), ("vcf_qc", "vcf", C.vcf_hidden_keys(data["vcf"])))},
        "reason_edits": data["reason_edits"],
        "hs_status_override": data["hs_status_override"], "vcf_status_override": data["vcf_status_override"],
    }
    return out


def _require_complete(al: dict, data: dict):
    """Re-validates every stage from scratch (never trusts the stored 'done' flags alone)."""
    al = _eff(al, data)
    if not al["samples"]:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Cannot generate yet — no sample has Fastp data")
    pending = []
    for sid in C.STAGE_IDS:
        errs, _ = _stage_errors(sid, al, data)
        if sid == "fastp":  # samples still waiting for Fastp are simply left blank in the workbook
            errs = [e for e in errs if not e.endswith(": no Fastp data")]
        if errs or not data["done"].get(sid):
            pending.append(f"{C.STAGE_TITLES[sid]}" + (f": {errs[0]}" + (f" (and {len(errs) - 1} more)" if len(errs) > 1 else "") if errs else " is not marked completed"))
    if pending:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Cannot generate yet — " + "; ".join(pending))


def _generate(run: models.Run, d: models.ConsolidatedDraft):
    al = _samples(d)
    data = _data(d)
    _require_complete(al, data)
    # Every sample stays in the workbook; those whose Fastp data has not arrived yet are left blank there.
    ordered = C.ordered_samples(al["samples"], data["sample_info"])
    fp_analysis = data.get("fastp_analysis") or "exome"
    fp_cfg = FT.load(fp_analysis)
    hs_cfg, vcf_cfg = _hs_cfg(data), _vcf_cfg(data)
    fastp_status = {s["sample_id"]: _fastp_eval(fp_cfg, data, s["sample_id"])
                   for s in ordered}
    fastp_reason = {s["sample_id"]: FT.explain(fp_cfg, (data["fastp"].get(s["sample_id"]) or {}).get("after") or {},
                                                fastp_status.get(s["sample_id"]))
                   for s in ordered}
    hs_qc = {s["sample_id"]: _hs_eval(hs_cfg, data, s["sample_id"]) for s in ordered}
    vcf_qc = {s["sample_id"]: _vcf_eval(vcf_cfg, data, s["sample_id"]) for s in ordered}
    xlsx, preview, _ = C.build_workbook(
        d.standard_al_path, ordered, C.info_with_extras(data["sample_info"], _all_samples(d)), data["fastp"], data["hs"], data["tat"],
        al.get("run_label"), al.get("platform"), run.run_number,
        review=data["review"], vcf=data["vcf"],
        fastp_status=fastp_status, fastp_reason=fastp_reason, fastp_review=data["fastp_review"],
        hs_notes=data["hs_notes"], hs_qc=hs_qc, vcf_qc=vcf_qc, hs_rules=bool(hs_cfg), vcf_rules=bool(vcf_cfg),
        status_override=data["status_override"], checklist_extra=data["checklist_extra"],
        reason_edits=data["reason_edits"],
    )
    problems = C.validate_generated(xlsx, ordered, frozenset(s["sample_id"] for s in ordered if not data["fastp"].get(s["sample_id"])))
    if problems:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "The generated workbook failed validation: " + "; ".join(problems))
    return xlsx, preview


# --------------------------------------------------------------------------- Standard AL

@router.get("/standard-al")
def standard_al_status(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(get_current_user)):
    """Whether (and by whom) a RAW Excel has been uploaded — visible to the run input roles."""
    if user.role not in RUN_INPUT_ROLES:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You are not permitted to perform this action")
    d = _draft(db, _run(db, run_number), required=False)
    if not d:
        return {"uploaded": False}
    return {"uploaded": True, "filename": d.standard_al_filename, "source": d.standard_al_source,
            "uploaded_by": d.standard_al_by, "uploaded_at": d.standard_al_at,
            "sample_count": len(_samples(d)["samples"])}


@router.post("/standard-al")
async def upload_standard_al(
    run_number: str, file: UploadFile = File(...),
    db: Session = Depends(get_db), user: models.User = Depends(require_role(*RUN_INPUT_ROLES)),
):
    run = _run(db, run_number)
    _editable(run)
    raw = await _read_upload(file)
    if Path(file.filename or "").suffix.lower() not in (".xlsx", ".xlsm"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The RAW Excel file must be an .xlsx workbook")

    run_dir = uploads_dir() / run.run_number / "standard_al"
    run_dir.mkdir(parents=True, exist_ok=True)
    existing = _draft(db, run, required=False)
    name = Path(file.filename).name
    dest = run_dir / name
    n = 2
    while dest.exists():
        dest = run_dir / f"{Path(name).stem}_v{n}{Path(name).suffix}"
        n += 1
    dest.write_bytes(raw)
    try:
        al = C.parse_standard_al(str(dest))
    except C.StageError as e:
        dest.unlink(missing_ok=True)
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"message": e.message, "details": e.details})

    if existing is None:
        existing = models.ConsolidatedDraft(
            run_id=run.id, standard_al_path=str(dest), standard_al_filename=name,
            standard_al_source=user.role, standard_al_by=user.full_name, samples_json=json.dumps(al),
            data_json=json.dumps({}),
        )
        db.add(existing)
    else:
        old = Path(existing.standard_al_path)
        data = _data(existing)
        ids = {s["sample_id"] for s in al["samples"]}
        # keep whatever was entered for samples that are still in the new file
        for key in ("sample_info", "fastp", "hs", "tat", "review", "status_override", "checklist_extra"):
            data[key] = {k: v for k, v in data[key].items() if k in ids}
        data["done"] = {}
        existing.data_json = json.dumps(data)
        existing.standard_al_path, existing.standard_al_filename = str(dest), name
        existing.standard_al_source, existing.standard_al_by = user.role, user.full_name
        existing.samples_json = json.dumps(al)
        if old != dest:
            old.unlink(missing_ok=True)

    if user.role != "primary_team":
        runs_router._push_notification(
            db, run, "primary_team",
            f"Run {run.run_number}: {user.full_name} uploaded the RAW Excel ({len(al['samples'])} samples). "
            f"Open the run to create the consolidated Excel.",
            kind="new_transfer",
        )
    db.commit()
    return {"uploaded": True, "filename": name, "sample_count": len(al["samples"]), "run_label": al.get("run_label")}


@router.get("/standard-al/file")
def download_standard_al(run_number: str, db: Session = Depends(get_db),
                         user: models.User = Depends(require_role(*RUN_INPUT_ROLES))):
    d = _draft(db, _run(db, run_number))
    p = Path(d.standard_al_path)
    if not p.exists():
        raise HTTPException(status.HTTP_404_NOT_FOUND, "File not found")
    return Response(p.read_bytes(), media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f'attachment; filename="{d.standard_al_filename}"'})


# --------------------------------------------------------------------------- builder (Primary Team)

primary = require_role("primary_team")
# May read a run's consolidated data (Post-processing → Checklist); only Primary Team may change it.
readers = require_role("primary_team", "primary_head", "bioinfo_head")
FT_ROLES = require_role("primary_team", "primary_head", "bioinfo_head")  # may view / change Fastp thresholds


@overview_router.get("/fastp-thresholds/{analysis}")
def get_fastp_thresholds(analysis: str, user: models.User = Depends(FT_ROLES)):
    cfg = FT.load(analysis)
    if cfg is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"'{analysis}' has no threshold configuration")
    return {"analysis": analysis, "config": cfg, "defaults": FT.defaults(analysis), **FT.meta(analysis)}


class FastpThresholdBody(BaseModel):
    config: dict


@overview_router.put("/fastp-thresholds/{analysis}")
def save_fastp_thresholds(analysis: str, body: FastpThresholdBody, user: models.User = Depends(FT_ROLES)):
    """Validates, then saves. Every sample's status is derived from the active configuration, so the
    new thresholds apply to all runs the next time their table is loaded."""
    cfg, errors = FT.validate_and_build(analysis, body.config)
    if errors:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            {"message": "These thresholds cannot be saved yet.", "details": errors[:50]})
    FT.save(analysis, cfg, user.full_name)
    return {"analysis": analysis, "config": FT.load(analysis), "defaults": FT.defaults(analysis), **FT.meta(analysis)}


class QcRulesBody(BaseModel):
    config: dict


@overview_router.get("/qc-rules/{stage}")
def get_qc_rules(stage: str, user: models.User = Depends(FT_ROLES)):
    if stage not in QR.STAGES:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"'{stage}' has no QC rule configuration")
    return QR.payload(stage)


@overview_router.put("/qc-rules/{stage}")
def save_qc_rules(stage: str, body: QcRulesBody, user: models.User = Depends(FT_ROLES)):
    """Each stage has its own rules. Statuses are derived on load, so a change applies to every run."""
    cfg, errors = QR.validate_and_build(stage, body.config)
    if errors:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            {"message": "These rules cannot be saved yet.", "details": errors[:50]})
    QR.save(stage, cfg, user.full_name)
    return QR.payload(stage)


@router.get("")
def get_state(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    run = _run(db, run_number)
    out = _state(run, _draft(db, run))
    if user.role != "primary_team":
        out["editable"] = False  # heads view the checklist read-only
    return out


class SampleInfoRows(BaseModel):
    rows: List[dict]


@router.put("/stages/sample_info")
def save_sample_info(run_number: str, body: SampleInfoRows, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        cur = data["sample_info"].setdefault(sid, {})
        for k in C.FIELD_KEYS:
            if k in row:
                v = row[k]
                v = None if v is None or str(v).strip() == "" else str(v).strip()
                if v is None:
                    cur.pop(k, None)
                else:
                    cur[k] = v
    _invalidate(data, "sample_info")
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/sample_info/upload")
async def upload_sample_info(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                             user: models.User = Depends(primary)):
    return await _sample_info_upload(run_number, file, db, user)


@router.post("/stages/sample_info/details/upload")
async def upload_sample_details(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                                user: models.User = Depends(primary)):
    """An Excel with any of Repeat Expansion, Sample Receive Date, Raw Data Receive Date and TAT (plus Sample_ID /
    Anderson ID / Gen_ID to match the rows): fills only those details, whatever the Standard AL had."""
    return await _sample_info_upload(run_number, file, db, user, only=list(C.EXTRA_FIELDS))


@router.post("/stages/checklist/gender/upload")
async def upload_gender(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                        user: models.User = Depends(primary)):
    """A table with Sample_ID / Anderson ID / Gen_ID (or the SRY-AMELY pipeline's 'Sample', a short Gen_ID)
    and Gender_IGV (or 'Gender'): fills only Gender_IGV, matching Gen_IDs from Sample Info."""
    return await _sample_info_upload(run_number, file, db, user, only=["gender_igv"])


async def _sample_info_upload(run_number, file, db, user, only=None):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    raw = await _read_upload(file)
    import os, tempfile
    fd, tmp = tempfile.mkstemp(suffix=Path(file.filename or "x.xlsx").suffix)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
        try:
            gens = {sid: v.get("gen_id") for sid, v in _data(d)["sample_info"].items() if v.get("gen_id")}
            matched, notes = C.parse_sample_info_upload(tmp, file.filename or "", _all_samples(d)["samples"], only, gens)
        except C.StageError as e:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"message": e.message, "details": e.details})
        except Exception:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"message": "This file could not be read.", "details": []})
    finally:
        os.unlink(tmp)
    data = _data(d)
    for sid, vals in matched.items():
        # Gender file: its SRY / AMELY snapshot names go apart from Sample Info (shown in the app, never exported).
        snap = {k[1:]: vals.pop(k) for k in list(vals) if k.startswith("_")}
        if only == ["gender_igv"]:
            if any(snap.values()):
                data["gender_snapshots"][sid] = snap
            else:
                data["gender_snapshots"].pop(sid, None)  # a new file without pictures: drop the old names
        cur = data["sample_info"].setdefault(sid, {})
        cur.update({k: v for k, v in vals.items() if v is not None})
    if only == list(C.EXTRA_FIELDS):
        labels = {k: h for k, h, _r in C.SAMPLE_INFO_FIELDS}
        counts = {k: sum(1 for v in matched.values() if v.get(k)) for k in C.EXTRA_FIELDS}
        found = [f"{labels[k]}: {n}" for k, n in counts.items() if n]
        notes = [("Values found - " + ", ".join(found) + ".") if found else
                 "None of Repeat Expansion, Sample Receive Date, Raw Data Receive Date or TAT was found in this file."] + notes
    _invalidate(data, *(() if only else ("sample_info",)))
    data["done"]["checklist"] = False
    _save(db, d, data, user)
    return {"matched": len(matched), "notes": notes, "state": _state(run, d)}


class FastpRows(BaseModel):
    rows: List[dict]  # {sample_id, before:{reads,size,q30}, after:{...}}


@router.put("/stages/fastp")
def save_fastp(run_number: str, body: FastpRows, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        cur = data["fastp"].setdefault(sid, {"before": {}, "after": {}})
        for part in ("before", "after"):
            for f in C.FASTP_PARTS:
                if f in (row.get(part) or {}):
                    v = row[part][f]
                    v = None if v is None or str(v).strip() == "" else str(v).strip()
                    cur.setdefault(part, {})[f] = v
    _invalidate(data, "fastp")
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/fastp/upload")
async def upload_fastp(run_number: str, files: List[UploadFile] = File(...), db: Session = Depends(get_db),
                       user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    if not data["sample_info"] or not any(v.get("gen_id") for v in data["sample_info"].values()):
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "Fill in the Sample Info stage (Gen_IDs) first — fastp reports are matched to samples by Gen_ID.")
    uploaded = [(f.filename or "file", await _read_upload(f)) for f in files]
    result, notes = C.parse_fastp_files(uploaded, _all_samples(d)["samples"], data["sample_info"])
    for sid, parts in result.items():
        data["fastp"][sid] = parts
    _invalidate(data, "fastp")
    _save(db, d, data, user)
    return {"matched": len(result), "notes": notes, "state": _state(run, d)}


# ---- Fastp from HTML reports: upload in any number of batches, then run the analysis script ----

def _html_summary(data: dict) -> dict:
    return {
        "files": [{k: m.get(k) for k in ("name", "size", "status", "sample_id", "genid", "type", "message", "uploaded_at", "uploaded_by")}
                  for m in sorted(data["fastp_html"].values(), key=lambda m: m["name"].lower())],
    }


def _html_dir(run: models.Run) -> Path:
    p = uploads_dir() / run.run_number / "fastp_html"
    p.mkdir(parents=True, exist_ok=True)
    return p


@router.post("/stages/fastp/html/upload")
async def upload_fastp_html(run_number: str, files: List[UploadFile] = File(...), db: Session = Depends(get_db),
                            user: models.User = Depends(primary)):
    """Adds one batch of fastp .html reports to the run. Earlier batches are kept; a file with the
    same name replaces the old one (when its content differs); identical content is skipped."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    store = data["fastp_html"]
    folder = _html_dir(run)
    added = replaced = 0
    notes: list[str] = []
    for f in files:
        name = Path(f.filename or "report.html").name
        if Path(name).suffix.lower() not in (".html", ".htm"):
            notes.append(f"{name}: not an .html file — skipped")
            continue
        raw = await _read_upload(f)
        sha = hashlib.sha256(raw).hexdigest()
        same = next((m["name"] for m in store.values() if m["sha"] == sha), None)
        if same:
            notes.append(f"{name}: identical to '{same}' already uploaded — skipped")
            continue
        (folder / name).write_bytes(raw)
        if name in store:
            replaced += 1
        else:
            added += 1
        store[name] = {"name": name, "sha": sha, "size": len(raw), "status": "uploaded", "sample_id": None,
                       "genid": None, "message": None, "values": None,
                       "uploaded_at": datetime.utcnow().isoformat(), "uploaded_by": user.full_name}
    _save(db, d, data, user)
    return {"added": added, "replaced": replaced, "notes": notes[:60], "state": _state(run, d)}


class FastpHtmlRun(BaseModel):
    reprocess: bool = False  # also re-run files that were already processed


@router.post("/stages/fastp/html/process")
def process_fastp_html(run_number: str, body: FastpHtmlRun, db: Session = Depends(get_db),
                       user: models.User = Depends(primary)):
    """Runs over the uploaded HTML reports that are still waiting, each with the script of the data type its
    sample's Test names, and merges the results into the Fastp data; samples processed earlier are left as they were."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    if not data["sample_info"] or not any(v.get("gen_id") for v in data["sample_info"].values()):
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "Fill in the Sample Info stage (Gen_IDs) first — fastp reports are matched to samples by Gen_ID.")
    samples = _all_samples(d)["samples"]  # held samples too, so their reports are not "unmatched"
    sids = [s["sample_id"] for s in samples]
    gens = {data["sample_info"].get(sid, {}).get("gen_id"): sid for sid in sids if data["sample_info"].get(sid, {}).get("gen_id")}
    store = data["fastp_html"]
    folder = _html_dir(run)
    todo = [m for m in store.values() if body.reprocess or m["status"] in ("uploaded", "error", "unmatched")]
    for m in sorted(todo, key=lambda m: m["uploaded_at"]):
        stem = re.sub(r"(_fastp)?$", "", Path(m["name"]).stem, flags=re.I)
        m["genid"] = stem
        sid = gens.get(C.match_sample(m["name"], list(gens))) or C.match_sample(m["name"], sids)
        kind = FS.detect((data["sample_info"].get(sid) or {}).get("test"))
        m["type"] = FS.LABELS[kind] if sid else None
        script = FS.SCRIPTS.get(kind)
        if script is None:
            m.update(status="error", sample_id=None, values=None,
                     message=f"{FS.LABELS[kind]} data (from the sample's Test) cannot be processed yet")
            continue
        try:
            vals = script((folder / m["name"]).read_bytes())
        except Exception as e:  # a bad report must not stop the rest of the batch
            m.update(status="error", sample_id=None, values=None, message=str(e) or "Could not be read")
            continue
        if not sid:
            m.update(status="unmatched", sample_id=None, values=vals,
                     message="File name has no Gen_ID or Sample_ID of this run")
            continue
        m.update(status="processed", sample_id=sid, values=vals, message=None)
    # One report per sample: when several match, the most recently uploaded wins.
    latest: dict[str, dict] = {}
    for m in sorted(store.values(), key=lambda m: m["uploaded_at"]):
        if m["status"] in ("processed", "superseded") and m.get("sample_id"):
            if m["sample_id"] in latest:
                latest[m["sample_id"]].update(status="superseded", message=f"Replaced by {m['name']}")
            latest[m["sample_id"]] = m
            m.update(status="processed", message=None)
    for sid, m in latest.items():
        data["fastp"][sid] = {part: {"reads": m["values"][part]["reads"], "size": m["values"][part]["size"],
                                     "q30": f"({m['values'][part]['q30']})"} for part in ("before", "after")}
    data["fastp_analysis"] = "exome"  # the only type with thresholds
    _invalidate(data, "fastp")
    _save(db, d, data, user)
    return {"processed": sum(1 for m in todo if m["status"] == "processed"),
            "failed": sum(1 for m in todo if m["status"] in ("error", "unmatched")), "state": _state(run, d)}


@router.get("/stages/fastp/html/download")
def download_fastp_html(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """The final Fastp Excel built from every HTML report processed so far (same layout the
    Exome script writes: Genid, BEFORE FASTP and AFTER FASTP groups)."""
    run = _run(db, run_number)
    d = _draft(db, run)
    data = _data(d)
    rows = [m for m in data["fastp_html"].values()
            if m["status"] == "processed" and m.get("values") and m.get("sample_id") not in data["removed"]]
    if not rows:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No HTML report has been processed yet")
    order = {s["sample_id"]: i for i, s in enumerate(C.ordered_samples(_samples(d)["samples"], data["sample_info"]))}
    rows.sort(key=lambda m: order.get(m["sample_id"], 10 ** 9))
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Fastp"
    ws.append(["Genid", "BEFORE FASTP", None, None, None, "AFTER FASTP", None, None, None])
    sub = ["NUMBER OF READS", "SIZE OF READS", "Q30", "TOTAL DATA GENERATED"]
    ws.append([None] + sub + sub)
    ws.merge_cells("B1:E1")
    ws.merge_cells("F1:I1")
    ws.merge_cells("A1:A2")
    bold, center = Font(bold=True), Alignment(horizontal="center", vertical="center")
    for row in ws.iter_rows(min_row=1, max_row=2):
        for c in row:
            c.font, c.alignment = bold, center
    for m in rows:
        v = m["values"]
        ws.append([m["genid"]] + [v["before"][k] for k in ("reads", "size", "q30", "total")]
                  + [v["after"][k] for k in ("reads", "size", "q30", "total")])
    for col, w in zip("ABCDEFGHI", (28, 18, 16, 12, 22, 18, 16, 12, 22)):
        ws.column_dimensions[col].width = w
    buf = io.BytesIO()
    wb.save(buf)
    name = f"{run.run_number}_Fastp_QC_Total_Data.xlsx"
    save_export(buf.getvalue(), name, run.run_number)
    return Response(buf.getvalue(), media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# ---- VCF QC: one "<Gen_ID>_variant_summary_averages.txt" per sample (optional stage, never blocks submit) ----

def _match_vcf_files(data: dict, samples: list[dict]):
    """(Re)matches every stored summary file to a sample by the Gen_ID in its name and rebuilds data['vcf'].
    Cheap, so it runs after every upload / change: files that were unmatched resolve once Gen_IDs are filled in.
    One file per sample — when several match, the most recently uploaded wins."""
    sids = [s["sample_id"] for s in samples]
    gens = {data["sample_info"].get(sid, {}).get("gen_id"): sid for sid in sids if data["sample_info"].get(sid, {}).get("gen_id")}
    per_sid: dict[str, list[dict]] = {}  # sample -> its matched files, oldest first
    for m in sorted(data["vcf_files"].values(), key=lambda m: m["uploaded_at"]):
        if m["status"] == "error":
            continue
        # Rows of a combined table carry their own Gen_ID; a .txt file has it in its name.
        m["genid"] = m.get("row_genid") or C.vcf_genid(m["name"])
        key = m["genid"] if m.get("row_genid") else m["name"]
        sid = gens.get(C.match_sample(key, list(gens))) or C.match_sample(key, sids)
        if not sid:
            m.update(status="unmatched", sample_id=None,
                     message=f"Gen_ID {m['genid']} is not in this run's Sample Info yet" if m.get("row_genid")
                     else "File name has no Gen_ID or Sample_ID of this run")
            continue
        per_sid.setdefault(sid, []).append(m)
        m.update(status="processed", sample_id=sid, message=None)
        if m.get("samples") not in (None, 1):
            m["message"] = f"Averages of {m['samples']} samples, not a single sample — check the file"
    # Files of one sample add up key by key (a .txt and the total-records .xlsx hold different values);
    # for a value both carry, the most recently uploaded wins. A file is "Replaced" once nothing of it is left.
    data["vcf"] = {}
    for sid, ms in per_sid.items():
        data["vcf"][sid] = {}
        for i, m in enumerate(ms):
            data["vcf"][sid].update(m["values"])
            if i < len(ms) - 1 and set(m["values"]) <= {k for n in ms[i + 1:] for k in n["values"]}:
                m.update(status="superseded", message=f"Replaced by {ms[-1]['name']}")
    # Hand-typed values (the table's Edit mode) win over the file's and survive re-uploads / re-matching.
    for sid, over in data.setdefault("vcf_manual", {}).items():
        if sid in sids and over:
            data["vcf"].setdefault(sid, {}).update(over)


def _live(data: dict, key: str) -> dict:
    """The stage's values for the samples still in the run (the column means are taken over these)."""
    return {sid: v for sid, v in data[key].items() if sid not in data["removed"]}


def _hs_cfg(data: dict):
    """BAM QC - HS metrics: the rules saved in "Configure criteria", or the column means of the current data
    (chosen there, and the default until rules are saved); None while there is no data."""
    return QR.active("hs_metrics", _live(data, "hs"))


def _vcf_cfg(data: dict):
    """VCF QC: the saved rules or the column means. Columns that are hidden (xlsx-only data has no ALT
    variants / VCF size / BAM size) are not judged, so they cannot mark every sample Incomplete."""
    hidden = C.vcf_hidden_keys(data["vcf"])
    cfg = QR.active("vcf_qc", _live(data, "vcf"), hidden)
    if QR.uses_rules(cfg) and hidden:
        cfg = {**cfg, "rules": [r for r in cfg["rules"] if r.get("metric") not in hidden]}
    return cfg


def _hs_eval(cfg, data: dict, sid):
    if is_ntc(sid):  # negative control: no status
        return None
    res = QR.evaluate(cfg, data["hs"].get(sid), (data["hs_status_override"] or {}).get(sid))
    if res and res["key"] == "fail":
        res["reason"] = QR.fail_reason(cfg, data["hs"].get(sid), res)
    return res


def _vcf_eval(cfg, data: dict, sid):
    """The VCF QC verdict of one sample: below the column mean in any metric = Fail, unless set by hand."""
    if is_ntc(sid):
        return None
    res = QR.evaluate(cfg, data["vcf"].get(sid), (data["vcf_status_override"] or {}).get(sid))
    if res and res["key"] == "fail":
        res["reason"] = QR.fail_reason(cfg, data["vcf"].get(sid), res, {f[1]: f[2] for f in C.VCF_FIELDS})
    return res


@router.post("/stages/snv/upload")
async def upload_snv(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                     user: models.User = Depends(primary)):
    """The run's relatedness .tsv / .csv (optional stage). A new file replaces the old one."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    name = Path(file.filename or "relatedness.tsv").name
    raw = await _read_upload(file)
    try:
        pairs = C.parse_snv_table(raw.decode("utf-8-sig", errors="replace"), "," if name.lower().endswith(".csv") else "\t")
    except C.StageError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{name}: {e.message}")
    data["snv"] = {"file": name, "by": user.full_name, "at": datetime.utcnow().isoformat(), "pairs": pairs}
    _save(db, d, data, user)
    return _state(run, d)


@router.delete("/stages/snv")
def clear_snv(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    data.pop("snv", None)
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/vcf/upload")
async def upload_vcf(run_number: str, files: List[UploadFile] = File(...), db: Session = Depends(get_db),
                     user: models.User = Depends(primary)):
    """Adds a batch of variant-summary .txt files, or combined .tsv/.csv tables (one row per sample).
    A file (or table row) with the same name replaces the old one."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    store = data["vcf_files"]
    notes: list[str] = []
    added = 0
    for f in files:
        name = Path(f.filename or "summary.txt").name
        ext = Path(name).suffix.lower()
        if ext in (".tsv", ".csv", ".xlsx"):
            # A combined table / the total-records workbook: every row becomes its own entry, matched like one .txt file per sample.
            raw = await _read_upload(f)
            try:
                if ext == ".xlsx":
                    rows, table_notes = C.parse_vcf_xlsx(raw)
                else:
                    rows, table_notes = C.parse_vcf_table(raw.decode("utf-8-sig", errors="replace"), "," if ext == ".csv" else "\t")
            except C.StageError as e:
                notes.append(f"{name}: {e.message}")
                continue
            notes.extend(f"{name}: {n}" for n in table_notes)
            now = datetime.utcnow().isoformat()
            for r in rows:
                entry = f"{r['sample']} ({name})"
                store[entry] = {"name": entry, "sha": None, "size": None, "genid": r["genid"], "row_genid": r["genid"],
                                "source": name, "status": "error" if r.get("error") else "uploaded",
                                "sample_id": None, "message": r.get("error"), "values": r.get("values"), "samples": 1,
                                "uploaded_at": now, "uploaded_by": user.full_name}
                if r.get("error"):
                    notes.append(f"{entry}: {r['error']}")
                added += 1
            continue
        if ext != ".txt":
            notes.append(f"{name}: not a .txt, .tsv, .csv or .xlsx file — skipped")
            continue
        raw = await _read_upload(f)
        meta = {"name": name, "sha": hashlib.sha256(raw).hexdigest(), "size": len(raw), "genid": C.vcf_genid(name),
                "status": "uploaded", "sample_id": None, "message": None, "values": None, "samples": None,
                "uploaded_at": datetime.utcnow().isoformat(), "uploaded_by": user.full_name}
        try:
            vals = C.parse_vcf_summary(raw.decode("utf-8-sig", errors="replace"))
            meta["samples"] = vals.pop("samples")
            meta["values"] = vals
        except C.StageError as e:
            meta.update(status="error", message=e.message)
            notes.append(f"{name}: {e.message}")
        store[name] = meta
        added += 1
    _match_vcf_files(data, _all_samples(d)["samples"])
    for m in store.values():
        if m["status"] == "unmatched" and m["uploaded_by"] == user.full_name:
            notes.append(f"{m['name']}: {m['message']}")
    _save(db, d, data, user)
    return {"added": added, "notes": notes[:60], "state": _state(run, d)}


class VcfRows(BaseModel):
    rows: List[dict]  # {sample_id, total_records, alt_variants, merged_vcf_mb, deduped_bam_gb}; blank = use the file's value


@router.put("/stages/vcf")
def save_vcf(run_number: str, body: VcfRows, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Saves values typed in the table. They are kept as overrides on top of the uploaded files."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    samples = _samples(d)["samples"]
    ids = {s["sample_id"] for s in samples}
    manual = data.setdefault("vcf_manual", {})
    _match_vcf_files(data, _all_samples(d)["samples"])
    file_by_sid: dict[str, dict] = {}
    for m in sorted(data["vcf_files"].values(), key=lambda m: m["uploaded_at"]):
        if m["status"] in ("processed", "superseded") and m.get("sample_id") and m.get("values"):
            file_by_sid.setdefault(m["sample_id"], {}).update(m["values"])
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        over = manual.setdefault(sid, {})
        file_vals = file_by_sid.get(sid) or {}
        for label, key, _, is_int in C.VCF_FIELDS:
            raw = str(row.get(key) if row.get(key) is not None else "").strip().replace(",", "")
            if not raw:
                over.pop(key, None)
                continue
            try:
                num = float(raw)
                if num < 0 or num != num:
                    raise ValueError
            except ValueError:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{sid}: '{row.get(key)}' is not a valid number for {label.replace('Avg ', '')}")
            num = int(round(num)) if is_int else round(num, 6)
            if file_vals.get(key) == num:
                over.pop(key, None)
            else:
                over[key] = num
        if not over:
            manual.pop(sid, None)
    _match_vcf_files(data, _all_samples(d)["samples"])
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/vcf/rematch")
def rematch_vcf(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Re-runs the Gen_ID matching (use after filling in or changing Gen_IDs in Sample Info)."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    _match_vcf_files(data, _all_samples(d)["samples"])
    _save(db, d, data, user)
    return _state(run, d)


@router.delete("/stages/vcf/files")
def clear_vcf(run_number: str, name: Optional[str] = None, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Removes one uploaded summary file (?name=) or all of them."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    if name:
        data["vcf_files"].pop(name, None)
    else:
        data["vcf_files"] = {}
        data["vcf_status_override"] = {}
    _match_vcf_files(data, _all_samples(d)["samples"])
    _save(db, d, data, user)
    return _state(run, d)


@router.get("/stages/vcf/download")
def download_vcf(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """The VCF QC sheet alone, in the Standard AL's sample order."""
    run = _run(db, run_number)
    d = _draft(db, run)
    al, data = _samples(d), _data(d)
    if not data["vcf"]:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No VCF summary has been matched to a sample yet")
    ordered = C.ordered_samples(al["samples"], data["sample_info"])
    vcf_cfg = _vcf_cfg(data)
    vcf_qc = {s["sample_id"]: _vcf_eval(vcf_cfg, data, s["sample_id"]) for s in ordered}
    xlsx, _, _ = C.build_workbook(
        d.standard_al_path, ordered, C.info_with_extras(data["sample_info"], _all_samples(d)), data["fastp"], data["hs"], data["tat"],
        al.get("run_label"), al.get("platform"), run.run_number, only_sheets=["VCF QC"], vcf=data["vcf"],
        vcf_qc=vcf_qc, vcf_rules=bool(vcf_cfg))
    save_export(xlsx, f"{run.run_number}_VCF_QC.xlsx", run.run_number)
    return Response(xlsx, media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f'attachment; filename="{run.run_number}_VCF_QC.xlsx"'})


class FastpStatusRows(BaseModel):
    rows: List[dict]  # {sample_id, status: "pass" | "fail"; empty = back to the thresholds}


@router.put("/stages/fastp/status")
def save_fastp_status(run_number: str, body: FastpStatusRows, db: Session = Depends(get_db),
                      user: models.User = Depends(primary)):
    """A Fastp Status chosen by hand; kept apart from the values so re-uploads never reset it."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    for row in body.rows:
        sid, val = row.get("sample_id"), str(row.get("status") or "").strip()
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        if val and val not in ("pass", "fail"):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown status '{val}'")
        if val:
            data["fastp_status_override"][sid] = val
        else:
            data["fastp_status_override"].pop(sid, None)
    _save(db, d, data, user)
    return _state(run, d)


class QcStatusRows(BaseModel):
    rows: List[dict]  # {sample_id, status: "pass" | "fail"; empty = back to the automatic (mean-based) status}


@router.put("/stages/{stage}/qc-status")
def save_qc_status(run_number: str, stage: str, body: QcStatusRows, db: Session = Depends(get_db),
                   user: models.User = Depends(primary)):
    """BAM QC - HS metrics / VCF QC: a Status chosen by hand. Kept apart from the values, so uploads and edits
    (which recalculate the means and the automatic statuses) never reset it; empty goes back to automatic."""
    key = {"hs_metrics": "hs_status_override", "vcf_qc": "vcf_status_override"}.get(stage)
    if not key:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown stage")
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    for row in body.rows:
        sid, val = row.get("sample_id"), str(row.get("status") or "").strip().lower()
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        if val and val not in ("pass", "fail"):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown status '{val}'")
        if val:
            data[key][sid] = val
        else:
            data[key].pop(sid, None)
    _save(db, d, data, user)
    return _state(run, d)


class FastpReviewRows(BaseModel):
    rows: List[dict]  # {sample_id, review: free text; empty = pending review}


@router.put("/stages/fastp/review")
def save_fastp_review(run_number: str, body: FastpReviewRows, db: Session = Depends(get_db),
                      user: models.User = Depends(primary)):
    """Review marks are kept apart from the Fastp values, so re-uploads and re-processing never reset them."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    for row in body.rows:
        sid, val = row.get("sample_id"), str(row.get("review") or "").strip()
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        if len(val) > 500:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "The review text is limited to 500 characters")
        if val:
            data["fastp_review"][sid] = val
        else:
            data["fastp_review"].pop(sid, None)
    _save(db, d, data, user)
    return _state(run, d)


class ReasonBody(BaseModel):
    stage: str
    sample_id: str
    reason: str = ""  # empty = back to the automatic reason


@router.put("/stages/reason")
def save_reason(run_number: str, body: ReasonBody, db: Session = Depends(get_db),
                user: models.User = Depends(primary)):
    """A "Reason for fail" typed by hand. Only the text changes, never a value or status."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    if body.stage not in ("fastp", "gender", "hs", "vcf"):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown stage")
    if body.sample_id not in {s["sample_id"] for s in _samples(d)["samples"]}:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{body.sample_id}'")
    text = " ".join(body.reason.split())[:500]
    edits = data["reason_edits"].setdefault(body.stage, {})
    if text:
        edits[body.sample_id] = text
    else:
        edits.pop(body.sample_id, None)
    _save(db, d, data, user)
    return _state(run, d)


class TatRows(BaseModel):
    rows: List[dict]  # {sample_id, tat}


@router.put("/stages/checklist")
def save_checklist(run_number: str, body: TatRows, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """The checklist is derived; the values entered here are TAT (blank in the reference), the Review
    note and, optionally, a hand-chosen PASS / FAIL Status that replaces the computed one.
    Gender columns are copied from Sample Info and are never changed by this stage."""
    run = _run(db, run_number)
    _editable(run)
    return _apply_checklist(db, run, body, user, reopen=True)


@router.put("/stages/checklist/post")
def save_checklist_post(run_number: str, body: TatRows, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Post-processing → Checklist edit: the same fields as the builder's Checklist, by Primary Team or
    either head, at any stage of the run (also after the consolidated Excel was submitted). On a run
    that is no longer editable a TAT change does not re-open the Checklist stage."""
    run = _run(db, run_number)
    locked = run.status == "completed" or STAGE_INDEX[run.current_stage] > STAGE_INDEX["excel_uploaded"]
    return _apply_checklist(db, run, body, user, reopen=not locked)


def mark_downloaded(db: Session, d: models.ConsolidatedDraft, user: models.User, sample_ids: Optional[list] = None):
    """Notes that these samples' checklists (None = every sample of the run) were downloaded, for the
    Checklist Tracker. A download is not an edit: the run's "updated" date and name stay as they were."""
    data = _data(d)
    if sample_ids is None:
        sample_ids = [s["sample_id"] for s in _samples(d)["samples"]]
    log = data.setdefault("checklist_tracker", {}).setdefault("downloads", {})
    today = datetime.now().strftime("%d-%m-%Y")
    for sid in sample_ids:
        log[sid] = {"on": today, "by": user.full_name}
    d.data_json = json.dumps(data)
    flag_modified(d, "updated_at")  # keeps the old value instead of the on-update "now"
    db.commit()


def _apply_extra(data: dict, sid: str, row: dict):
    """Checklist Given To / Received By (free text), Project File Status (Yes, No or typed text): kept per sample."""
    for field, label in C.CHECKLIST_EXTRA:
        if field not in row:
            continue
        v = re.sub(r"\s+", " ", str(row.get(field) or "").strip())
        if len(v) > 200:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{label} is limited to 200 characters")
        if field in C.YES_NO_FIELDS:
            v = next((y for y in C.YES_NO if y.lower() == v.lower()), v)  # "yes" -> "Yes"; other text stays
        mine = data["checklist_extra"].setdefault(sid, {})
        if v:
            mine[field] = v
        else:
            mine.pop(field, None)
        if not mine:
            data["checklist_extra"].pop(sid, None)


def _apply_checklist(db: Session, run: models.Run, body: "TatRows", user: models.User, reopen: bool):
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    tat_changed = False
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        for field in ("tat", "review"):
            if field not in row:
                continue
            v = row.get(field)
            if field == "review" and v is not None and len(str(v).strip()) > 500:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "The review text is limited to 500 characters")
            before = data[field].get(sid)
            if v is None or str(v).strip() == "":
                data[field].pop(sid, None)
            else:
                data[field][sid] = str(v).strip()
            tat_changed |= field == "tat" and data[field].get(sid) != before
        # ITDose status / Repeat Expansion are Sample-Info values shown in the Checklist; edited here they are
        # saved into Sample Info (one source, so both views agree). Optional fields: no stage is re-opened.
        # Gender_TRF / Gender_IGV are edited the same way (Gender Info stage → Edit).
        for field in ("itdose_status", "repeat_results", "gender_trf", "gender_igv"):
            if field not in row:
                continue
            v = str(row.get(field) or "").strip()
            if len(v) > 200:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "ITDose status / Repeat Expansion is limited to 200 characters")
            cur = data["sample_info"].setdefault(sid, {})
            if v:
                cur[field] = v
            else:
                cur.pop(field, None)
        _apply_extra(data, sid, row)
        if "status" in row:  # PASS / FAIL chosen by hand; empty = back to the automatic Status
            v = str(row.get("status") or "").strip().upper()
            if v not in ("", "PASS", "FAIL"):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "Status must be PASS or FAIL (or empty for automatic)")
            if v:
                data["status_override"][sid] = v
            else:
                data["status_override"].pop(sid, None)
    # A review note (e.g. how a gender mismatch was resolved) doesn't change the checklist's data,
    # so it doesn't re-open a finished stage; a TAT change still does.
    if tat_changed and reopen:
        data["done"]["checklist"] = False
    _save(db, d, data, user)
    return _state(run, d)


class HsRows(BaseModel):
    rows: List[dict]  # {sample_id, metrics: {METRIC_NAME: value}}


@router.put("/stages/hs_metrics")
def save_hs(run_number: str, body: HsRows, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Manual entry / paste of HS metrics. Values are stored with the precision typed."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    known = set(C.hs_metric_labels()) | {C.HS_FORMULA_METRIC, "PCT_TARGET_BASES_5X"}
    touched = False
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        for field in ("status", "review"):
            if field in row:
                t = str(row.get(field) or "").strip()
                if len(t) > 500:
                    raise HTTPException(status.HTTP_400_BAD_REQUEST, f"The {field} text is limited to 500 characters")
                note = data["hs_notes"].setdefault(sid, {})
                if t:
                    note[field] = t
                else:
                    note.pop(field, None)
                if not note:
                    data["hs_notes"].pop(sid, None)
            elif not row.get("metrics"):
                continue
        if not row.get("metrics"):
            continue
        touched = True
        cur = data["hs"].setdefault(sid, {})
        if "PCT_TARGET_BASES_1X" in row["metrics"]:
            cur.pop(C.HS_FORMULA_METRIC, None)  # worked out again from the new 1X, unless typed in the same save
        for k, v in (row.get("metrics") or {}).items():
            if k not in known:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown metric '{k}'")
            v = None if v is None or str(v).strip() == "" else C._num(str(v).strip())
            if v is None:
                cur.pop(k, None)
            else:
                cur[k] = v
        if not cur:
            data["hs"].pop(sid, None)
    if touched:
        _invalidate(data, "hs_metrics")
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/hs_metrics/upload")
async def upload_hs(run_number: str, files: List[UploadFile] = File(...), db: Session = Depends(get_db),
                    user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    uploaded = [(f.filename or "file", await _read_upload(f)) for f in files]
    result, notes = C.parse_hs_files(uploaded, _all_samples(d)["samples"],
                                     {k: v.get("gen_id") for k, v in data["sample_info"].items()})
    if not result:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {
            "message": "No BAM QC - HS metrics were read from this file — no sample matched.",
            "details": notes or ["Make sure the Gen_IDs are filled in (Sample Info) and match the column headers of the file."]})
    for sid, m in result.items():
        data["hs"][sid] = m
    data["hs_files"] = sorted(set(data["hs_files"]) | {n for n, _ in uploaded})[:200]
    _invalidate(data, "hs_metrics")
    _save(db, d, data, user)
    return {"matched": len(result), "notes": notes, "state": _state(run, d)}


@router.delete("/stages/checklist/gender")
def clear_gender(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Undo a gender upload: blank Gender_IGV for every sample (nothing else is touched)."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    for v in data["sample_info"].values():
        v.pop("gender_igv", None)
    data["gender_snapshots"] = {}
    data["done"]["checklist"] = False
    _save(db, d, data, user)
    return _state(run, d)


@router.delete("/stages/{stage}/data")
def clear_stage(run_number: str, stage: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    key = {"sample_info": "sample_info", "fastp": "fastp", "hs_metrics": "hs", "checklist": "tat"}.get(stage)
    if not key:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown stage")
    data[key] = {}
    if stage == "fastp":
        data["fastp_review"] = {}
        data["fastp_status_override"] = {}
    if stage == "fastp":  # the HTML files stay; they simply go back to "waiting to be processed"
        for m in data["fastp_html"].values():
            m.update(status="uploaded", sample_id=None, message=None, values=None)
    if stage == "checklist":
        data["review"] = {}
        data["status_override"] = {}
        data["checklist_extra"] = {}
    if stage == "hs_metrics":
        data["hs_files"] = []
        data["hs_status_override"] = {}
    _invalidate(data, stage)
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/{stage}/complete")
def complete_stage(run_number: str, stage: str, partial: bool = False, db: Session = Depends(get_db),
                   user: models.User = Depends(primary)):
    """`partial` (Fastp only): finish the stage while some samples still have no Fastp data — their
    reports are added later. Values that are present must still be valid. The final submit re-checks
    every stage from scratch, so it still needs every sample's Fastp data."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    al, data = _samples(d), _data(d)
    # Fastp is judged on every sample (so it can only be completed fully when none is missing); the later
    # stages on the samples being submitted.
    errors, _ = _stage_errors(stage, al if stage == "fastp" else _eff(al, data), data)
    if partial and stage == "fastp":
        errors = [e for e in errors if not e.endswith(": no Fastp data")]
        if not any(data["fastp"].get(s["sample_id"]) for s in al["samples"]):
            errors = ["Add Fastp values for at least one sample first."]
    if errors:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            {"message": f"'{C.STAGE_TITLES[stage]}' cannot be completed yet.", "details": errors[:50]})
    data["done"][stage] = True
    if stage == "fastp":
        data["only_processed"] = bool(partial)
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/stages/{stage}/reopen")
def reopen_stage(run_number: str, stage: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    if stage not in C.STAGE_IDS:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown stage")
    data = _data(d)
    _invalidate(data, stage)
    _save(db, d, data, user)
    return _state(run, d)


class RemoveSamplesBody(BaseModel):
    sample_ids: List[str]
    reason: str = ""
    kind: str = ""  # "pending" / "cancelled" (marked on Sample Info, listed on the dashboard); "" = plain removal


@router.post("/samples/remove")
def remove_samples(run_number: str, body: RemoveSamplesBody, db: Session = Depends(get_db),
                   user: models.User = Depends(primary)):
    """Takes samples out of this run's build (marked Pending / Cancelled, or their files failed MD5sum): they no longer appear in
    any stage, the consolidated Excel or the mail report. Their entered data is kept, so restoring brings
    it back. The 'Standard AL' sheet of the workbook stays exactly as the RAW Excel was uploaded."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    ids = {s["sample_id"] for s in _all_samples(d)["samples"]}
    unknown = [i for i in body.sample_ids if i not in ids]
    if unknown:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Not samples of this run: {', '.join(unknown)}")
    left = ids - set(data["removed"]) - set(body.sample_ids)
    if not left:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Every sample of the run would be removed; at least one must stay.")
    at = datetime.utcnow().isoformat(timespec="seconds") + "Z"
    for sid in body.sample_ids:
        data["removed"][sid] = {"reason": body.reason.strip(), "by": user.full_name, "at": at}
        if body.kind in ("pending", "cancelled"):
            data["removed"][sid]["kind"] = body.kind
    _save(db, d, data, user)
    return _state(run, d)


@router.post("/samples/restore")
def restore_samples(run_number: str, body: RemoveSamplesBody, db: Session = Depends(get_db),
                    user: models.User = Depends(primary)):
    """Puts removed samples back into the run. Finished stages are re-opened, since they were
    completed without these samples."""
    run = _run(db, run_number)
    _editable(run)
    d = _draft(db, run)
    data = _data(d)
    back = [sid for sid in body.sample_ids if data["removed"].pop(sid, None) is not None]
    if back:
        _invalidate(data, *C.STAGE_IDS)
    _save(db, d, data, user)
    return _state(run, d)


# --------------------------------------------------------------------------- sample upload status

class UploadStatusBody(BaseModel):
    run_number: str
    sample_id: str
    status: str  # "uploaded" | "pending"
    reason: str = ""


@overview_router.get("/sample-status")
def list_sample_status(db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Every run's samples as Uploaded / Pending (Post-processing → Sample upload)."""
    drafts = {d.run_id: d for d in db.query(models.ConsolidatedDraft).all()}
    out = []
    for run in db.query(models.Run).order_by(models.Run.updated_at.desc()).all():
        d = drafts.get(run.id)
        if not d and STAGE_INDEX[run.current_stage] <= STAGE_INDEX["excel_uploaded"]:
            d = _adopt_raw_attachment(db, run)
        if not d:
            continue
        data = _data(d)
        for s in _all_samples(d)["samples"]:
            sid = s["sample_id"]
            removed = data["removed"].get(sid)
            # Cancelled and plainly removed samples are no longer part of the run.
            if removed and removed.get("kind") != "pending":
                continue
            mark = removed or (data.get("upload_status") or {}).get(sid) or {}
            out.append({
                "run_number": run.run_number, "sample_id": sid, "sample_name": s.get("sample_name") or "",
                "anderson_id": s.get("anderson_id") or "",
                "status": "pending" if removed else mark.get("status", "uploaded"),
                "reason": mark.get("reason") or "", "by": mark.get("by") or "", "at": mark.get("at") or "",
                "locked": bool(removed),  # marked Pending on Sample Info: restored there
            })
    return out


@overview_router.put("/sample-status")
def set_sample_status(body: UploadStatusBody, db: Session = Depends(get_db),
                      user: models.User = Depends(readers)):
    """A tracking label only: it leaves the sample in the build, so it can change after submission."""
    if body.status not in ("uploaded", "pending"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Status must be Uploaded or Pending.")
    d = _draft(db, _run(db, body.run_number))
    data = _data(d)
    removed = data["removed"].get(body.sample_id)
    if removed and removed.get("kind") == "pending":
        # Marked on Sample Info: the status is restored there, but the reason can be written from here.
        removed["reason"] = body.reason.strip()
        d.data_json = json.dumps(data)
        db.commit()
        return {"status": removed["kind"], "reason": removed["reason"]}
    if body.sample_id not in {s["sample_id"] for s in _samples(d)["samples"]}:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{body.sample_id} is not an active sample of this run.")
    mark = {"status": body.status, "reason": body.reason.strip(),
            "by": user.full_name, "at": datetime.utcnow().isoformat(timespec="seconds") + "Z"}
    data.setdefault("upload_status", {})[body.sample_id] = mark
    d.data_json = json.dumps(data)
    db.commit()
    return mark


# --------------------------------------------------------------------------- generate / submit

@router.get("/preview")
def preview(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    run = _run(db, run_number)
    _, pv = _generate(run, _draft(db, run))
    return pv


def _workbook_summary(run: models.Run, d: models.ConsolidatedDraft, edits: dict | None = None) -> dict:
    """The stage-wise summary of the workbook as it would be generated now, with `edits` applied, and as
    `report` the lines the PDF's summary page prints for it."""
    import os
    import tempfile
    from .. import qc_summary, run_pdf
    xlsx, _ = _generate(run, d)
    fd, path = tempfile.mkstemp(suffix=".xlsx")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(xlsx)
        auto = qc_summary.build(path)
        report = run_pdf._summary_items(run_pdf.summary_plan(run.run_number, path, edits))
        return qc_summary.apply_edits(auto, edits) | {"report": report}
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


@router.get("/summary")
def qc_summary_of_workbook(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Stage-wise QC summary (Fastp / HS metrics / Gender pass-fail with reasons, overall QC) of the workbook
    as it would be generated now — the Summary tab of Review & submit — with any wording edited by hand."""
    run = _run(db, run_number)
    d = _draft(db, run)
    return _workbook_summary(run, d, _data(d).get("summary_edits"))


class SummaryEditBody(BaseModel):
    texts: Dict[str, str]  # {stage id or "overall": sentence}; empty or equal to the generated one = back to generated


@router.put("/summary")
def edit_qc_summary(run_number: str, body: SummaryEditBody, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Saves the summary wording edited by hand. Only the text changes — no QC value, status or stage is touched,
    so it is allowed also after the Excel was submitted. The PDF and the report mail use the edited wording."""
    run = _run(db, run_number)
    d = _draft(db, run)
    auto = _workbook_summary(run, d)  # no edits: the generated wording an edit is compared with
    current = {st["id"]: st["sentence"] for st in auto["stages"]} | {"overall": auto["overall"]["sentence"]}
    data = _data(d)
    edits = dict(data.get("summary_edits") or {})
    for key, text in body.texts.items():
        if key not in current:
            continue
        text = " ".join(text.split())[:1500]
        if not text or text == current[key]:
            edits.pop(key, None)
        else:
            edits[key] = {"text": text, "base": current[key]}
    data["summary_edits"] = edits
    _save(db, d, data, user)
    return _workbook_summary(run, d, edits)


@router.get("/download")
def download(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    run = _run(db, run_number)
    xlsx, _ = _generate(run, _draft(db, run))
    save_export(xlsx, f"{run.run_number}_consolidated.xlsx", run.run_number)
    return Response(xlsx, media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f'attachment; filename="{run.run_number}_consolidated.xlsx"'})


# Sheets each stage contributes, in stage order. "with previous" adds every earlier stage's sheets.
_STAGE_SHEETS = {"sample_info": "Sample-Info", "fastp": "Fastp", "checklist": "Checklist", "hs_metrics": "BAM QC - HS metrics"}


@router.get("/stages/{stage}/download")
def download_stage(run_number: str, stage: str, with_previous: bool = False,
                   db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Excel of one stage's data as it stands now (no completion required), either just that
    stage's sheet or that stage plus every stage before it."""
    if stage not in _STAGE_SHEETS:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Unknown stage")
    run = _run(db, run_number)
    d = _draft(db, run)
    al, data = _samples(d), _data(d)
    if not _has_data(stage, data):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "There is no data in this stage yet")
    stages = C.STAGE_IDS[: C.STAGE_IDS.index(stage) + 1] if with_previous else [stage]
    xlsx = _partial_workbook(run, d, [_STAGE_SHEETS[x] for x in stages])
    suffix = f"{stage}_with_previous" if with_previous else stage
    save_export(xlsx, f"{run.run_number}_{suffix}.xlsx", run.run_number)
    if "checklist" in stages:
        mark_downloaded(db, d, user)
    return Response(xlsx, media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f'attachment; filename="{run.run_number}_{suffix}.xlsx"'})


def _partial_workbook(run: models.Run, d: models.ConsolidatedDraft, sheets: list[str]) -> bytes:
    """Some sheets of the consolidated workbook as the data stands now (no completion required)."""
    al, data = _samples(d), _data(d)
    ordered = C.ordered_samples(al["samples"], data["sample_info"])
    fp_analysis = data.get("fastp_analysis") or "exome"
    fp_cfg = FT.load(fp_analysis)
    hs_cfg, vcf_cfg = _hs_cfg(data), _vcf_cfg(data)
    fastp_status = {s["sample_id"]: _fastp_eval(fp_cfg, data, s["sample_id"])
                   for s in ordered}
    fastp_reason = {s["sample_id"]: FT.explain(fp_cfg, (data["fastp"].get(s["sample_id"]) or {}).get("after") or {},
                                                fastp_status.get(s["sample_id"]))
                   for s in ordered}
    hs_qc = {s["sample_id"]: _hs_eval(hs_cfg, data, s["sample_id"]) for s in ordered}
    vcf_qc = {s["sample_id"]: _vcf_eval(vcf_cfg, data, s["sample_id"]) for s in ordered}
    xlsx, _, _ = C.build_workbook(
        d.standard_al_path, ordered, C.info_with_extras(data["sample_info"], _all_samples(d)), data["fastp"], data["hs"], data["tat"],
        al.get("run_label"), al.get("platform"), run.run_number,
        only_sheets=sheets, review=data["review"], vcf=data["vcf"],
        fastp_status=fastp_status, fastp_reason=fastp_reason, fastp_review=data["fastp_review"],
        hs_notes=data["hs_notes"], hs_qc=hs_qc, vcf_qc=vcf_qc, hs_rules=bool(hs_cfg), vcf_rules=bool(vcf_cfg),
        status_override=data["status_override"], checklist_extra=data["checklist_extra"],
        reason_edits=data["reason_edits"],
    )
    return xlsx


def _checklist_subset(db: Session, run_number: str, failed: bool) -> Response:
    """The Checklist rows of the samples that passed (or failed) Build QC, as Excel: Status PASS / FAIL
    after any Status set by hand. Only PASS samples go on to Post-processing; the failed ones (with
    their reasons in Status) are listed and downloaded separately."""
    run = _run(db, run_number)
    wb = openpyxl.load_workbook(io.BytesIO(_partial_workbook(run, _draft(db, run), ["Checklist"])))
    ws = wb["Checklist"]
    head = [str(c.value or "").strip() for c in ws[1]]
    if "Status" not in head:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "The Checklist sheet has no Status column")
    col = head.index("Status") + 1
    for r in range(ws.max_row, 1, -1):  # bottom-up, so deleting a row never shifts one still to check
        is_fail = str(ws.cell(r, col).value or "").strip().upper().startswith("FAIL")
        is_pass = str(ws.cell(r, col).value or "").strip().upper().startswith("PASS")
        if not (is_fail if failed else is_pass):
            ws.delete_rows(r)
    if ws.max_row < 2:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "No samples failed Build QC in this run" if failed else "No samples passed Build QC in this run")
    ws.title = "Failed samples" if failed else "Passed samples"
    ws.freeze_panes = "A2"
    buf = io.BytesIO()
    wb.save(buf)
    name = f"{run.run_number}_{'failed' if failed else 'passed'}_samples.xlsx"
    save_export(buf.getvalue(), name, run.run_number)
    return Response(buf.getvalue(), media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/checklist/pdf")
def checklist_pdf(run_number: str, which: str = "all", download: bool = False,
                  db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """The Checklist as a printable PDF: every sample, or only those that passed / failed Build QC.
    Opened in the browser's PDF viewer for printing, or saved with download=true."""
    if which not in ("all", "passed", "failed"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "which must be all, passed or failed")
    run = _run(db, run_number)
    d = _draft(db, run)
    xlsx = _partial_workbook(run, d, ["Checklist"])
    label = {"all": "Checklist", "passed": "Checklist - passed samples", "failed": "Checklist - failed samples"}[which]
    try:
        pdf = CP.build(xlsx, f"{run.run_number} {label}", which)
    except Exception as e:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, f"The Checklist PDF could not be built: {e}")
    name = f"{run.run_number}_checklist{'' if which == 'all' else '_' + which}.pdf"
    save_export(pdf, name, run.run_number)
    mark_downloaded(db, d, user, None if which == "all" else [
        sid for sid, st in _checklist_statuses(d).items() if str(st).upper().startswith("PASS") == (which == "passed")])
    return Response(pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'{"attachment" if download else "inline"}; filename="{name}"'})


@router.get("/failed/download")
def download_failed(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Samples that failed Build QC, with the reasons (Post-processing → Checklist → Failed samples)."""
    return _checklist_subset(db, run_number, failed=True)


@router.get("/passed/download")
def download_passed(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Samples that passed Build QC: the ones that go on to Post-processing."""
    return _checklist_subset(db, run_number, failed=False)


# --------------------------------------------------------------------------- Post-processing: TAT sheet

def _checklist_statuses(d: models.ConsolidatedDraft) -> dict:
    """{sample_id: Checklist Status}: "PASS" or "FAIL – <stages>", a Status set by hand winning —
    the same result as the Checklist sheet's Status column."""
    al, data = _samples(d), _data(d)
    ordered = C.ordered_samples(al["samples"], data["sample_info"])
    fp_cfg = FT.load(data.get("fastp_analysis") or "exome")
    hs_cfg, vcf_cfg = _hs_cfg(data), _vcf_cfg(data)
    out = {}
    for s in ordered:
        sid = s["sample_id"]
        manual = data["status_override"].get(sid)
        if manual in ("PASS", "FAIL"):
            out[sid] = manual
            continue
        v = data["sample_info"].get(sid) or {}
        out[sid] = C.checklist_status(
            _fastp_eval(fp_cfg, data, sid),
            _hs_eval(hs_cfg, data, sid), bool(hs_cfg), bool(data["hs"].get(sid)),
            (data["hs_notes"].get(sid) or {}).get("status"), _vcf_eval(vcf_cfg, data, sid), bool(vcf_cfg),
            bool(data["vcf"].get(sid)), v.get("gender_trf"), v.get("gender_igv"))
    return out


def _checklist_fail_reasons(d: models.ConsolidatedDraft, statuses: dict) -> dict:
    """{sample_id: why} for the samples whose Checklist Status is FAIL, stage by stage."""
    data = _data(d)
    fp_cfg = FT.load(data.get("fastp_analysis") or "exome")
    hs_cfg, vcf_cfg = _hs_cfg(data), _vcf_cfg(data)

    def rules_text(cfg, res, values):
        """The metrics that failed an HS / VCF rule, with the sample's values."""
        mean = cfg.get("mode") == "mean"
        rules = {} if mean else {r["id"]: r for r in cfg["rules"]}
        names = [key if mean else rules[key]["metric"] for key, verdict in res["details"].items() if verdict == "fail"]
        return ", ".join(f"{m} {(values or {}).get(m)}" + (" below the run mean" if mean else " outside the rule") for m in names)

    out = {}
    for sid, status_text in statuses.items():
        if not str(status_text).upper().startswith("FAIL"):
            continue
        why = []
        stages = str(status_text)
        by_hand = data["status_override"].get(sid) == "FAIL"
        info = data["sample_info"].get(sid) or {}
        res = _fastp_eval(fp_cfg, data, sid)
        if res is not None and res.get("pass") is False:
            text = FT.explain(fp_cfg, (data["fastp"].get(sid) or {}).get("after") or {}, res)
            why.append(f"Fastp: {text or res['label']}")
        trf, igv = info.get("gender_trf"), info.get("gender_igv")
        if C.gender_status(trf, igv) == "Mismatch":
            why.append(f"Gender mismatch: TRF {trf}, IGV {igv}")
        for name, cfg, store, ev in (("HS metrics", hs_cfg, "hs", _hs_eval), ("VCF QC", vcf_cfg, "vcf", _vcf_eval)):
            if not by_hand and name not in stages:
                continue
            qc = ev(cfg, data, sid) if cfg else None
            text = rules_text(cfg, qc, data[store].get(sid)) if qc and qc["key"] == "fail" else ""
            if text or name in stages:
                why.append(f"{name}: {text or 'marked Fail by hand'}")
        if by_hand:
            why.insert(0, "Status set to FAIL by hand")
        out[sid] = "; ".join(why) or stages
    return out


def _gen_map(data: dict, sids: List[str]) -> Dict[str, str]:
    """Gen_ID -> sample_id for this run; a Gen_ID shared by several samples is ambiguous and left out."""
    seen: Dict[str, Optional[str]] = {}
    for sid in sids:
        g = str((data["sample_info"].get(sid) or {}).get("gen_id") or "").strip()
        if g:
            seen[g] = None if g in seen else sid
    return {g: sid for g, sid in seen.items() if sid}


def _apply_family(notes: dict, gmap: Dict[str, str], changes: Dict[str, dict]):
    """Couple-ID (partner's Gen_ID) and Trio (child's Gen_ID) as one family model:
    couples are symmetric, both parents carry the same child, a child is nobody's partner and
    has one set of parents. Anything that breaks that is refused (400) and nothing is saved."""
    gen_of = {sid: g for g, sid in gmap.items()}

    def bad(msg):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, msg)

    def get(sid, f):
        return str((notes.get(sid) or {}).get(f) or "").strip()

    def put(sid, f, v):
        if v:
            notes.setdefault(sid, {})[f] = v
        elif sid in notes:
            notes[sid].pop(f, None)
            if not notes[sid]:
                notes.pop(sid, None)

    def partner(sid):
        return gmap.get(get(sid, "couple_id"))

    def parents_of(child):
        return [x for x in notes if gmap.get(get(x, "trio")) == child]

    def resolve(g, what):
        t = gmap.get(g)
        if not t:
            bad(f"{what} '{g}' is not a Gen_ID on this sheet")
        return t

    for sid, f in changes.items():
        if "couple_id" in f:
            val = str(f["couple_id"] or "").strip()
            old = partner(sid)
            if not val:
                if old and partner(old) == sid:
                    put(old, "couple_id", "")
                put(sid, "couple_id", "")
            else:
                p = resolve(val, "Couple-ID")
                if p == sid:
                    bad("A sample cannot be its own couple partner")
                if parents_of(sid):
                    bad(f"{gen_of[sid]} is the child of another sample and cannot have a couple partner")
                if parents_of(p):
                    bad(f"{val} is the child of another sample and cannot be a couple partner")
                if get(sid, "trio") and gmap.get(get(sid, "trio")) == p or get(p, "trio") and gmap.get(get(p, "trio")) == sid:
                    bad("A parent cannot be the Trio child of their own partner")
                ts, tp = get(sid, "trio"), get(p, "trio")
                if ts and tp and ts != tp:
                    bad(f"{gen_of[sid]} and {val} already have different Trio children ({ts} / {tp}); clear one first")
                for who in (sid, p):  # leave previous partnerships cleanly
                    o = partner(who)
                    if o and o not in (sid, p) and partner(o) == who:
                        put(o, "couple_id", "")
                put(sid, "couple_id", val)
                put(p, "couple_id", gen_of[sid])
                if ts or tp:
                    put(sid, "trio", ts or tp)
                    put(p, "trio", ts or tp)
        if "trio" in f:
            val = str(f["trio"] or "").strip()
            p = partner(sid)
            if not val:
                put(sid, "trio", "")
                if p:
                    put(p, "trio", "")
            else:
                c = resolve(val, "Trio")
                if c == sid or c == p:
                    bad("A parent cannot be the Trio child of themself or their couple partner")
                if parents_of(sid):
                    bad(f"{gen_of[sid]} is a child of another sample and cannot be a parent")
                if get(c, "couple_id") or get(c, "trio"):
                    bad(f"{val} already has a couple partner or a child, so it cannot be a child")
                if any(x not in (sid, p) for x in parents_of(c)):
                    bad(f"{val} is already the child of another family")
                put(sid, "trio", val)
                if p:
                    put(p, "trio", val)


def _tat_view(run: models.Run, d: models.ConsolidatedDraft) -> dict:
    """The TAT sheet of a run: one row per sample that passed Build QC (only those go on to
    Post-processing), TAT from the uploaded helper file, Remarks / Couple-ID typed in the app."""
    al, data = _samples(d), _data(d)
    ts = data["tat_sheet"]
    run_no = ts.get("run_no") or TS.default_run_no(al.get("platform"), al.get("run_label"), run.run_number)
    statuses = _checklist_statuses(d)
    found, notes = ts.get("rows") or {}, ts.get("notes") or {}
    rows, failed = [], []
    gmap = _gen_map(data, [x["sample_id"] for x in al["samples"]])
    child_of: Dict[str, List[str]] = {}
    for psid, pn in notes.items():
        cs = gmap.get(str(pn.get("trio") or "").strip())
        pg = (data["sample_info"].get(psid) or {}).get("gen_id")
        if cs and pg:
            child_of.setdefault(cs, []).append(str(pg).strip())
    for s in C.ordered_samples(al["samples"], data["sample_info"]):
        sid = s["sample_id"]
        if POST_PASSED_ONLY and not str(statuses.get(sid, "")).upper().startswith("PASS"):
            failed.append({"sample_id": sid, "anderson_id": s["anderson_id"], "sample_name": s["sample_name"],
                           "status": statuses.get(sid)})
            continue
        v = data["sample_info"].get(sid) or {}
        hit = found.get(str(s["anderson_id"] or "").strip().upper())
        n = notes.get(sid) or {}
        rows.append({
            "sample_id": sid, "sample_name": s["sample_name"], "anderson_id": s["anderson_id"],
            "gen_id": v.get("gen_id"), "test": v.get("test"), "client": v.get("client"),
            "tat": (hit or {}).get("tat") or "", "tat_raw": (hit or {}).get("tat_raw") or "",
            "category": (hit or {}).get("category") or "",
            "received": n.get("received") or (hit or {}).get("received") or "",
            "received_file": (hit or {}).get("received") or "",
            "in_file": hit is not None, "conflict": (hit or {}).get("conflict") or [],
            "remarks": n.get("remarks") or "", "couple_id": n.get("couple_id") or "", "trio": n.get("trio") or "",
            "child_of": sorted(child_of.get(sid, [])),
            "couple_legacy": bool(n.get("couple_id")) and str(n.get("couple_id")).strip() not in gmap,
        })
    return {
        "run_number": run.run_number, "run_no": run_no, "rows": rows, "failed": failed,
        "passed_only": POST_PASSED_ONLY,
        "file": {k: ts.get(k) for k in ("name", "by", "at", "stats")} if ts.get("name") else None,
    }


@router.get("/tat")
def get_tat(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    run = _run(db, run_number)
    return _tat_view(run, _draft(db, run))


@router.post("/tat/upload")
async def upload_tat(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                     user: models.User = Depends(readers)):
    """The Genome analyst project's TAT helper (TSV / CSV / Excel). It lists samples of many runs:
    only this run's samples are kept (matched on Anderson ID); the rest is counted, not stored."""
    run = _run(db, run_number)
    d = _draft(db, run)
    raw = await _read_upload(file)
    wanted = {str(s["anderson_id"] or "").strip().upper() for s in _samples(d)["samples"] if s.get("anderson_id")}
    try:
        res = TS.parse(raw, file.filename or "", wanted)
    except TS.TatFileError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e))
    data = _data(d)
    ts = data["tat_sheet"]
    ts.update(name=file.filename, by=user.full_name, at=datetime.utcnow().isoformat(timespec="seconds"),
              stats=res["stats"], rows=res["rows"])
    _save(db, d, data, user)
    return _tat_view(run, d)


@router.delete("/tat/upload")
def remove_tat_file(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Remove the uploaded TAT helper file (its TATs go with it). Run_No and the typed
    Remarks / Couple-ID stay, so a new upload picks up where the sheet was."""
    run = _run(db, run_number)
    d = _draft(db, run)
    data = _data(d)
    ts = data["tat_sheet"]
    if not ts.get("name"):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No TAT file has been uploaded for this run")
    for k in ("name", "by", "at", "stats", "rows"):
        ts.pop(k, None)
    _save(db, d, data, user)
    return _tat_view(run, d)


class TatSheetBody(BaseModel):
    run_no: Optional[str] = None
    rows: List[dict] = []  # {sample_id, remarks?, couple_id?}


@router.put("/tat")
def save_tat(run_number: str, body: TatSheetBody, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Run_No and each sample's Remarks / Couple-ID (typed in the app; not in the helper file)."""
    run = _run(db, run_number)
    d = _draft(db, run)
    data = _data(d)
    ts = data["tat_sheet"]
    if body.run_no is not None:
        v = body.run_no.strip()
        if len(v) > 100:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Run_No is limited to 100 characters")
        ts["run_no"] = v or None
    ids = {s["sample_id"] for s in _samples(d)["samples"]}
    notes = ts.setdefault("notes", {})
    fam: Dict[str, dict] = {}
    for row in body.rows:
        sid = row.get("sample_id")
        if sid not in ids:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown sample '{sid}'")
        if "couple_id" in row or "trio" in row:
            fam[sid] = {k: row[k] for k in ("couple_id", "trio") if k in row}
        n = notes.setdefault(sid, {})
        for field, limit in (("remarks", 500), ("received", 20)):
            if field in row:
                t = str(row.get(field) or "").strip()
                if field == "received" and t:  # typed by hand: day first, stored as DD-MM-YYYY
                    dt = TS._date(t.replace("/", "-").replace(".", "-"))
                    if not dt:
                        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Raw Data Received '{t}' is not a date; use DD-MM-YYYY")
                    t = TS.fmt(dt)
                if len(t) > limit:
                    raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{field} is limited to {limit} characters")
                if t:
                    n[field] = t
                else:
                    n.pop(field, None)
        if not n:
            notes.pop(sid, None)
    if fam:
        _apply_family(notes, _gen_map(data, [s["sample_id"] for s in _samples(d)["samples"]]), fam)
    _save(db, d, data, user)
    return _tat_view(run, d)


def _tat_table(view: dict, sample_ids: Optional[List[str]] = None) -> List[list]:
    """The sheet's rows as lists in TS.KEYS order (optionally only the given samples)."""
    keep = set(sample_ids) if sample_ids is not None else None
    return [[view["run_no"] if k == "run_no" else r[k] for k in TS.KEYS]
            for r in view["rows"] if keep is None or r["sample_id"] in keep]


class TatExportBody(BaseModel):
    columns: List[str]  # TS.KEYS names, in the order wanted
    sample_ids: Optional[List[str]] = None  # None = every sample on the sheet
    format: str = "xlsx"


@router.post("/tat/export")
def export_tat(run_number: str, body: TatExportBody, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Customised TAT download: only the chosen columns and samples, as Excel (styled like the full
    sheet, also kept on the shared drive) or CSV."""
    run = _run(db, run_number)
    view = _tat_view(run, _draft(db, run))
    bad = [c for c in body.columns if c not in TS.KEYS]
    if bad or not body.columns or len(set(body.columns)) != len(body.columns):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Choose at least one valid column, each once")
    if body.format not in ("xlsx", "csv"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Format must be xlsx or csv")
    rows = _tat_table(view, body.sample_ids)
    if not rows:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No samples to export")
    idx = [TS.KEYS.index(c) for c in body.columns]
    base = re.sub(r'[\\/:*?"<>|]+', "_", view["run_no"]).strip()
    if body.format == "csv":
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow([TS.COLUMNS[i] for i in idx])
        w.writerows([[row[i] for i in idx] for row in rows])
        name = f"{base} (custom).csv"
        return Response(buf.getvalue().encode("utf-8-sig"), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{name}"'})
    xlsx = TS.workbook(rows, idx)
    name = f"{base} (custom).xlsx"
    save_export(xlsx, name, run.run_number)
    return Response(xlsx, media_type=XLSX_TYPE, headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/tat/download")
def download_tat(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """The TAT sheet as Excel, e.g. 'SURFSeq - RUN -143B.xlsx' (also kept on the shared drive)."""
    run = _run(db, run_number)
    view = _tat_view(run, _draft(db, run))
    if not view["rows"]:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No samples have passed Build QC in this run yet")
    xlsx = TS.workbook(_tat_table(view))
    name = re.sub(r'[\\/:*?"<>|]+', "_", view["run_no"]).strip() + ".xlsx"
    save_export(xlsx, name, run.run_number)
    return Response(xlsx, media_type=XLSX_TYPE, headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.post("/reopen")
def reopen_for_editing(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Lets Primary Team edit the consolidated Excel again after it was submitted. The run goes
    back to the 'Consolidated Excel upload' step exactly as it does when the uploaded file is
    removed (history entry + notices), because whatever was approved is no longer the current
    file. Re-submitting replaces the file through the normal re-upload path."""
    run = _run(db, run_number)
    d = _draft(db, run)
    if STAGE_INDEX[run.current_stage] <= STAGE_INDEX["excel_uploaded"]:
        return _state(run, d)  # already editable
    was = "Completed" if run.status == "completed" else runs_router.STAGE_BY_ID[run.current_stage]["title"]
    runs_router.reset_to_upload(
        db, run, user, "excel",
        note=f"{user.full_name} reopened the consolidated Excel to edit it (it was at: {was}). Awaiting re-submission.",
        notice=(f"Run {run.run_number}: {user.full_name} reopened the consolidated Excel for editing. "
                f"The Excel approval — and the PDF built from it — no longer hold until it is re-submitted."),
        primary_notice=f"Run {run.run_number}: the consolidated Excel is open for editing. Re-submit it when done.",
    )
    db.commit()
    return _state(run, d)


async def _accept_raw(run, draft, db, user):
    """Completes the 'Raw CSV & Excel upload' step with the RAW Excel that was
    uploaded in the website — through the same handler as a manual upload."""
    al_bytes = Path(draft.standard_al_path).read_bytes()
    return await runs_router.advance_run(
        run_number=run.run_number,
        note="Raw Excel received from Wet Lab in the website (RAW Excel) used as the backup.",
        action=None, expected_stage=None,
        files=[UploadFile(file=io.BytesIO(al_bytes), size=len(al_bytes), filename=draft.standard_al_filename,
                          headers=Headers({"content-type": XLSX_TYPE}))],
        db=db, user=user,
    )


@router.post("/accept-raw")
async def accept_raw(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Primary Team confirms the RAW Excel from Wet Lab is the raw file, so the
    'Raw CSV & Excel upload' step is done and the run moves on."""
    async with _submit_locks[run_number]:
        run = _run(db, run_number)
        if run.current_stage != "drive_checked":
            raise HTTPException(status.HTTP_409_CONFLICT, "The run is not at the 'Raw CSV & Excel upload' step")
        return await _accept_raw(run, _draft(db, run), db, user)


@router.post("/submit")
async def submit(run_number: str, db: Session = Depends(get_db), user: models.User = Depends(primary)):
    """Generates the workbook and submits it exactly like a directly uploaded consolidated
    XLSX (same `advance_run` handler: history, notifications, ingest, next step)."""
    async with _submit_locks[run_number]:
        run = _run(db, run_number)
        if run.current_stage not in ("drive_checked", "excel_uploaded"):
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "The run is not at a step where the consolidated Excel can be submitted"
                + ("; it has already been submitted." if STAGE_INDEX[run.current_stage] > STAGE_INDEX["excel_uploaded"] else "."),
            )
        draft = _draft(db, run)
        xlsx, _ = _generate(run, draft)  # validate everything before moving the run at all
        if run.current_stage == "drive_checked":
            await _accept_raw(run, draft, db, user)
            db.expire_all()
            run = _run(db, run_number)
        upload = UploadFile(file=io.BytesIO(xlsx), size=len(xlsx),
                            filename=f"{run.run_number}_consolidated.xlsx",
                            headers=Headers({"content-type": XLSX_TYPE}))
        return await runs_router.advance_run(
            run_number=run_number, note="Consolidated Excel created stage by stage in the website.",
            action=None, files=[upload], expected_stage=None, db=db, user=user,
        )


IMPORT_STAGES = ("sample_info", "fastp", "hs_metrics", "checklist")  # completion order (checklist needs the first two)


def _keep_imported_statuses(data: dict, samples: list[dict], got: dict) -> list[str]:
    """A Status set by hand in the imported workbook (HS metrics Status row, or a plain PASS / FAIL in the
    Checklist) is kept as the builder's hand-set status; otherwise the recalculated status would silently
    replace it when the workbook is generated again. Returns notes for statuses that recalculate differently."""
    notes = []
    hs_cfg, vcf_cfg = _hs_cfg(data), _vcf_cfg(data)
    for sid, v in got["hs_status"].items():
        qc = QR.evaluate(hs_cfg, data["hs"].get(sid)) if hs_cfg else None  # the automatic status
        cur = data["hs_notes"].setdefault(sid, {})
        want = v.strip().lower()
        if qc and want in ("pass", "fail"):
            cur.pop("status", None)
            if want == qc["key"]:
                data["hs_status_override"].pop(sid, None)  # the file shows the calculated status
            else:
                data["hs_status_override"][sid] = want  # differs from the calculated one: set by hand
        elif qc and want == str(qc.get("label") or "").strip().lower():
            cur.pop("status", None)
        else:
            cur["status"] = v[:200]
    fp_cfg = FT.load(data.get("fastp_analysis") or "exome")
    for s in samples:
        sid = s["sample_id"]
        v = got["status"].get(sid)
        if not v:
            continue
        info = data["sample_info"].get(sid) or {}
        computed = C.checklist_status(
            _fastp_eval(fp_cfg, data, sid),
            _hs_eval(hs_cfg, data, sid), bool(hs_cfg), bool(data["hs"].get(sid)),
            (data["hs_notes"].get(sid) or {}).get("status"), _vcf_eval(vcf_cfg, data, sid),
            bool(vcf_cfg), bool(data["vcf"].get(sid)), info.get("gender_trf"), info.get("gender_igv"))
        manual = v.strip().upper()
        if manual in ("PASS", "FAIL") and manual != computed[:4]:
            data["status_override"][sid] = manual  # plain PASS / FAIL = chosen by hand in the Checklist
        else:
            data["status_override"].pop(sid, None)
            if v.strip()[:4].upper() != computed[:4]:
                notes.append(f"Checklist: {sid} Status was '{v}' in the file, recalculated as '{computed}'.")
    return notes


@router.post("/import")
async def import_workbook(run_number: str, file: UploadFile = File(...), db: Session = Depends(get_db),
                          user: models.User = Depends(primary)):
    """A consolidated Excel made outside the website enters the same stage-by-stage workflow as one
    built here: every sheet is read into its stage (Sample-Info, Fastp, HS metrics, VCF QC, Checklist),
    merged with what the stage already holds (the file's values win for the samples it has), and each
    stage is checked with the same validation. Stages that pass are marked complete; the rest stay
    open with their errors. Nothing is submitted and the run does not move — that happens from
    Review & submit, exactly as for a built workbook."""
    run = _run(db, run_number)
    _editable(run)
    raw = await _read_upload(file)
    if Path(file.filename or "").suffix.lower() not in (".xlsx", ".xlsm"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "The consolidated Excel must be an .xlsx workbook")
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "upload.xlsx"
        src.write_bytes(raw)
        if not C.is_consolidated_workbook(str(src)):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {
                "message": "This is not a consolidated Excel.",
                "details": ["It needs a Sample-Info and a Fastp sheet. To start from the RAW Excel, use Build consolidated.xlsx."]})
        d = _draft(db, run, required=False)
        new_al = None  # Standard AL extracted from this workbook; removed again if the import is refused
        if d is None:
            # No RAW Excel yet: the workbook's own Standard AL sheet becomes the run's RAW Excel.
            run_dir = uploads_dir() / run.run_number / "standard_al"
            run_dir.mkdir(parents=True, exist_ok=True)
            new_al = run_dir / f"{Path(file.filename).stem}_Standard_AL.xlsx"
            try:
                al = C.extract_standard_al(str(src), str(new_al))
            except C.StageError as e:
                new_al.unlink(missing_ok=True)
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"message": e.message, "details": e.details})
            d = models.ConsolidatedDraft(
                run_id=run.id, standard_al_path=str(new_al), standard_al_filename=new_al.name,
                standard_al_source=user.role, standard_al_by=user.full_name, samples_json=json.dumps(al),
                data_json=json.dumps({}),
            )
            db.add(d)
            db.flush()
        samples = _samples(d)["samples"]
        try:
            got, notes = C.parse_consolidated_workbook(str(src), samples)
            if not got["sample_info"] and not got["fastp"]:
                raise C.StageError("No sample in this workbook matches this run's RAW Excel.",
                                   notes or ["Check that the workbook is for this run (Sample_ID column)."])
        except Exception as e:
            # Refused: nothing of this import is kept (the draft made from it is rolled back, its file removed).
            db.rollback()
            if new_al is not None:
                new_al.unlink(missing_ok=True)
            if isinstance(e, C.StageError):
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, {"message": e.message, "details": e.details})
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                {"message": "This workbook could not be read.", "details": []})

    # Merge into the stages: per sample, the workbook's values replace the stage's.
    data = _data(d)
    for sid, vals in got["sample_info"].items():
        data["sample_info"].setdefault(sid, {}).update(vals)
    data["fastp"].update(got["fastp"])
    data["fastp_review"].update(got["fastp_review"])
    data["hs"].update(got["hs"])
    for sid, text in got["hs_review"].items():
        data["hs_notes"].setdefault(sid, {})["review"] = text
    data["tat"].update(got["tat"])
    data["review"].update(got["review"])
    for sid, vals in got["checklist_extra"].items():
        data["checklist_extra"].setdefault(sid, {}).update(vals)
    if got["vcf"]:
        now = datetime.utcnow().isoformat()
        # A sample's VCF values from an earlier imported workbook are replaced, not kept as "superseded" rows.
        for key in [k for k, m in data["vcf_files"].items()
                    if m.get("source") and any(k.startswith(f"{sid} (") for sid in got["vcf"])]:
            del data["vcf_files"][key]
        for sid, vals in got["vcf"].items():
            entry = f"{sid} ({file.filename})"
            data["vcf_files"][entry] = {
                "name": entry, "sha": None, "size": None, "genid": data["sample_info"].get(sid, {}).get("gen_id") or sid,
                "row_genid": data["sample_info"].get(sid, {}).get("gen_id") or sid, "source": file.filename,
                "status": "uploaded", "sample_id": None, "message": None, "values": vals, "samples": 1,
                "uploaded_at": now, "uploaded_by": user.full_name}
        _match_vcf_files(data, samples)
    if data["hs"]:
        data["hs_files"] = sorted(set(data["hs_files"]) | {file.filename})[:200]
    data["only_processed"] = False
    notes += _keep_imported_statuses(data, samples, got)

    # Analyse every stage the same way the builder does; complete the ones that pass.
    al = _samples(d)
    data["done"] = {}
    stages = {}
    for sid in IMPORT_STAGES:
        errors, warnings = _stage_errors(sid, al if sid == "fastp" else _eff(al, data), data)
        if not errors and (sid != "hs_metrics" or data["hs"]):
            data["done"][sid] = True
        stages[sid] = {"title": C.STAGE_TITLES[sid], "completed": bool(data["done"].get(sid)),
                       "errors": errors[:20], "warnings": warnings[:10]}
    data["imported"] = {"filename": file.filename, "by": user.full_name, "at": datetime.utcnow().isoformat()}
    _save(db, d, data, user)
    counts = {k: len(got[k]) for k in ("sample_info", "fastp", "hs", "vcf")}
    return {"matched": counts, "stages": stages, "notes": notes, "state": _state(run, d)}


@overview_router.get("/runs")
def list_buildable_runs(db: Session = Depends(get_db), user: models.User = Depends(readers)):
    """Runs whose consolidated Excel has not been submitted yet — the Primary Team's
    "Build Excel" worklist — with whether the Standard AL arrived and how far each stage is."""
    out = []
    last = STAGE_INDEX["excel_uploaded"]
    drafts = {d.run_id: d for d in db.query(models.ConsolidatedDraft).all()}
    for run in db.query(models.Run).order_by(models.Run.updated_at.desc()).all():
        submitted = STAGE_INDEX[run.current_stage] > last
        d = drafts.get(run.id)
        if not d and not submitted:
            d = _adopt_raw_attachment(db, run)  # RAW Excel already uploaded at the raw-file step
        if submitted and not d:
            continue  # submitted without the builder: nothing to reopen here
        item = {"run_number": run.run_number, "current_stage": run.current_stage, "created_at": run.created_at,
                "standard_al": None, "stages": None, "done_count": 0, "submitted": submitted}
        if d:
            data = _data(d)
            samples = _samples(d)["samples"]
            item["standard_al"] = {"filename": d.standard_al_filename, "source": d.standard_al_source,
                                   "uploaded_by": d.standard_al_by, "uploaded_at": d.standard_al_at,
                                   "sample_count": len(samples)}
            stages = {sid: _status(sid, data) for sid in C.STAGE_IDS}
            all_done = all(v == "completed" for v in stages.values())
            # Builder steps 5-7 have no stored state of their own. VCF QC (optional) follows its data,
            # as in the builder: done when every sample has VCF values (or once submitted with some),
            # in progress when only some do. The Checklist sheet is ready once the four data stages
            # are done, Review once submitted.
            have = sum(1 for s in samples if s["sample_id"] in data["vcf"])
            stages["vcf_qc"] = ("completed" if have and (have == len(samples) or submitted)
                                else "in_progress" if have else "pending")
            stages["checklist_sheet"] = "completed" if all_done else "pending"
            stages["review"] = "completed" if submitted else "pending"
            item["stages"] = stages
            item["all_complete"] = all_done
            item["done_count"] = sum(1 for k, v in stages.items() if k != "vcf_qc" and v == "completed")
            item["total_count"] = len(stages) - 1
            item["updated_at"] = d.updated_at
        out.append(item)
    # received RAW Excel files first, then the rest
    out.sort(key=lambda r: (r["submitted"], r["standard_al"] is None))
    return out
