"""Stage-wise QC summary of a run, for the top of the consolidated PDF (like MultiQC's "Report AI Summary").

Built from validation.evaluate_workbook (the same rules that give the run its stage statuses), so the numbers
here always agree with the Validation panel:

  Fastp ........ samples that pass / fail, and why each failed (the threshold it missed)
  HS metrics ... samples that pass / fail, and why each failed
  Gender ....... TRF vs IGV match / mismatch
  Overall QC ... samples that pass every stage / fail

Nothing is guessed: a stage with no data or no configured rules is reported as such, not as a pass.
"""
import re

from . import validation

# The stages the summary reports, in order: (stage id in the validation result, heading).
STAGES = [("fastp", "Fastp"), ("hs_metrics", "HS Metrics"), ("checklist", "Gender"), ("vcf_qc", "VCF QC")]


def _plain(text) -> str:
    return str(text).replace("\u2014", "-").replace("\u2013", "-")


def _reason_key(part: str) -> str:
    """The metric a failure part is about: 'Read Length 133 bp (Unusable)' -> 'Read Length'."""
    return re.split(r"\s+\(|\s+-?\d", part.strip())[0].strip() or part.strip()


def reason_counts(rows: list) -> list:
    """[(reason, number of samples)], most common first: the reason without each sample's own values."""
    groups: dict = {}
    for r in rows:
        for k in {_reason_key(p) for p in str(r["reason"]).split("; ")}:
            groups[k] = groups.get(k, 0) + 1
    return sorted(groups.items(), key=lambda kv: (-kv[1], kv[0]))  # fixed order, so an edit's base sentence stays comparable


def sample_names(failures: list, limit: int = 3) -> str:
    names = [f["sample"] for f in failures[:limit]]
    return ", ".join(names) + (f" and {len(failures) - limit} more" if len(failures) > limit else "")


def _plural(n: int, word: str = "sample") -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _stage_sentence(st: dict) -> str:
    """One sentence for a stage, e.g. 'Fastp: 42 of 47 samples passed and 5 failed - Read Length (4 samples), ...'."""
    h = st["heading"]
    if not st["applicable"]:
        return f"{h}: {(st['missing'] or [st['note']])[0] or 'no data'}."
    total = st["passed"] + st["failed"] + st["pending"]
    if st["failed"] == 0 and st["pending"] == 0:
        return f"{h}: {'the only sample' if total == 1 else 'all ' + str(total) + ' samples'} passed" + (" (Gender_TRF matches Gender_IGV)." if st["id"] == "checklist" else ".")
    s = f"{h}: {st['passed']} of {total} samples passed"
    if st["failed"]:
        s += f" and {st['failed']} failed"
        if st["id"] == "checklist":
            s += f" with a TRF / IGV gender mismatch ({sample_names(st['failures'])})"
        else:
            top = reason_counts(st["failures"])
            shown = ", ".join(f"{k} ({_plural(n)})" for k, n in top[:4]) + (f" and {len(top) - 4} more checks" if len(top) > 4 else "")
            s += f" - failed on {shown}"
            if st["failed"] <= 3:
                s += f" [{sample_names(st['failures'])}]"
    if st["pending"]:
        s += f"; {_plural(st['pending'])} incomplete (data missing)"
    return s + "."


def build(excel_path: str) -> dict:
    res = validation.evaluate_workbook(excel_path)
    by_id = {s["id"]: s for s in res["stages"]}
    stages = []
    for sid, heading in STAGES:
        st = by_id.get(sid)
        if st is None:
            continue
        c = st.get("counts") or {}
        stages.append({
            "id": sid, "heading": heading, "status": st["status"],
            "passed": c.get("pass", 0), "failed": c.get("fail", 0), "pending": c.get("pending", 0),
            "applicable": st["status"] != "not_applicable" and bool(c),
            "note": _plain(st["summary"]) if not c else "",
            # Failed samples with the reason; incomplete ones (data missing) are kept apart.
            "failures": [{"sid": r.get("sid"), "sample": r["sample"], "reason": r["reason"]} for r in st["reasons"]
                         if r.get("kind") in ("fail", "mismatch")],
            "incomplete": [{"sample": r["sample"], "reason": r["reason"]} for r in st["reasons"]
                           if r.get("kind") == "pending" and r["sample"] != "—"],
            "missing": [_plain(r["reason"]) for r in st["reasons"] if r["sample"] == "—"],
        })
    oc = res.get("overall_counts")
    if oc is None:  # no Checklist Status column: a sample passes when no stage failed it
        failed = {r["sid"] for st in res["stages"] for r in st["reasons"]
                  if r.get("kind") in ("fail", "mismatch") and r.get("sid")}
        total = max((sum((st.get("counts") or {}).values()) for st in res["stages"]), default=0)
        oc = {"pass": max(total - len(failed), 0), "fail": len(failed), "total": total}
    for st in stages:
        st["sentence"] = _stage_sentence(st)
    verdict = res["overall"]
    by_stage = ", ".join(f"{st['heading']} {st['failed']}" for st in stages if st["applicable"] and st["failed"])
    if verdict == "PASS":
        sentence = f"Overall QC: all {oc['total']} samples passed every stage - the run passes."
    else:
        sentence = f"Overall QC: {oc['pass']} of {oc['total']} samples passed every stage and {oc['fail']} failed"
        sentence += f" ({by_stage})" if by_stage else ""
        sentence += " - the run result is " + ("FAIL." if verdict == "FAIL" else "incomplete.")
    return {"stages": stages, "overall": {**oc, "verdict": verdict, "failing_stages": res["failing_stages"], "sentence": sentence}}


def stage_line(st: dict) -> str:
    """One plain sentence for a stage, e.g. "12 pass, 3 fail"."""
    if not st["applicable"]:
        return st["note"] or "No data"
    line = f'{st["passed"]} pass, {st["failed"]} fail'
    if st["pending"]:
        line += f', {st["pending"]} incomplete'
    return line


def apply_edits(summary: dict | None, edits: dict | None) -> dict | None:
    """Puts the wording a user edited by hand over the generated sentences. `edits` = {stage id or "overall":
    {"text", "base"}}, where `base` is the generated sentence the edit started from: when the QC result has
    changed since (so the generated sentence differs), the edit no longer describes the run and is ignored."""
    if not summary or not edits:
        return summary
    for st in summary["stages"] + [summary["overall"] | {"id": "overall"}]:
        e = edits.get(st["id"])
        if not e or e.get("base") != st["sentence"] or not str(e.get("text", "")).strip():
            continue
        target = summary["overall"] if st["id"] == "overall" else next(s for s in summary["stages"] if s["id"] == st["id"])
        target["auto_sentence"], target["sentence"], target["edited"] = target["sentence"], str(e["text"]).strip(), True
    return summary


def as_text(summary: dict) -> str:
    """The summary as plain text, e.g. for copying."""
    return "\n".join(["QC Summary"] + [f"- {st['sentence']}" for st in summary["stages"]] + ["", summary["overall"]["sentence"]])
