"""Run Completion Report email: builds the report from the run's saved consolidated data
(the same values the Build Consolidated stages show) and renders it as HTML + plain text.

Every section is a plain dict produced by a small builder function, so a future stage is
one more builder in SECTION_BUILDERS — the renderers need no change:

    {key, title, state: "ok" | "empty", pass, fail, pending, total,
     failures: [{sample_id, gen_id, reason}], notes: [str], breakdown: [(label, count)]}

Nothing here changes any QC calculation: pass/fail comes from the existing evaluators
(Fastp thresholds, HS / VCF QC rules, the Gender TRF-vs-IGV match).
"""
import re
from html import escape

from . import consolidated as C
from . import qc_rules as QR
from .fastp_scripts import thresholds as FT

TEST_CATEGORIES = ["WES", "WGS", "Panel", "Mito", "CES", "Others"]
_TEST_PATTERNS = [
    ("WES", re.compile(r"\b(WES|WXS|EXOME)\b", re.I)),
    ("WGS", re.compile(r"\b(WGS|GENOME)\b", re.I)),
    ("Mito", re.compile(r"\b(MITO|MITOCHONDRI\w*)\b", re.I)),
    ("CES", re.compile(r"\bCES\b|CLINICAL\s+EXOME", re.I)),
    ("Panel", re.compile(r"\bPANEL\b", re.I)),
]


def _category(test) -> str:
    t = str(test or "").strip()
    for name, rx in _TEST_PATTERNS:
        if rx.search(t):
            return name
    return "Others"


def _blank(key, title):
    return {"key": key, "title": title, "state": "empty", "pass": 0, "fail": 0, "pending": 0, "total": 0,
            "failures": [], "notes": [], "breakdown": []}


def _stage_note(data, stage_id, label):
    if not data["done"].get(stage_id):
        return f"{label} stage is not marked completed — figures reflect the latest saved data."
    return None


def _failed_rules(cfg, qc):
    """Names of the configured metrics a sample failed / lacks, for the failure reason."""
    if not cfg or not qc:
        return ""
    ids = {r["id"]: r["metric"] for r in cfg.get("rules", [])}  # rule results are keyed by rule id, mean results by metric
    bad = [ids.get(k, k) for k, d in qc["details"].items() if d == "fail"]
    miss = [ids.get(k, k) for k, d in qc["details"].items() if d == "missing"]
    parts = []
    if bad:
        parts.append("Failed: " + ", ".join(bad))
    if miss:
        parts.append("Missing: " + ", ".join(miss))
    return "; ".join(parts)


def _rules_section(key, title, stage_id, rules_stage, data, ordered, store, extra_reason=None):
    sec = _blank(key, title)
    live = {k: v for k, v in store.items() if k not in data.get("removed", {})}
    cfg = QR.active(rules_stage, live, C.vcf_hidden_keys(live) if rules_stage == "vcf_qc" else ())
    overrides = data.get("hs_status_override" if rules_stage == "hs_metrics" else "vcf_status_override") or {}
    if not store:
        return sec
    if not cfg:
        sec["notes"].append("There are no values for this stage, so no Pass/Fail was calculated.")
        return sec
    for s in ordered:
        sid = s["sample_id"]
        if sid not in store:
            continue
        qc = QR.evaluate(cfg, store.get(sid), overrides.get(sid))
        sec["total"] += 1
        gen = data["sample_info"].get(sid, {}).get("gen_id") or ""
        if qc is None or qc["key"] == "incomplete":
            sec["pending"] += 1
        elif qc["key"] == "pass":
            sec["pass"] += 1
        else:
            sec["fail"] += 1
            reason = _failed_rules(cfg, qc)
            extra = extra_reason(sid) if extra_reason else ""
            sec["failures"].append({"sample_id": sid, "gen_id": gen, "reason": "; ".join(x for x in (reason, extra) if x)})
        if qc and qc["key"] == "incomplete":
            sec["notes"].append(f"{sid}: {_failed_rules(cfg, qc) or 'value missing'}")
    sec["state"] = "ok"
    n = _stage_note(data, stage_id, title) if stage_id else None
    if n:
        sec["notes"].insert(0, n)
    return sec


def sample_section(run, al, data, ordered):
    sec = _blank("sample_info", "Sample Information")
    sec["state"] = "ok" if ordered else "empty"
    sec["total"] = len(al["samples"])
    sec["run_name"] = run.run_number
    counts = {}
    for s in ordered:
        c = _category(data["sample_info"].get(s["sample_id"], {}).get("test"))
        counts[c] = counts.get(c, 0) + 1
    sec["breakdown"] = [(c, counts[c]) for c in TEST_CATEGORIES if counts.get(c)]  # applicable categories only
    if len(ordered) != sec["total"]:
        sec["notes"].append(f"{sec['total'] - len(ordered)} sample(s) are not covered by the later stages (Fastp data pending).")
    return sec


def fastp_section(run, al, data, ordered):
    sec = _blank("fastp", "Fastp QC")
    cfg = FT.load(data.get("fastp_analysis") or "exome")
    for s in ordered:
        sid = s["sample_id"]
        entry = data["fastp"].get(sid)
        if not entry:
            continue
        sec["total"] += 1
        ev = FT.evaluate(cfg, entry.get("after") or {})
        gen = data["sample_info"].get(sid, {}).get("gen_id") or ""
        if ev is None or ev.get("pass") is None:
            sec["pending"] += 1
        elif ev["pass"]:
            sec["pass"] += 1
        else:
            sec["fail"] += 1
            sec["failures"].append({"sample_id": sid, "gen_id": gen, "reason": FT.explain(cfg, entry.get("after") or {}, ev) or ev.get("label") or "Failed"})
    if sec["total"]:
        sec["state"] = "ok"
        n = _stage_note(data, "fastp", "Fastp")
        if n:
            sec["notes"].append(n)
    return sec


def gender_section(run, al, data, ordered):
    sec = _blank("gender", "Gender Information")
    for s in ordered:
        sid = s["sample_id"]
        v = data["sample_info"].get(sid, {})
        if not (v.get("gender_trf") or v.get("gender_igv")):
            continue
        sec["total"] += 1
        st = C.gender_status(v.get("gender_trf"), v.get("gender_igv"))
        if st == "Match":
            sec["pass"] += 1
        elif st == "Mismatch":
            sec["fail"] += 1
            sec["failures"].append({"sample_id": sid, "gen_id": v.get("gen_id") or "",
                                    "reason": f"Gender mismatch — TRF: {v.get('gender_trf') or '—'}, IGV: {v.get('gender_igv') or '—'}"})
        else:
            sec["pending"] += 1
    if sec["total"]:
        sec["state"] = "ok"
    return sec


def hs_section(run, al, data, ordered):
    def note_reason(sid):
        n = data["hs_notes"].get(sid) or {}
        return "; ".join(str(n[k]) for k in ("status", "review") if n.get(k))
    return _rules_section("hs_metrics", "BAM QC – HS Metrics", "hs_metrics", "hs_metrics", data, ordered, data["hs"], note_reason)


def vcf_section(run, al, data, ordered):
    return _rules_section("vcf", "VCF QC", None, "vcf_qc", data, ordered, data["vcf"])


# Order of the sections in the email. Add a builder here to add a stage to the report.
SECTION_BUILDERS = [sample_section, fastp_section, gender_section, hs_section, vcf_section]


def build_report(run, draft, approver: dict | None = None) -> dict:
    """-> {subject, run_name, sections, attention} for one run, from its latest saved data."""
    import json
    al = json.loads(draft.samples_json)
    data = json.loads(draft.data_json or "{}")
    for k, default in (("sample_info", {}), ("fastp", {}), ("hs", {}), ("done", {}), ("hs_notes", {}),
                       ("vcf", {}), ("fastp_review", {})):
        data.setdefault(k, default)
    al = C.active_samples(al, data)  # samples removed from the run (failed MD5sum) are left out
    from .sheet_ingest import is_ntc
    ordered = [s for s in C.ordered_samples(al["samples"], data["sample_info"])
               if not is_ntc(s["sample_id"], (data["sample_info"].get(s["sample_id"]) or {}).get("gen_id"))]  # NTC: never pass/fail
    sections = [b(run, al, data, ordered) for b in SECTION_BUILDERS]
    attention = [s["title"] for s in sections if s["fail"]]
    return {
        "run_name": run.run_number,
        "subject": f"Run Completion Report – {run.run_number}",
        "sections": sections,
        "attention": attention,
        "approver": approver or {},
    }


# --------------------------------------------------------------------------- rendering

GREEN, RED, AMBER, INK, MUTED, LINE = "#15803d", "#b91c1c", "#b45309", "#0f172a", "#64748b", "#e2e8f0"


def _chip(label, value, color):
    return (f'<td style="padding:4px"><div style="border:1px solid {LINE};border-top:3px solid {color};border-radius:8px;'
            f'padding:8px 12px;text-align:center;min-width:72px"><div style="font-size:22px;font-weight:800;color:{color};'
            f'line-height:1.1">{value}</div><div style="font-size:10px;letter-spacing:.08em;text-transform:uppercase;'
            f'color:{MUTED};margin-top:2px">{escape(label)}</div></div></td>')


def _join_and(parts):
    return parts[0] if len(parts) == 1 else ", ".join(parts[:-1]) + " and " + parts[-1]


def _sample_summary(s, html=True):
    """One sentence for the Sample Information section instead of count cards."""
    b = (lambda v: f"<b>{escape(str(v))}</b>") if html else str
    q = lambda v: escape(str(v)) if html else str(v)
    n = s["total"]
    text = f'In run {b(s.get("run_name") or "this run")}, there {"is" if n == 1 else "are"} a total of {b(n)} sample{"" if n == 1 else "s"}'
    if s["breakdown"]:
        text += ", with tests: " + _join_and([f"{b(c)} {q(l)}" for l, c in s["breakdown"]])
    return text + "."


_STAGE_WORDS = {  # what was checked, and the words for good / bad results
    "fastp": ("checked against the Fastp thresholds (after filtering)", "passed", "failed"),
    "gender": ("checked for a gender match (Gender_TRF vs Gender_IGV)", "matched", "mismatched"),
    "hs_metrics": ("evaluated against the configured BAM QC – HS metrics rules", "passed", "failed"),
    "vcf": ("evaluated against the configured VCF QC rules", "passed", "failed"),
}


def _stage_summary(s, run_name, html=True):
    """Two sentences replacing the Pass / Fail cards of a QC stage."""
    b = (lambda v: f"<b>{escape(str(v))}</b>") if html else str
    what, good, bad = _STAGE_WORDS.get(s["key"], ("evaluated", "passed", "failed"))
    n, p, f, q = s["total"], s["pass"], s["fail"], s["pending"]
    first = (f'In run {b(run_name)}, {b(n)} sample{"" if n == 1 else "s"} {"was" if n == 1 else "were"} {what}: '
             f'{b(p)} {good}, {b(f)} {bad}' + (f", and {b(q)} still pending" if q else "") + ".")
    if f:
        return [first]  # the failed-samples table below says the rest
    if q:
        second = f"No sample {bad} so far, but {b(q)} still need{'s' if q == 1 else ''} data before this stage can be fully confirmed."
    else:
        second = f"Every sample {good} this stage — no failures or mismatches were found."
    return [first, second]


def _section_html(i, s, run_name=""):
    h = [f'<tr><td style="padding:22px 0 0"><div style="font-size:15px;font-weight:800;color:{INK};'
         f'border-bottom:2px solid {LINE};padding-bottom:6px">{i}. {escape(s["title"])}</div></td></tr><tr><td>']
    if s["state"] == "empty":
        h.append(f'<p style="margin:10px 0 0;color:{MUTED};font-size:13px;font-style:italic">'
                 f'No data available for this stage yet — nothing to report.</p>')
        for n in s["notes"]:
            h.append(f'<p style="margin:6px 0 0;color:{AMBER};font-size:12px">{escape(n)}</p>')
        h.append("</td></tr>")
        return "".join(h)
    if s["key"] == "sample_info":
        h.append(f'<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:{INK}">{_sample_summary(s)}</p>')
    else:
        first, *rest = _stage_summary(s, run_name)
        h.append(f'<p style="margin:10px 0 0;font-size:15px;line-height:1.6;color:{INK}">{first}</p>')
        if rest:
            h.append(f'<p style="margin:4px 0 0;font-size:15px;line-height:1.6;color:{AMBER if s["pending"] else GREEN};'
                     f'font-weight:600">{rest[0]}</p>')
        if s["failures"]:
            h.append(f'<p style="margin:12px 0 4px;font-size:12px;font-weight:700;color:{RED}">Failed samples</p>'
                     f'<table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:12.5px">'
                     f'<tr style="background:#fef2f2;text-align:left">'
                     + "".join(f'<th style="padding:6px 8px;border:1px solid {LINE}">{t}</th>' for t in ("Sample ID", "Gen ID", "Reason for fail"))
                     + "</tr>")
            for f in s["failures"]:
                h.append("<tr>" + "".join(f'<td style="padding:6px 8px;border:1px solid {LINE}">{escape(str(v or "—"))}</td>'
                                         for v in (f["sample_id"], f["gen_id"], f["reason"])) + "</tr>")
            h.append("</table>")
    for n in s["notes"]:
        h.append(f'<p style="margin:8px 0 0;color:{AMBER};font-size:12px">⚠ {escape(n)}</p>')
    h.append("</td></tr>")
    return "".join(h)


def _summary_html(qs) -> str:
    """The stage-wise QC summary (qc_summary.py): one sentence per stage, then the overall result."""
    if not qs:
        return ""
    ov = qs["overall"]
    color, bg, line = {"PASS": (GREEN, "#f0fdf4", "#bbf7d0"), "FAIL": (RED, "#fef2f2", "#fecaca")}.get(
        ov["verdict"], (AMBER, "#fffbeb", "#fde68a"))
    dots = {"fail": RED, "pending": AMBER, "pass": GREEN, "na": MUTED}
    items = []
    for st in qs["stages"]:
        c = dots["na"] if not st["applicable"] else dots["fail"] if st["failed"] else dots["pending"] if st["pending"] else dots["pass"]
        items.append(f'<tr><td valign="top" style="padding:5px 8px 0 0;color:{c};font-size:14px;line-height:1.4">&#9679;</td>'
                     f'<td style="padding:3px 0;font-size:14px;line-height:1.5;color:{INK}">{escape(st["sentence"])}</td></tr>')
    return (f'<tr><td style="padding-top:18px"><div style="font-size:15px;font-weight:800;color:{INK};border-bottom:2px solid {LINE};'
            f'padding-bottom:6px">QC Summary</div>'
            f'<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:8px">{"".join(items)}</table>'
            f'<div style="margin-top:10px;background:{bg};border:1px solid {line};border-radius:8px;padding:10px 14px;'
            f'color:{color};font-size:14px;font-weight:700">{escape(ov["sentence"])}</div></td></tr>')


def _pdf_summary_html(items) -> str:
    """The PDF's QC Summary page (run_pdf._summary_items) in mail HTML: same headings, lines and colours."""
    looks = {"title": "font-size:22px;font-weight:800;padding:0", "heading": "font-size:16px;font-weight:800;padding:12px 0 0",
             "stage": "font-size:14px;font-weight:800;padding:8px 0 0",
             "bullet": "font-size:14px;padding:4px 0 0 14px", "sub": "font-size:13px;padding:3px 0 0 32px"}
    rows = []
    for kind, runs in items:
        text = "".join(
            f'<span style="color:rgb({color[0]},{color[1]},{color[2]});{"font-weight:700;" if "B" in extra else ""}'
            f'{"text-decoration:underline;" if "U" in extra else ""}">{escape(str(part))}</span>'
            for part, color, *extra in runs)
        dot = "&#8226; " if kind in ("bullet", "sub") else ""
        rows.append(f'<div style="line-height:1.5;text-indent:{"-10px" if dot else "0"};{looks[kind]}">{dot}{text}</div>')
    return f'<tr><td style="padding-top:18px">{"".join(rows)}</td></tr>'


def render_html(report: dict) -> str:
    att = report["attention"]
    banner = ""
    if att:
        banner = (f'<tr><td style="padding-top:14px"><div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;'
                  f'padding:10px 14px;color:{RED};font-size:13px"><b>Attention:</b> failures / mismatches found in '
                  f'{escape(", ".join(att))}.</div></td></tr>')
    else:
        banner = (f'<tr><td style="padding-top:14px"><div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;'
                  f'padding:10px 14px;color:{GREEN};font-size:13px"><b>No failures</b> were recorded in the reported stages.</div></td></tr>')
    items = report.get("summary_items")
    body = (_pdf_summary_html(items) if items else _summary_html(report.get("qc_summary"))) + "".join(
        _section_html(i, s, report["run_name"]) for i, s in enumerate(report["sections"], 1))
    return (
        '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
        f'<body style="margin:0;background:#f1f5f9;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:{INK}">'
        '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:16px 8px">'
        '<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;max-width:640px;background:#fff;'
        f'border:1px solid {LINE};border-radius:12px"><tr><td style="padding:22px 22px 24px">'
        '<table role="presentation" width="100%" cellspacing="0" cellpadding="0">'
        f'<tr><td><div style="font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:{MUTED};font-weight:700">Run Information</div>'
        f'<div style="font-size:22px;font-weight:800;margin-top:4px">Run Completion Report</div>'
        f'<div style="font-size:14px;color:{MUTED};margin-top:2px">Run Name: <b style="color:{INK}">{escape(report["run_name"])}</b></div></td></tr>'
        f'{banner}{body}</table></td></tr></table></td></tr></table></body></html>'
    )


def render_text(report: dict) -> str:
    out = [f"Run Completion Report", "", "Run Information", f"Run Name: {report['run_name']}", ""]
    qs = report.get("qc_summary")
    if report.get("summary_items"):
        for kind, runs in report["summary_items"]:
            indent = {"bullet": "   - ", "sub": "       - "}.get(kind, "")
            out.append(indent + "".join(str(run[0]) for run in runs))
        out.append("")
    elif qs:
        out += ["QC Summary"] + [f"   - {st['sentence']}" for st in qs["stages"]] + [f"   {qs['overall']['sentence']}", ""]
    for i, s in enumerate(report["sections"], 1):
        out.append(f"{i}. {s['title']}")
        if s["state"] == "empty":
            out.append("   No data available for this stage yet.")
        elif s["key"] == "sample_info":
            out.append(f"   {_sample_summary(s, html=False)}")
        else:
            out.extend(f"   {line}" for line in _stage_summary(s, report["run_name"], html=False))
            if s["failures"]:
                out.append("   Failed samples (Sample ID | Gen ID | Reason):")
                out.extend(f"     {f['sample_id']} | {f['gen_id'] or '-'} | {f['reason'] or '-'}" for f in s["failures"])
        out.extend(f"   Note: {n}" for n in s["notes"])
        out.append("")
    return "\n".join(out).rstrip() + "\n"
