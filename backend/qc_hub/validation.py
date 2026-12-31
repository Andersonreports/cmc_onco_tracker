"""Automatic stage statuses + overall status of a submitted consolidated Excel.

Both ways of submitting (built stage by stage, or an uploaded finished workbook) end as the same
consolidated .xlsx, so the statuses are computed from that file and the existing rules — nothing is
re-configured here:
  * Fastp ........ fastp_scripts.thresholds (AFTER values, active configuration)
  * HS metrics ... qc_rules "hs_metrics" (user configured; unconfigured = nothing to validate)
  * VCF QC ....... qc_rules "vcf_qc"     (optional stage; unconfigured / empty = not applicable)
  * Checklist .... Gender_TRF vs Gender_IGV (Mismatch = failure)
  * Sample Info .. the sample rows must be present

Stage status: pass | fail | mismatch | pending | not_applicable.
Overall: FAIL if any stage fails or mismatches; else PENDING if any required stage is incomplete;
otherwise PASS.
"""
import openpyxl

from . import consolidated as C
from . import qc_rules as QR
from .fastp_scripts import thresholds as FT
from .sheet_ingest import is_ntc, _cell_value, _find_sheet, _name_key, read_sample_metrics

TITLES = {**C.STAGE_TITLES, "vcf_qc": "VCF QC"}
# Bump when evaluate_workbook's results change, so saved results of open runs are recalculated.
# 2: Checklist gender mismatches are keyed by Sample_ID (were Anderson_ID only, never reaching the sheet).
# 3: a stage failure the builder accepted by hand (Checklist Status PASS / not naming the stage) is not a failure.
VERSION = 4
ORDER = ["sample_info", "fastp", "checklist", "hs_metrics", "vcf_qc"]
MAX_REASONS = 5000


def _table(wb, predicate, header_key):
    """(header keys, rows) of the first sheet matching `predicate`, header = first row holding `header_key`."""
    ws = _find_sheet(wb, predicate)
    if ws is None:
        return None, []
    rows = C.vcf_grid([list(r) for r in ws.iter_rows(values_only=True)])
    hdr = next((i for i, r in enumerate(rows) if any(_name_key(c) == header_key for c in r if c is not None)), None)
    if hdr is None:
        return None, []
    keys = [_name_key(c) if c is not None else "" for c in rows[hdr]]
    return keys, [r for r in rows[hdr + 1:] if any(_cell_value(v) is not None for v in r)]


def _col(keys, row, *names):
    for n in names:
        if n in keys:
            j = keys.index(n)
            return _cell_value(row[j]) if j < len(row) else None
    return None


def _stage(sid, status, reasons=None, summary="", counts=None):
    """`counts` = {"pass", "fail", "pending"} samples, for the stage-wise run summary (qc_summary.py)."""
    reasons = reasons or []
    return {"id": sid, "title": TITLES[sid], "status": status, "summary": summary,
            "reasons": reasons[:MAX_REASONS], "reason_count": len(reasons), "counts": counts}


def _id_key(v) -> str:
    t = str(v).strip().casefold()
    return t[:-2] if t.endswith(".0") else t


def _label(sample_id, names):
    n = names.get(sample_id) or {}
    return n.get("anderson_id") or n.get("sample_name") or sample_id


def _sheet_statuses(wb, predicate) -> dict:
    """{Sample_ID: "pass" | "fail"} from the Status column of a stage sheet — the final status the builder
    saw, hand-edited statuses included. Empty when the sheet has no readable Status column."""
    keys, rows = _table(wb, predicate, "sampleid")
    out = {}
    if keys and "status" in keys:
        for r in rows:
            sid, st = _col(keys, r, "sampleid"), str(_col(keys, r, "status") or "").strip().lower()
            if sid and st[:4] in ("pass", "fail"):
                out[str(sid)] = st[:4]
    return out


def _accepted(ck: dict, sid, stage: str) -> bool:
    """True when the workbook's final Checklist Status (which includes statuses edited by hand in Build QC)
    does not count `stage` as failed for the sample: "PASS", or "FAIL – <other stages>"."""
    st = str(ck.get(str(sid)) or "").strip()
    if not st:
        return False
    if st.upper().startswith("PASS"):
        return True
    return "–" in st and stage.casefold() not in st.casefold()


def evaluate_workbook(path: str) -> dict:
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        # ---- Sample-Info
        keys, rows = _table(wb, lambda k: k == "sampleinfo", "sampleid")
        names = {}
        # The Checklist has no Sample_ID column: its rows are resolved to a Sample_ID through these
        # (Gen_ID first, then Anderson ID — held in Sample-Info's Description — then Sample_Name).
        sid_by = {"gen": {}, "aid": {}, "name": {}}
        for r in rows:
            sid = _col(keys, r, "sampleid")
            if sid:
                names[str(sid)] = {"sample_name": _col(keys, r, "samplename"), "anderson_id": _col(keys, r, "andersonid")}
                for kind, val in (("gen", _col(keys, r, "genid")), ("aid", _col(keys, r, "andersonid")),
                                  ("aid", _col(keys, r, "description")), ("name", _col(keys, r, "samplename"))):
                    if val is not None and str(val).strip():
                        sid_by[kind].setdefault(_id_key(val), str(sid))
        if names:
            sample_info = _stage("sample_info", "pass", summary=f"{len(names)} samples")
        else:
            sample_info = _stage("sample_info", "pending", [{"sample": "—", "reason": "Sample-Info sheet is missing or has no samples"}])

        # Final Checklist Status per sample (hand-edited statuses included), resolved to a Sample_ID.
        ck = {}
        ckeys, crows = _table(wb, lambda k: k == "checklist", "andersonid")
        for r in crows:
            sid_ = _col(ckeys, r, "sampleid") or next(
                (sid_by[kind][_id_key(v)] for kind, col in (("gen", "genid"), ("aid", "andersonid"), ("name", "samplename"))
                 if (v := _col(ckeys, r, col)) is not None and _id_key(v) in sid_by[kind]),
                _col(ckeys, r, "andersonid"))
            stt = _col(ckeys, r, "status")
            if sid_ and stt:
                ck[str(sid_)] = str(stt)

        # ---- Fastp
        m = read_sample_metrics(path)
        fp_cfg = FT.load("exome")
        reasons, bad, pend, ok = [], 0, 0, 0
        fastp_forced = _sheet_statuses(wb, lambda k: k == "fastp")
        fastp_ids = [i for i in (list(m["fastp"]) or list(names)) if not is_ntc(i, _label(i, names))]
        for sid in fastp_ids:
            who = _label(sid, names)
            res = FT.evaluate(fp_cfg, (m["fastp"].get(sid) or {}).get("after") or {})
            if fastp_forced.get(sid) == "pass":
                ok += 1
                continue
            if fastp_forced.get(sid) == "fail" and (res is None or res.get("pass") is not False):
                bad += 1
                reasons.append({"sample": who, "reason": "Fastp status is Fail in the workbook", "kind": "fail", "sid": sid})
                continue
            if res is None:
                pend += 1
                reasons.append({"sample": who, "reason": "AFTER-filtering Fastp values are missing or unreadable", "kind": "pending"})
            elif res["pass"] is None:
                pend += 1
                reasons.append({"sample": who, "reason": res["label"], "kind": "pending"})
            elif res["pass"] is False:
                bad += 1
                why = FT.explain(fp_cfg, (m["fastp"].get(sid) or {}).get("after") or {}, res)
                reasons.append({"sample": who, "reason": why or res["label"], "kind": "fail", "sid": sid})
            else:
                ok += 1
        if not fastp_ids:
            fastp = _stage("fastp", "pending", [{"sample": "—", "reason": "Fastp sheet is missing or has no samples"}])
        else:
            fastp = _stage("fastp", "fail" if bad else ("pending" if pend else "pass"), reasons,
                           f"{ok} pass · {bad} fail · {pend} incomplete", {"pass": ok, "fail": bad, "pending": pend})

        # ---- Checklist (gender match)
        keys, rows = _table(wb, lambda k: k == "checklist", "andersonid")
        reasons, mism, pend, ok = [], 0, 0, 0
        for r in rows:
            who = _col(keys, r, "andersonid") or _col(keys, r, "samplename") or "—"
            if is_ntc(who, _col(keys, r, "sampleid"), _col(keys, r, "genid")):
                continue
            # Key the result by Sample_ID so a mismatch reaches the sample's row in the dashboard sheet.
            sid_ = _col(keys, r, "sampleid") or next(
                (sid_by[kind][_id_key(v)] for kind, col in (("gen", "genid"), ("aid", "andersonid"), ("name", "samplename"))
                 if (v := _col(keys, r, col)) is not None and _id_key(v) in sid_by[kind]),
                _col(keys, r, "andersonid"))
            trf, igv = _col(keys, r, "gendertrf"), _col(keys, r, "genderigv")
            st = C.gender_status(trf, igv)
            if st == "Mismatch" and sid_ and _accepted(ck, sid_, "Gender"):
                ok += 1
            elif st == "Mismatch":
                mism += 1
                reasons.append({"sample": str(who), "reason": f"Gender mismatch — TRF: {trf}, IGV: {igv}", "kind": "mismatch", "sid": str(sid_) if sid_ else None})
            elif st == "Pending":
                pend += 1
                reasons.append({"sample": str(who), "reason": "Gender_TRF / Gender_IGV not both filled", "kind": "pending"})
            else:
                ok += 1
        if keys is None:
            checklist = _stage("checklist", "pending", [{"sample": "—", "reason": "Checklist sheet is missing"}])
        else:
            checklist = _stage("checklist", "mismatch" if mism else ("pending" if pend else "pass"), reasons,
                               f"{ok} match · {mism} mismatch · {pend} pending", {"pass": ok, "fail": mism, "pending": pend})

        # ---- HS metrics
        hs_cfg = QR.active("hs_metrics", m["hs"])
        if not m["hs"]:
            hs = _stage("hs_metrics", "pending", [{"sample": "—", "reason": "BAM QC - HS metrics sheet is missing or empty"}])
        elif not hs_cfg:
            hs = _stage("hs_metrics", "not_applicable", summary="No HS-metrics values to judge")
        else:
            hs = _rule_stage("hs_metrics", hs_cfg, m["hs"], names, ck, "HS metrics")

        # ---- VCF QC (optional)
        vkeys, vrows = _table(wb, lambda k: k == "vcfqc", "sampleid")
        vcf_vals = {}
        for r in vrows:
            sid = _col(vkeys, r, "sampleid")
            vals = {f[1]: _col(vkeys, r, _name_key(f[2])) for f in C.VCF_FIELDS}
            if sid and any(v is not None for v in vals.values()):
                vcf_vals[str(sid)] = vals
        vcf_cfg = QR.active("vcf_qc", vcf_vals, C.vcf_hidden_keys(vcf_vals))
        if not vcf_vals or not vcf_cfg:
            vcf = _stage("vcf_qc", "not_applicable", summary="Optional stage — no data")
        else:
            vcf = _rule_stage("vcf_qc", vcf_cfg, vcf_vals, names, ck, "VCF QC", _sheet_statuses(wb, lambda k: k == "vcfqc"))
    finally:
        wb.close()

    stages = [{"sample_info": sample_info, "fastp": fastp, "checklist": checklist, "hs_metrics": hs, "vcf_qc": vcf}[s]
              for s in ORDER]
    # Final per-sample Overall QC = the Checklist Status (hand-edited statuses included), NTC left out.
    final = [str(v).strip().upper() for k, v in ck.items() if not is_ntc(k, _label(k, names))]
    overall_counts = {"pass": sum(v.startswith("PASS") for v in final), "fail": sum(v.startswith("FAIL") for v in final),
                      "total": len(final)} if final else None
    return {"version": VERSION, "overall": overall(stages), "stages": stages, "overall_counts": overall_counts,
            "failing_stages": [s["title"] for s in stages if s["status"] in ("fail", "mismatch")],
            "failed_samples": failed_samples(stages, names)}


def failed_samples(stages: list[dict], names: dict) -> dict:
    """{identifier: ["Stage: reason", ...]} of samples with a FAIL or MISMATCH in any stage. Each sample is listed under
    its Sample_ID and its Anderson ID, so the sheet row can be matched by either column."""
    out: dict = {}
    for st in stages:
        for r in st["reasons"]:
            if r.get("kind") not in ("fail", "mismatch") or not r.get("sid"):
                continue
            for key in {r["sid"], (names.get(r["sid"]) or {}).get("anderson_id")}:
                if key:
                    out.setdefault(str(key), [])
                    out[str(key)].append(f'{st["title"]}: {r["reason"]}')
    return out


def _rule_stage(sid, cfg, values_by_sample, names, ck=None, stage_name="", forced=None):
    forced = forced or {}
    reasons, bad, pend, ok = [], 0, 0, 0
    labels = {x["key"]: x["label"] for x in QR.metrics(sid)}
    mean = cfg.get("mode") == "mean"
    rules = {} if mean else {r["id"]: r for r in cfg["rules"]}
    for s, vals in values_by_sample.items():
        if is_ntc(s, _label(s, names)):
            continue
        res = QR.evaluate(cfg, vals)
        who = _label(s, names)
        f = forced.get(str(s))  # the Status written in the workbook wins (hand-edited ones included)
        if f == "pass":
            ok += 1
            continue
        if f == "fail" and (res is None or res["key"] != "fail"):
            bad += 1
            reasons.append({"sample": who, "reason": "Status is Fail in the workbook", "kind": "fail", "sid": str(s)})
            continue
        if res is None:
            continue
        if res["key"] == "pass" or (res["key"] == "fail" and not forced and _accepted(ck or {}, s, stage_name)):
            ok += 1
            continue
        parts = []
        for rid, d in res["details"].items():
            metric = rid if mean else rules[rid]["metric"]
            if d in ("fail", "missing") and mean:
                parts.append(f"{labels.get(metric, metric)} {'missing' if d == 'missing' else 'below the mean (' + str(vals.get(metric)) + ' < ' + format(cfg['means'][metric], '.6g') + ')'}")
            elif d in ("fail", "missing"):
                parts.append(f"{labels.get(metric, metric)} {'missing' if d == 'missing' else 'outside rule (' + str(vals.get(metric)) + ')'}")
        if res["key"] == "fail":
            bad += 1
        else:
            pend += 1
        reasons.append({"sample": who, "reason": "; ".join(parts) or res["label"], "kind": "fail" if res["key"] == "fail" else "pending", "sid": str(s)})
    return _stage(sid, "fail" if bad else ("pending" if pend else "pass"), reasons, f"{ok} pass · {bad} fail · {pend} incomplete",
                  {"pass": ok, "fail": bad, "pending": pend})


def overall(stages: list[dict]) -> str:
    live = [s for s in stages if s["status"] != "not_applicable"]
    if any(s["status"] in ("fail", "mismatch") for s in live):
        return "FAIL"
    if any(s["status"] == "pending" for s in live) or not live:
        return "PENDING"
    return "PASS"
