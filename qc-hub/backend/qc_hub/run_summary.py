"""Reads the sequencer's run summary (the <flowcell>_..._RunXXX.csv written after demultiplexing)
for the Pre-processing stage. The same content is accepted as .csv, .txt/.tsv or Excel.

The file has three blocks:
  1. per-read run metrics:  "#time,flowcell,lane,...,Q30,..."  then a Read1 and a Read2 row
  2. "Total Sample Information":  one "Key,Value" pair per line (Output Reads, Yield, Q30, ...)
  3. "Demultiplex sample Information":  "#SampleName, Output Reads, ..." then one row per sample

Only the germline exome libraries are reported: names starting AND-TP- or CAG-TP- (both are
accepted in every organization). Each gets a status from
the "preprocessing" thresholds (fastp_scripts/thresholds.py): Pass – Laboratory, Pass – Acceptable or
Fail – Unusable, configured in the Pre-processing tab like the Fastp thresholds."""
import csv
import io
import re
from pathlib import Path

from .fastp_scripts import thresholds as FT

# Library name prefixes, accepted in both organizations (e.g. AND-TP-706-LIB-01, CAG-TP-010-LIB-01).
SAMPLE_PREFIXES = ("AND-TP-", "CAG-TP-")
PREFIX_LABEL = " / ".join(p.rstrip("-") for p in SAMPLE_PREFIXES)
TEXT_EXT = {".csv", ".txt", ".tsv"}
EXCEL_EXT = {".xlsx", ".xlsm"}
ACCEPTED_EXT = TEXT_EXT | EXCEL_EXT

THRESHOLDS = "preprocessing"
# Which sample column each threshold parameter reads (to highlight the cell that set the status).
PARAM_COLUMN = {"pp_reads_m": "output_reads", "pp_q30": "q30", "pp_yield_gb": "yield_gb", "pp_q40": "q40",
                "pp_gc": "gc", "pp_n": "n", "pp_demultiplex": "demultiplex"}

# Demultiplex columns, by their normalised header, mapped to the keys the API returns.
SAMPLE_COLUMNS = {
    "outputreads": "output_reads", "yieldgb": "yield_gb", "q30": "q30", "read1q30": "read1_q30",
    "read2q30": "read2_q30", "q40": "q40", "read1q40": "read1_q40", "read2q40": "read2_q40",
    "gc": "gc", "read1gc": "read1_gc", "read2gc": "read2_gc", "n": "n", "read1n": "read1_n",
    "read2n": "read2_n", "demultiplex": "demultiplex",
}


class SummaryError(ValueError):
    pass


def _key(s) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def _num(v):
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


def _text_rows(data: bytes) -> list[list[str]]:
    text = data.decode("utf-8-sig", errors="replace")
    rows = []
    for line in text.splitlines():
        # Lines are comma-separated (the header also has stray tabs); a .txt may be tab-separated.
        delim = "," if line.count(",") >= line.count("\t") else "\t"
        cells = next(csv.reader([line], delimiter=delim), [])
        rows.append([c.strip() for c in cells])
    return rows


def _excel_rows(data: bytes) -> list[list[str]]:
    import openpyxl
    try:
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as e:  # noqa: BLE001 - any unreadable workbook gets the same message
        raise SummaryError(f"Could not open the Excel file: {e}") from e
    ws = wb.worksheets[0]
    rows = [["" if v is None else str(v).strip() for v in r] for r in ws.iter_rows(values_only=True)]
    wb.close()
    return rows


def read_rows(name: str, data: bytes) -> list[list[str]]:
    ext = Path(name).suffix.lower()
    if ext in TEXT_EXT:
        return _text_rows(data)
    if ext in EXCEL_EXT:
        return _excel_rows(data)
    if ext == ".xls":
        raise SummaryError("Old .xls files can't be read. Open it in Excel and save it as .xlsx or .csv.")
    raise SummaryError(f"Unsupported file type {ext or '(none)'}. Upload a .csv, .txt or .xlsx file.")


def parse(name: str, data: bytes) -> dict:
    rows = [[c for c in r] for r in read_rows(name, data)]
    nonempty = lambda r: any(c for c in r)  # noqa: E731

    # 1. per-read run metrics
    run_info: dict = {}
    reads = []
    for i, r in enumerate(rows):
        if r and _key(r[0]) == "time" and r[0].lstrip().startswith("#"):
            head = [_key(c) for c in r]
            for row in rows[i + 1:]:
                if not nonempty(row):
                    break
                rec = {head[j]: row[j] for j in range(min(len(head), len(row))) if head[j]}
                reads.append({"read": rec.get("readindex", ""), "q30": _num(rec.get("q30")),
                              "density": _num(rec.get("density")), "phasing": _num(rec.get("phasing")),
                              "prephase": _num(rec.get("prephase"))})
                run_info = {"date": rec.get("time", ""), "flowcell": rec.get("flowcell", ""),
                            "version": rec.get("version", "")}
            break

    # 2. "Total Sample Information": Key,Value lines
    totals: dict = {}
    for i, r in enumerate(rows):
        if r and _key(r[0]) == "totalsampleinformation":
            for row in rows[i + 1:]:
                if not nonempty(row):
                    break
                if len(row) >= 2 and row[0]:
                    totals[row[0].strip()] = row[1].strip()
            break

    # 3. "Demultiplex sample Information"
    start = next((i for i, r in enumerate(rows) if r and _key(r[0]) == "demultiplexsampleinformation"), None)
    if start is None:
        raise SummaryError("This doesn't look like a sequencer run summary: no "
                           "'Demultiplex sample Information' section was found.")
    head_i = next((i for i in range(start + 1, len(rows)) if nonempty(rows[i])), None)
    if head_i is None or _key(rows[head_i][0]) != "samplename":
        raise SummaryError("The 'Demultiplex sample Information' section has no '#SampleName' header row.")
    head = [SAMPLE_COLUMNS.get(_key(c)) for c in rows[head_i]]

    all_samples = 0
    samples = []
    for row in rows[head_i + 1:]:
        if not nonempty(row):
            break
        name_ = (row[0] or "").strip()
        if not name_:
            continue
        all_samples += 1
        if not name_.upper().startswith(SAMPLE_PREFIXES):
            continue
        rec = {"sample": name_}
        for j, k in enumerate(head):
            if k and j < len(row):
                rec[k] = _num(row[j])
        samples.append(rec)

    if not samples:
        raise SummaryError(f"No {PREFIX_LABEL} libraries were found in this file "
                           f"({all_samples} other sample rows were skipped).")

    cfg = FT.load(THRESHOLDS)
    for s in samples:
        st = FT.evaluate(cfg, s)
        s["status"] = st or {"key": FT.UNDEFINED, "label": "Undefined – values missing", "color": "grey", "pass": None, "details": {}}
        s["reason"] = FT.explain(cfg, s, st) if st else "Values missing in the file"
    by = lambda k: sum(1 for s in samples if s["status"]["key"] == k)  # noqa: E731

    return {
        "sample_prefix": PREFIX_LABEL,
        "run_info": run_info,
        "reads": reads,
        "totals": totals,
        "config": cfg,
        "param_column": PARAM_COLUMN,
        "samples": samples,
        "counts": {"shown": len(samples), "pass": sum(1 for s in samples if s["status"]["pass"] is True),
                   "fail": sum(1 for s in samples if s["status"]["pass"] is False),
                   "by_tier": {t["key"]: by(t["key"]) for t in cfg["tiers"]} | {FT.UNDEFINED: by(FT.UNDEFINED)},
                   "skipped": all_samples - len(samples)},
    }


def matches_run(flowcell: str, run_number: str) -> bool:
    """Whether the file's flowcell name mentions this run (e.g. ..._Run135A-07-11-2026 for run135a)."""
    rk = _key(run_number)
    return bool(rk) and rk in _key(flowcell)
