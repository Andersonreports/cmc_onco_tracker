"""Stage-by-stage creation of the consolidated Excel (Standard AL, Sample-Info, Fastp,
HS-Metrices, Checklist).

The mapping below was reverse-engineered from the reference workbook (Run111.xlsx) — see
docs/consolidated-excel-mapping.md. Nothing here invents a scientific rule: every
derived value either copies a cell or reproduces a formula that is in the reference
workbook.
"""
import csv
import io
import json
import codecs
import re
import zipfile
from copy import copy
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

import openpyxl
from openpyxl.styles import Font, PatternFill

from . import qc_rules as QR
from .sheet_ingest import _name_key, hs_id_row, is_hs_sheet, read_sample_metrics
from .tat_sheet import own_run_label

TEMPLATE_PATH = Path(__file__).resolve().parent / "assets" / "consolidated_template.xlsx"

STAGE_IDS = ["sample_info", "fastp", "checklist", "hs_metrics"]
STAGE_TITLES = {
    "sample_info": "Sample Info",
    "fastp": "Primary QC (Fastp)",
    "checklist": "Gender Checklist",
    "hs_metrics": "BAM QC - HS metrics",
}

# Sample-Info columns that are NOT in Standard AL (key, header, required)
SAMPLE_INFO_FIELDS = [
    ("gen_id", "Gen_ID", True),
    ("test", "Test", True),
    ("client", "Client", False),
    ("gender_trf", "Gender_TRF", False),
    ("gender_igv", "Gender_IGV", False),
    ("itdose_status", "ITDose status", False),
    ("repeat_results", "Repeat Expansion - Results", False),
    ("repeat_invalid", "Repeat Expansion - Invalid Genotype", False),
    ("date", "Date", False),
    ("sample_received", "Sample Receive Date", False),
    ("raw_received", "Raw Data Receive Date", False),
    ("tat", "TAT", False),
]
DATE_FIELDS = (("date", "Date"), ("sample_received", "Sample Receive Date"), ("raw_received", "Raw Data Receive Date"))
# Optional details: read from whatever file carries them (Standard AL, Sample Info file, or their own upload).
EXTRA_FIELDS = ["repeat_results", "sample_received", "raw_received", "tat"]
FIELD_KEYS = [f[0] for f in SAMPLE_INFO_FIELDS]
# header aliases accepted when matching an uploaded Sample-Info table
FIELD_ALIASES = {
    "gen_id": ["genid"], "test": ["test"], "client": ["client"],
    "gender_trf": ["gendertrf"], "gender_igv": ["genderigv"],
    "itdose_status": ["itdosestatus", "itdose"],
    "repeat_results": ["repeatexpansionresults", "results", "repeatexpansion"],
    "repeat_invalid": ["invalidgenotype", "repeatexpansioninvalidgenotype"],
    "date": ["date"],
    "sample_received": ["samplereceivedate", "samplereceiveddate", "samplereceived", "samplereceivedon"],
    "raw_received": ["rawdatareceivedate", "rawdatareceiveddate", "rawdatareceived", "rawdatareceivedon"],
    "tat": ["tat", "andersontat"],
}

FASTP_PARTS = ("reads", "size", "q30")
RE_READS = re.compile(r"^\d+\.\d{6} M$")
RE_SIZE = re.compile(r"^\d+bp$")
RE_Q30 = re.compile(r"^\(\d+(\.\d+)?%\)$")

SHEET_NAMES = ["Standard AL", "Sample-Info", "Fastp", "BAM QC - HS metrics", "VCF QC", "Checklist"]

# VCF QC: one "<Gen_ID>_variant_summary_averages.txt" per sample, lines of "Label : value".
# (label as written in the file, key, header in the workbook, integer?)
VCF_CORE_FIELDS = [  # what a .txt summary / combined .tsv/.csv table must carry
    ("Avg total records per VCF", "total_records", "Total records per VCF", True),
    ("Avg ALT variants per VCF", "alt_variants", "ALT variants per VCF", True),
    ("Avg merged VCF size (MB)", "merged_vcf_mb", "Merged VCF size (MB)", False),
    ("Avg deduped BAM size (GB)", "deduped_bam_gb", "Deduped BAM size (GB)", False),
]
# Extra columns of the per-run "total records summary" .xlsx (its "Total variant count" is total_records above).
# (header as written in the xlsx, key, header in the workbook, integer?)
VCF_XLSX_FIELDS = [
    ("On-target", "on_target", "On-target variants", True),
    ("Off-target", "off_target", "Off-target variants", True),
    ("% on-target", "pct_on_target", "% on-target variants", False),
    ("Total Reads (After fastp) (M)", "reads_m", "Total reads after fastp (M)", False),
    ("Total Data generated After fastp (GB)", "data_gb", "Total data after fastp (GB)", False),
    ("Mean DP on-target (X)", "mean_dp_on", "Mean DP on-target (X)", False),
    ("Mean DP off-target (X)", "mean_dp_off", "Mean DP off-target (X)", False),
    ("Mean DP on-target ALT variants (X)", "mean_dp_on_alt", "Mean DP on-target ALT variants (X)", False),
    ("Mean DP off-target ALT variants (X)", "mean_dp_off_alt", "Mean DP off-target ALT variants (X)", False),
    ("Mean target coverage (X)", "mean_cov", "Mean target coverage (X)", False),
    ("% target bases >=10X", "pct_10x", "% target bases ≥10X", False),
    ("% target bases >=20X", "pct_20x", "% target bases ≥20X", False),
    ("% target bases >=30X", "pct_30x", "% target bases ≥30X", False),
    ("% target bases >=50X", "pct_50x", "% target bases ≥50X", False),
    ("% off-bait bases", "pct_off_bait", "% off-bait bases", False),
    ("Ti/Tv", "titv", "Ti/Tv", False),
]
VCF_FIELDS = VCF_CORE_FIELDS + VCF_XLSX_FIELDS  # every value the VCF QC stage can hold
VCF_KEYS = [f[1] for f in VCF_FIELDS]
VCF_FILE_ONLY_KEYS = ("alt_variants", "merged_vcf_mb", "deduped_bam_gb")  # only .txt / .tsv / .csv uploads carry these
VCF_IF_GIVEN_KEYS = ("titv",)  # a column only when a file has it


def vcf_fields_shown(vcf: dict | None) -> list:
    """VCF_FIELDS minus the file-only columns when data exists but none of it (e.g. only the .xlsx) has them."""
    if not vcf or any(v.get(k) is not None for v in vcf.values() for k in VCF_FILE_ONLY_KEYS):
        hidden = ()
    else:
        hidden = VCF_FILE_ONLY_KEYS
    given = {k for v in (vcf or {}).values() for k in VCF_IF_GIVEN_KEYS if v.get(k) is not None}
    return [f for f in VCF_FIELDS if f[1] not in hidden and (f[1] not in VCF_IF_GIVEN_KEYS or f[1] in given)]


def vcf_hidden_keys(vcf: dict | None) -> set:
    """Keys of the columns vcf_fields_shown leaves out; rules on them are not applied."""
    shown = {f[1] for f in vcf_fields_shown(vcf)}
    return {k for k in VCF_KEYS if k not in shown}
RE_VCF_SUFFIX = re.compile(r"(_?variant_summary_averages)?$", re.IGNORECASE)


class StageError(Exception):
    """A user-facing validation problem (file unreadable, wrong format, ...)."""

    def __init__(self, message: str, details: list | None = None):
        super().__init__(message)
        self.message = message
        self.details = details or []


# --------------------------------------------------------------------------- helpers

def _clean(v):
    if v is None:
        return None
    if isinstance(v, (datetime, date)):
        return v.date().isoformat() if isinstance(v, datetime) else v.isoformat()
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    s = str(v).strip()
    return s or None


def gen_number(gen_id: str):
    """Numeric sort key of a Gen_ID: its last run of digits (…spik_5318AF -> 5318)."""
    nums = re.findall(r"\d+", gen_id or "")
    return int(nums[-1]) if nums else None


def total_gb(reads: str, size: str) -> str:
    """Total data generated = reads (millions) x read size (bp) / 1000, exact decimal maths, rounded
    half-up to 2 decimals. Call it with the SAME part's reads and size (before/before, after/after).
    """
    r = Decimal(reads.replace("M", "").replace(",", "").strip())  # reads in millions, any number of decimals
    s = Decimal(size.lower().replace("bp", "").strip())
    d = (r * s / Decimal(1000)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return f"{d.normalize():f} GB"


def match_sample(filename: str, candidates: list[str]) -> str | None:
    """Which candidate id (Sample_ID or Gen_ID) a filename belongs to — the longest id the
    name contains, not glued to more digits/letters-in-the-id on the left or more digits on the right."""
    stem = Path(filename).name
    best = None
    for c in candidates:
        if not c:
            continue
        if re.search(r"(?<![A-Za-z0-9])" + re.escape(c) + r"(?!\d)", stem, re.IGNORECASE):
            if best is None or len(c) > len(best):
                best = c
    return best


# --------------------------------------------------------------------------- VCF QC

def vcf_genid(filename: str) -> str:
    """Gen_ID part of a VCF summary file name: GEN_T_2.0.spik_5332_variant_summary_averages.txt -> GEN_T_2.0.spik_5332"""
    return RE_VCF_SUFFIX.sub("", Path(filename).stem, count=1)


def parse_vcf_summary(text: str) -> dict:
    """Parses one variant-summary-averages file ('Label : value' lines). Returns the four values plus
    `samples` (the 'Samples summarised' count). Raises StageError when a value is missing or not a number.
    The file is the average over the samples it summarises, so it is per-sample only when that count is 1."""
    found: dict[str, str] = {}
    for line in text.replace("﻿", "").splitlines():
        if ":" in line:
            label, _, val = line.partition(":")
            found[re.sub(r"\s+", " ", label).strip().lower()] = val.strip()
    out: dict = {}
    bad = []
    for label, key, _, is_int in VCF_CORE_FIELDS:
        raw = found.get(label.lower())
        try:
            num = float(raw)
            if num < 0 or num != num or num in (float("inf"),):
                raise ValueError
        except (TypeError, ValueError):
            bad.append(label if raw is None else f"{label} ('{raw}' is not a number)")
            continue
        out[key] = int(round(num)) if is_int else round(num, 2)
    if bad:
        raise StageError("Missing or invalid: " + "; ".join(bad))
    try:
        out["samples"] = int(float(found.get("samples summarised", "")))
    except ValueError:
        out["samples"] = None
    return out


# A combined VCF-QC table (.tsv/.csv, one row per sample), e.g.
#   run  sample  total_records  alt_variants  vcf_bytes  bam_bytes  date
# Sizes may be raw bytes (converted below) or already in MB / GB.
VCF_BYTES_PER_MB = 1024 ** 2  # binary units, as `ls -lh` / `du -h` report them
VCF_BYTES_PER_GB = 1024 ** 3
VCF_TABLE_COLUMNS = {
    # value key: [(header key, divisor to reach the value's unit)]
    "total_records": [("totalrecords", 1), ("avgtotalrecordspervcf", 1), ("totalrecordspervcf", 1)],
    "alt_variants": [("altvariants", 1), ("avgaltvariantspervcf", 1), ("altvariantspervcf", 1)],
    "merged_vcf_mb": [("vcfbytes", VCF_BYTES_PER_MB), ("mergedvcfbytes", VCF_BYTES_PER_MB),
                      ("mergedvcfsizemb", 1), ("avgmergedvcfsizemb", 1), ("vcfmb", 1)],
    "deduped_bam_gb": [("bambytes", VCF_BYTES_PER_GB), ("dedupedbambytes", VCF_BYTES_PER_GB),
                       ("dedupedbamsizegb", 1), ("avgdedupedbamsizegb", 1), ("bamgb", 1)],
}
VCF_TABLE_SAMPLE = ("sample", "samplename", "sampleid", "genid")
RE_VCF_ROW_SUFFIX = re.compile(r"(_outfastp(_R)?|_?variant_summary_averages)$", re.IGNORECASE)


def parse_vcf_table(text: str, delimiter: str) -> tuple[list[dict], list[str]]:
    """Parses a combined VCF-QC table. Returns ([{sample, genid, values} | {sample, genid, error}], notes).
    Raises StageError when the header lacks the sample column or any of the four values."""
    import csv
    rows = [r for r in csv.reader(text.replace("﻿", "").splitlines(), delimiter=delimiter) if any(c.strip() for c in r)]
    if not rows:
        raise StageError("This table is empty.")
    keys = [_name_key(c) for c in rows[0]]
    sample_col = next((keys.index(k) for k in VCF_TABLE_SAMPLE if k in keys), None)
    cols, missing = {}, []
    for field, header, _, _ in ((f[1], f[0], f[2], f[3]) for f in VCF_CORE_FIELDS):
        hit = next(((keys.index(h), div) for h, div in VCF_TABLE_COLUMNS[field] if h in keys), None)
        if hit is None:
            missing.append(header)
        else:
            cols[field] = hit
    if sample_col is None or missing:
        need = (["a 'sample' column"] if sample_col is None else []) + missing
        raise StageError("This table is missing: " + "; ".join(need) +
                         ". Expected columns: sample, total_records, alt_variants, vcf_bytes, bam_bytes.")
    is_int = {f[1]: f[3] for f in VCF_FIELDS}
    out, notes = [], []
    for r in rows[1:]:
        sample = r[sample_col].strip() if sample_col < len(r) else ""
        if not sample:
            notes.append("A row without a sample name was skipped.")
            continue
        entry = {"sample": sample, "genid": RE_VCF_ROW_SUFFIX.sub("", sample, count=1)}
        vals, bad = {}, []
        for field, (j, div) in cols.items():
            raw = r[j].strip() if j < len(r) else ""
            try:
                num = float(raw.replace(",", ""))
                if num < 0 or num != num or num == float("inf"):
                    raise ValueError
            except ValueError:
                bad.append(f"{field} ('{raw}' is not a number)" if raw else f"{field} is empty")
                continue
            num /= div
            vals[field] = int(round(num)) if is_int[field] else round(num, 2)
        if bad:
            entry["error"] = "Missing or invalid: " + "; ".join(bad)
        else:
            entry["values"] = vals
        out.append(entry)
    if not out:
        raise StageError("This table has no sample rows.")
    return out, notes


# The per-run "<Run>_total_records_summary.xlsx": one sheet, one row per sample, the sample id in the
# first column (its header is the run name), then "Total variant count", On-target, ... (VCF_XLSX_FIELDS).
def _xl_key(value) -> str:
    """Like _name_key but keeps '%', so '% on-target' and 'On-target' stay different columns."""
    return re.sub(r"[^a-z0-9%]", "", str(value).lower())


RE_XL_NUMBER = re.compile(r"^\s*(-?\d[\d,]*\.?\d*(?:e[-+]?\d+)?|-?\.\d+)\s*[A-Za-z%]*\s*$", re.IGNORECASE)  # "91.3 M", "12.69 GB"
VCF_XLSX_COLUMNS = {"total_records": ["totalvariantcount", "totalrecordspervcf", "avgtotalrecordspervcf", "totalrecords"]}
for _h, _k, _label, _ in VCF_XLSX_FIELDS:
    VCF_XLSX_COLUMNS[_k] = [_xl_key(_h), _xl_key(_label)]
VCF_XLSX_COLUMNS["titv"] += ["tstv", "titvratio", "tstvratio"]
VCF_XLSX_FLOAT_DIGITS = 6


def parse_vcf_xlsx(raw: bytes) -> tuple[list[dict], list[str]]:
    """Parses a total-records-summary workbook (first sheet). Returns ([{sample, genid, values} | {sample, genid, error}], notes).
    Off-target and % on-target are recomputed from Total variant count and On-target (the sheet holds them
    as formulas that may have no stored result). Negative controls (NTC) are skipped.
    Raises StageError when the file is unreadable or has no recognisable value column."""
    try:
        wb = openpyxl.load_workbook(io.BytesIO(raw), data_only=True, read_only=True)
    except Exception:
        raise StageError("This file could not be read as an Excel workbook.")
    try:
        rows = [list(r) for r in wb.worksheets[0].iter_rows(values_only=True)] if wb.worksheets else []
    finally:
        wb.close()
    rows = [r for r in rows if any(c is not None and str(c).strip() for c in r)]
    if not rows:
        raise StageError("This workbook is empty.")
    keys = [_xl_key(c) if c is not None else "" for c in rows[0]]
    sample_col = next((keys.index(k) for k in ("sample", "sampleid", "samplename", "genid") if k in keys), 0)
    cols = {}
    for field, aliases in VCF_XLSX_COLUMNS.items():
        hit = next((keys.index(a) for a in aliases if a in keys and keys.index(a) != sample_col), None)
        if hit is not None:
            cols[field] = hit
    if not cols:
        raise StageError("No VCF value columns found. Expected a header row with 'Total variant count', 'On-target', ... "
                         "and the sample in the first column.")
    is_int = {f[1]: f[3] for f in VCF_FIELDS}
    out, notes = [], []
    for r in rows[1:]:
        sample = _clean(r[sample_col]) if sample_col < len(r) else None
        if not sample:
            continue
        if re.search(r"(^|[_\-.\s])ntc([_\-.\s\d]|$)", sample, re.IGNORECASE):
            notes.append(f"{sample}: negative control skipped")
            continue
        entry = {"sample": sample, "genid": RE_VCF_ROW_SUFFIX.sub("", sample, count=1)}
        vals, bad = {}, []
        for field, j in cols.items():
            cell = r[j] if j < len(r) else None
            if cell is None or (isinstance(cell, str) and not cell.strip()):
                continue  # a blank cell stays blank
            if isinstance(cell, (int, float)) and not isinstance(cell, bool):
                num = float(cell)
            else:
                m = RE_XL_NUMBER.match(str(cell))
                num = float(m.group(1).replace(",", "")) if m else None
            if num is None or num != num or num < 0 or num == float("inf"):
                bad.append(f"{field} ('{cell}' is not a number)")
                continue
            vals[field] = int(round(num)) if is_int[field] else round(num, VCF_XLSX_FLOAT_DIGITS)
        total, on = vals.get("total_records"), vals.get("on_target")
        if total is not None and on is not None:
            if on > total:
                bad.append(f"on_target ({on}) is greater than total_records ({total})")
            else:
                vals["off_target"] = total - on
                vals["pct_on_target"] = round(on / total * 100, 2) if total else 0.0
        if bad:
            entry["error"] = "Missing or invalid: " + "; ".join(bad)
        elif not vals:
            notes.append(f"{sample}: no values — skipped")
            continue
        else:
            entry["values"] = vals
        out.append(entry)
    if not out:
        raise StageError("This workbook has no sample rows.")
    return out, notes


# --------------------------------------------------------------------------- Standard AL

def active_samples(al: dict, data: dict) -> dict:
    """The RAW Excel's samples minus those removed from the run (e.g. failed MD5sum): `data["removed"]`
    maps sample_id -> {reason, by, at}. Every stage, the workbook and the mail report use these."""
    removed = data.get("removed") or {}
    if not removed:
        return al
    return {**al, "samples": [s for s in al["samples"] if s["sample_id"] not in removed]}


def parse_standard_al(path: str) -> dict:
    """Reads the Wet Lab's RAW Excel workbook. Returns
    {samples: [{sample_id, sample_name, anderson_id, note}], run_date, platform}."""
    try:
        wb = openpyxl.load_workbook(path, data_only=True)
    except Exception:
        raise StageError("This file could not be read as an Excel workbook (.xlsx).")
    names = {_name_key(n) for n in wb.sheetnames}
    if names & {"fastp", "checklist", "sampleinfo"} or any(is_hs_sheet(n) for n in names):
        raise StageError("This is a consolidated Excel, not the RAW Excel.")
    ws = next((wb[n] for n in wb.sheetnames if _name_key(n) == "standardal"), None)
    header_row = None
    candidates = [ws] if ws is not None else list(wb.worksheets)
    for cand in candidates:
        for row in cand.iter_rows(min_row=1, max_row=min(cand.max_row, 40)):
            keys = [_name_key(c.value) if c.value is not None else "" for c in row]
            if "sampleidgs" in keys and "andersonid" in keys:
                ws, header_row = cand, row[0].row
                cols = {k: i for i, k in enumerate(keys) if k}
                break
        if header_row:
            break
    if not header_row:
        raise StageError("No RAW Excel sample table found in this file.")
    c_name, c_id, c_and = cols.get("sampleid"), cols["sampleidgs"], cols["andersonid"]
    c_note = next((i for k, i in cols.items() if i > c_and and k not in ("",)), None)
    # Optional columns the RAW Excel may carry: Repeat Expansion, receive dates, TAT.
    c_extra = {fk: next((cols[a] for a in FIELD_ALIASES[fk] if a in cols and a != "results"), None) for fk in EXTRA_FIELDS}
    extras = {}
    samples, seen, problems = [], {}, []
    for row in ws.iter_rows(min_row=header_row + 1, values_only=True):
        if not any(v is not None and str(v).strip() for v in row):
            continue
        get = lambda i: _clean(row[i]) if i is not None and i < len(row) else None
        sid = get(c_id)
        if not sid:
            problems.append(f"Row {len(samples) + len(problems) + header_row + 1}: Sample ID-GS is empty")
            continue
        if sid in seen:
            problems.append(f"Duplicate Sample ID-GS '{sid}'")
            continue
        seen[sid] = True
        note = _clean(row[8]) if len(row) > 8 else None  # column I: free-text note
        samples.append({"sample_id": sid, "sample_name": get(c_name), "anderson_id": get(c_and), "note": note})
        got = {fk: get(ci) for fk, ci in c_extra.items() if get(ci)}
        if got:
            extras[sid] = got
    if problems:
        raise StageError("The RAW Excel table has problems.", problems)
    if not samples:
        raise StageError("The RAW Excel table has no samples.")

    text = " ".join(str(c.value) for r in ws.iter_rows(min_row=1, max_row=header_row, max_col=12)
                    for c in r if c.value is not None)
    m_label = re.search(r"Run[\s-]*([A-Za-z0-9]+)", text)
    m_plat = re.search(r"Platform[-\s]*([A-Za-z]+)", text)
    return {
        "samples": samples,
        "extras": extras,
        "run_label": m_label.group(1) if m_label else None,
        "platform": m_plat.group(1) if m_plat else None,
    }


# --------------------------------------------------------------------------- Stage 1

def _read_tables(path: str, filename: str) -> list[tuple[str | None, list]]:
    """Every tab of an xlsx upload (a tab named Sample-Info first), or the one table of a csv/tsv,
    as [(tab name, rows)]."""
    ext = Path(filename).suffix.lower()
    with open(path, "rb") as fh:
        is_zip = fh.read(4) == b"PK" + bytes([3, 4])  # an Excel workbook, whatever its extension says
    if is_zip:
        with open(path, "rb") as fh:
            wb = openpyxl.load_workbook(fh, data_only=True, read_only=True)
            try:
                names = sorted(wb.sheetnames, key=lambda n: _name_key(n) != "sampleinfo")
                return [(n, [list(r) for r in wb[n].iter_rows(values_only=True)]) for n in names
                        if getattr(wb[n], "iter_rows", None)]  # chart sheets have no cells
            finally:
                wb.close()
    if ext in (".csv", ".tsv", ".txt"):
        import csv
        with open(path, newline="", encoding="utf-8-sig", errors="replace") as fh:
            return [(None, [list(r) for r in csv.reader(fh, delimiter="," if ext == ".csv" else "	")])]
    raise StageError("Upload an .xlsx, .csv or .tsv file.")


def _header(rows: list, extra_ids: tuple = ()):
    """(header keys, rows below it) of a table: the header is the first row naming Sample_ID / Anderson ID / Description
    (or one of `extra_ids`, e.g. 'Sample' / 'Gen_ID' in a gender file)."""
    for i, r in enumerate(rows):
        keys = [_name_key(c) if c is not None else "" for c in r]
        if any(k in keys for k in ("sampleid", "andersonid", "description", *extra_ids)):
            return keys, rows[i + 1:]
    raise StageError("No header row found. The first column row must include 'Sample_ID' (or 'Anderson ID')"
                     + (", 'Sample' or 'Gen_ID'." if extra_ids else "."))


# The gender file from the SRY / AMELY pipeline: "Sample" (short Gen_ID, e.g. 7282AF) and "Gender" (the IGV call).
GENDER_ID_KEYS = ("sample", "genid")
GENDER_IGV_ALIASES = ["genderigv", "gender"]
SNAPSHOT_COLS = {"_sry": "srysnapshot", "_amely": "amelysnapshot"}  # returned with a "_" key: not Sample-Info fields


def _gen_keys(gen_id) -> set[str]:
    """Ways a Gen_ID may be written: in full (GEN_T_2.0.spik_7282AF) or any trailing part after an
    underscore that holds a digit (7282AF; 7044_A for GEN_T_2.0.spik_7044_A; 006 for GEN_NTC_006).
    Parts without a digit ("A", "A_A" — repeat suffixes) are never keys."""
    g = str(gen_id or "").strip().lower()
    if not g:
        return set()
    parts = g.split("_")
    keys = {g}
    for i in range(1, len(parts)):
        tail = "_".join(parts[i:])
        if re.search(r"\d", tail):
            keys.add(tail)
    return keys


def parse_sample_info_upload(path: str, filename: str, samples: list[dict], only: list[str] | None = None,
                             gens: dict | None = None) -> tuple[dict, list[str]]:
    """Match rows of an uploaded table to the Standard AL samples by Sample_ID (falling back
    to Anderson ID; for the gender file also Gen_ID, from `gens` {sample_id: gen_id}). A workbook may
    hold other tabs too: every tab is tried and the one matching the most samples is used.
    Returns ({sample_id: {field: value}}, [notes])."""
    tables = _read_tables(path, filename)
    best, first_error = None, None
    for name, rows in tables:
        try:
            out, notes = _parse_sample_info_table(rows, samples, only, gens)
        except StageError as e:
            first_error = first_error or e
            continue
        if best is None or len(out) > len(best[1]):
            best = (name, out, notes)
    if best is None:
        if len(tables) > 1 and first_error is not None:
            raise StageError(f"None of the {len(tables)} tabs in this workbook has Sample-Info rows matching this run's samples "
                             "(a header row with Sample_ID or Anderson ID, and columns such as Gen_ID, Test, Client).")
        raise first_error or StageError("This file has no data.")
    name, out, notes = best
    if name and len(tables) > 1:
        notes = [f"Read from the '{name}' tab ({len(out)} samples matched)."] + notes
    return out, notes


def _parse_sample_info_table(rows: list, samples: list[dict], only: list[str] | None,
                             gens: dict | None = None) -> tuple[dict, list[str]]:
    gender_file = only == ["gender_igv"]
    keys, rows = _header(rows, GENDER_ID_KEYS if gender_file else ())
    by_sid = {s["sample_id"].lower(): s["sample_id"] for s in samples}
    by_and = {(s["anderson_id"] or "").lower(): s["sample_id"] for s in samples if s["anderson_id"]}
    id_col = keys.index("sampleid") if "sampleid" in keys else None
    and_col = next((keys.index(k) for k in ("andersonid", "description") if k in keys), None)
    # Gender file: a "Sample" / "Gen_ID" column may hold a Gen_ID (full or short), a Sample_ID or an Anderson ID.
    any_col = next((keys.index(k) for k in GENDER_ID_KEYS if k in keys), None) if gender_file else None
    by_gen = {}
    if gender_file:
        ids = {s["sample_id"] for s in samples}
        short = {}
        for sid, g in (gens or {}).items():
            if sid not in ids:
                continue
            for k in _gen_keys(g):
                short.setdefault(k, set()).add(sid)
        by_gen = {k: next(iter(v)) for k, v in short.items() if len(v) == 1}  # an ambiguous short form matches nothing
    # In a consolidated Sample-Info sheet 'Sample_ID' is the library id; in a plain
    # "Sample ID" column of Standard AL it is the patient name — only match the former.
    fcols = {}
    for fk in (only or FIELD_KEYS):
        for alias in (GENDER_IGV_ALIASES if gender_file and fk == "gender_igv" else FIELD_ALIASES[fk]):
            if alias in keys and fk not in fcols:
                fcols[fk] = keys.index(alias)
    if not fcols:
        raise StageError("No 'Gender_IGV' (or 'Gender') column was found in this file." if gender_file
                         else "None of the expected columns were found in this file." if only
                         else "None of the Sample-Info columns (Gen_ID, Test, Client, Gender_TRF, ...) were found in this file.")
    out, notes = {}, []
    cell = lambda r, c: str(r[c]).strip().lower() if c is not None and c < len(r) and r[c] is not None else ""
    for r in rows:
        sid = None
        if cell(r, id_col):
            sid = by_sid.get(cell(r, id_col))
        if sid is None and cell(r, and_col):
            sid = by_and.get(cell(r, and_col))
        if sid is None and cell(r, any_col):
            v = cell(r, any_col)
            sid = by_gen.get(v) or by_sid.get(v) or by_and.get(v)
        if sid is None:
            if any(v is not None and str(v).strip() for v in r):
                shown = next((c for c in (id_col, any_col, and_col) if c is not None), 0)
                notes.append(f"Row ignored — no matching {'Gen_ID/' if gender_file else ''}Sample_ID/Anderson ID: {_clean(r[shown]) if shown < len(r) else ''}")
            continue
        vals = {fk: _clean(r[i]) if i < len(r) else None for fk, i in fcols.items()}
        if gender_file:  # the pipeline's IGV snapshot file names, shown in the app only (never exported)
            for key, col in SNAPSHOT_COLS.items():
                c = keys.index(col) if col in keys else None
                vals[key] = _clean(r[c]) if c is not None and c < len(r) else None
        out[sid] = vals
    if not out:
        if gender_file:
            raise StageError("No row of this gender file matched this run's samples (by Gen_ID, Sample_ID or Anderson ID). "
                             "Check that it is the file for this run, and that Sample Info has the Gen_IDs.", notes[:20])
        raise StageError("No rows in this file matched the samples of the uploaded RAW Excel.", notes[:20])
    return out, notes[:50]


def validate_sample_info(samples: list[dict], info: dict) -> tuple[list[str], list[str]]:
    errors, warnings = [], []
    gens = {}
    for s in samples:
        v = info.get(s["sample_id"], {})
        for key, header, required in SAMPLE_INFO_FIELDS:
            if required and not v.get(key):
                errors.append(f"{s['sample_id']}: {header} is required")
        g = v.get("gen_id")
        if g:
            if gen_number(g) is None:
                errors.append(f"{s['sample_id']}: Gen_ID '{g}' has no number to order samples by")
            if g in gens:
                errors.append(f"Duplicate Gen_ID '{g}' ({gens[g]} and {s['sample_id']})")
            gens[g] = s["sample_id"]
        for dkey, dhead in DATE_FIELDS:
            d = v.get(dkey)
            if d and not _parse_date(d):
                errors.append(f"{s['sample_id']}: {dhead} '{d}' is not a valid date (use YYYY-MM-DD or DD-MM-YYYY)")
        if not v.get("gender_igv") and not v.get("gender_trf"):
            warnings.append(f"{s['sample_id']}: no gender recorded (left blank)")
    return errors, warnings[:30]


def _parse_date(s):
    if isinstance(s, (datetime, date)):
        return s if isinstance(s, datetime) else datetime(s.year, s.month, s.day)
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(str(s).strip(), fmt)
        except ValueError:
            pass
    return None


def ordered_samples(samples: list[dict], info: dict) -> list[dict]:
    """Samples in Sample-Info order: ascending numeric Gen_ID (as in the reference workbook);
    samples without a usable Gen_ID keep Standard AL order after the others."""
    def key(item):
        i, s = item
        n = gen_number(info.get(s["sample_id"], {}).get("gen_id"))
        return (n is None, n if n is not None else 0, i)
    return [s for _, s in sorted(enumerate(samples), key=key)]


# --------------------------------------------------------------------------- Stage 2 (Fastp)

def _fastp_json_part(x: dict) -> dict:
    r = int(x["total_reads"])
    return {
        "reads": f"{r // 10**6}.{r % 10**6:06d} M",
        "size": f"{int(round(x['read1_mean_length']))}bp",
        "q30": f"({x['q30_rate'] * 100:.6f}%)",
    }


def parse_fastp_files(files: list[tuple[str, str, bytes]], samples: list[dict], info: dict):
    """files: [(display name, local path or '', bytes)]. fastp JSON reports (one per sample,
    matched to a sample by Gen_ID or Sample_ID in the file name) and/or a workbook with a
    Fastp sheet (matched by Sample_ID). Returns ({sample_id: {before, after}}, notes)."""
    sids = [s["sample_id"] for s in samples]
    gens = {info.get(s["sample_id"], {}).get("gen_id"): s["sample_id"] for s in samples if info.get(s["sample_id"], {}).get("gen_id")}
    result, notes = {}, []
    for name, raw in files:
        ext = Path(name).suffix.lower()
        if ext == ".json":
            try:
                d = json.loads(raw.decode("utf-8", errors="replace"))
                s = d["summary"]
                part = {"before": _fastp_json_part(s["before_filtering"]), "after": _fastp_json_part(s["after_filtering"])}
            except Exception:
                notes.append(f"{name}: not a fastp JSON report (needs summary.before_filtering / after_filtering)")
                continue
            sid = gens.get(match_sample(name, list(gens))) or match_sample(name, sids)
            if not sid:
                notes.append(f"{name}: file name does not contain a Gen_ID or Sample_ID of this run")
                continue
            if sid in result:
                notes.append(f"{name}: more than one fastp file for {sid} — last one used")
            result[sid] = part
        elif ext in (".xlsx", ".xlsm"):
            import tempfile, os
            fd, tmp = tempfile.mkstemp(suffix=ext)
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(raw)
                fp = read_sample_metrics(tmp)["fastp"]
            except Exception:
                notes.append(f"{name}: could not be read as a workbook")
                continue
            finally:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
            if not fp:
                notes.append(f"{name}: no Fastp sheet (with BEFORE/AFTER FASTP columns) found")
                continue
            for sid, e in fp.items():
                if sid in sids:
                    result[sid] = {k: {p: (None if e.get(k, {}).get(p) is None else str(e[k][p])) for p in FASTP_PARTS}
                                   for k in ("before", "after")}
                else:
                    notes.append(f"{name}: sample {sid} is not part of this run — ignored")
        else:
            notes.append(f"{name}: unsupported file type (use fastp .json or a workbook with a Fastp sheet)")
    return result, notes[:60]


def validate_fastp(samples: list[dict], fastp: dict) -> tuple[list[str], list[str]]:
    errors = []
    for s in samples:
        e = fastp.get(s["sample_id"])
        if not e:
            errors.append(f"{s['sample_id']}: no Fastp data")
            continue
        for part in ("before", "after"):
            p = e.get(part) or {}
            for field, rx, example in (("reads", RE_READS, "103.797322 M"), ("size", RE_SIZE, "150bp"),
                                       ("q30", RE_Q30, "(96.632291%)")):
                v = p.get(field)
                if not v:
                    errors.append(f"{s['sample_id']}: {part} {field} is missing")
                elif not rx.match(str(v)):
                    errors.append(f"{s['sample_id']}: {part} {field} '{v}' must look like '{example}'")
    return errors[:200], []


# --------------------------------------------------------------------------- Stage 4 (HS)

_template_cache: dict = {}


def hs_metric_labels() -> list[str]:
    """Metric names in HS-Metrices rows 5-54, in order (from the reference template)."""
    if "labels" not in _template_cache:
        ws = openpyxl.load_workbook(TEMPLATE_PATH)["HS-Metrices"]
        _template_cache["labels"] = [ws.cell(r, 1).value for r in range(5, 55)]
    return _template_cache["labels"]


HS_FORMULA_METRIC = "PCT_TARGET_BASES_0X"  # =100-(X38*100) in the workbook — never supplied


def _num(s):
    if s is None:
        return None
    if isinstance(s, (int, float)):
        return s
    s = str(s).strip()
    if s in ("", "?", "NA", "N/A"):
        return None
    if re.fullmatch(r"-?\d+", s):
        return int(s)
    try:
        return float(s)
    except ValueError:
        return s


SNV_COLUMNS = ("sampleid1", "sampleid2", "relatedness")  # + an optional Relatedness_Score


def parse_snv_table(text: str, delimiter: str) -> list[dict]:
    """The run's relatedness file, one row per pair of samples: [{a, b, score, relatedness}]."""
    rows = [r for r in csv.reader(io.StringIO(text), delimiter=delimiter) if any(c.strip() for c in r)]
    keys = [_name_key(c) for c in rows[0]] if rows else []
    missing = [c for c in SNV_COLUMNS if c not in keys]
    if missing:
        raise StageError("This is not a relatedness file. It needs the columns Sample_ID_1, Sample_ID_2 and Relatedness.")
    cell = lambda r, k: r[keys.index(k)].strip() if k in keys and keys.index(k) < len(r) else ""  # noqa: E731
    pairs = [{"a": cell(r, "sampleid1"), "b": cell(r, "sampleid2"), "score": cell(r, "relatednessscore"),
              "relatedness": cell(r, "relatedness")} for r in rows[1:]]
    pairs = [p for p in pairs if p["a"] and p["b"]]
    if not pairs:
        raise StageError("This file has no sample pairs.")
    return pairs


def parse_picard_hs(text: str) -> dict:
    lines = text.splitlines()
    for i, ln in enumerate(lines):
        if ln.startswith("## METRICS CLASS") and "HsMetrics" in ln:
            if i + 2 < len(lines):
                head, vals = lines[i + 1].split("\t"), lines[i + 2].split("\t")
                return {h: _num(vals[j]) if j < len(vals) else None for j, h in enumerate(head)}
    raise ValueError("no HsMetrics block")


def _parse_hs_summary_tsv(name, text, samples, gens, result, notes):
    """Rows = metrics, columns = samples. A column header is matched to a sample by its Gen_ID
    (e.g. GEN_T_2.0.spik_6826_outfastp_R -> GEN_T_2.0.spik_6826) or, failing that, its Sample_ID."""
    import csv
    rows = list(csv.reader(text.splitlines(), delimiter=chr(9)))
    if not rows:
        notes.append(f"{name}: the file is empty")
        return
    head = rows[0]
    sids = [s["sample_id"] for s in samples]

    def owner(col):
        c = (col or "").strip()
        best = None
        for sid, g in gens.items():
            if g and c.startswith(g) and (len(c) == len(g) or not c[len(g)].isalnum()):
                if best is None or len(g) > len(gens[best]):
                    best = sid
        return best or match_sample(c, sids)

    cols = {}
    for j, col in enumerate(head[1:], start=1):
        sid = owner(col)
        if sid:
            cols[j] = sid
        elif col.strip() and any(len(r) > j and r[j].strip() for r in rows[1:]):
            notes.append(f"{name}: column '{col}' does not match a Gen_ID or Sample_ID of this run — ignored")
    if not cols:
        notes.append(f"{name}: no column header matches a Gen_ID or Sample_ID of this run")
        return
    for j, sid in cols.items():
        if sid in result:
            notes.append(f"{name}: more than one column for {sid} — last one used")
        result[sid] = {r[0].strip(): _num(r[j]) if len(r) > j else None for r in rows[1:] if r and r[0].strip()}


def parse_hs_files(files: list[tuple[str, bytes]], samples: list[dict], gens: dict | None = None):
    sids = [s["sample_id"] for s in samples]
    result, notes = {}, []
    for name, raw in files:
        ext = Path(name).suffix.lower()
        if raw[:4] == b"PK" + bytes([3, 4]) and ext not in (".xlsx", ".xlsm"):
            ext = ".xlsx"  # a workbook saved under another extension
        if ext in (".xlsx", ".xlsm"):
            import tempfile, os
            fd, tmp = tempfile.mkstemp(suffix=ext)
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(raw)
                hs = read_sample_metrics(tmp)["hs"]
            except Exception:
                notes.append(f"{name}: could not be read as a workbook")
                continue
            finally:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
            if not hs:
                notes.append(f"{name}: no BAM QC - HS metrics sheet (metrics down column A, one column per Sample_ID) found")
                continue
            for sid, m in hs.items():
                if sid in sids:
                    result[sid] = {k: _num(v) for k, v in m.items()}
                else:
                    notes.append(f"{name}: sample {sid} is not part of this run — ignored")
        elif raw.removeprefix(codecs.BOM_UTF8)[:7].lower() == b"metric" + bytes([9]):  # summary TSV: metrics down, one column per sample
            _parse_hs_summary_tsv(name, raw.decode("utf-8-sig", errors="replace"), samples, gens or {}, result, notes)
        else:  # Picard CollectHsMetrics output (.txt / .metrics / .tsv ...)
            try:
                m = parse_picard_hs(raw.decode("utf-8", errors="replace"))
            except ValueError:
                notes.append(f"{name}: no Picard '## METRICS CLASS … HsMetrics' block found")
                continue
            sid = match_sample(name, sids)
            if not sid:
                notes.append(f"{name}: file name does not contain a Sample_ID of this run")
                continue
            if sid in result:
                notes.append(f"{name}: more than one HS-metrics file for {sid} — last one used")
            result[sid] = m
    return result, notes[:60]


def validate_hs(samples: list[dict], hs: dict, fastp: dict) -> tuple[list[str], list[str]]:
    errors, warnings = [], []
    labels = [l for l in hs_metric_labels() if l != HS_FORMULA_METRIC]
    for s in samples:
        m = hs.get(s["sample_id"])
        if not m:
            errors.append(f"{s['sample_id']}: no BAM QC - HS metrics")
            continue
        missing = [l for l in labels if m.get(l) is None]
        bad = [l for l in labels if m.get(l) is not None and not isinstance(m[l], (int, float))]
        if missing:
            errors.append(f"{s['sample_id']}: missing metrics: {', '.join(missing[:6])}{' …' if len(missing) > 6 else ''}")
        if bad:
            errors.append(f"{s['sample_id']}: non-numeric metrics: {', '.join(bad[:6])}")
        f = (fastp.get(s["sample_id"]) or {}).get("after", {}).get("reads")
        tr = m.get("TOTAL_READS")
        if f and tr is not None and RE_READS.match(f) and int(f.replace(" M", "").replace(".", "")) != tr:
            warnings.append(f"{s['sample_id']}: HS TOTAL_READS ({tr}) differs from Fastp AFTER reads ({f})")
    return errors[:200], warnings[:40]


# --------------------------------------------------------------------------- Checklist rows

def _gender_key(v) -> str:
    t = str(v or "").strip().lower()
    return t[:1] if t[:1] in ("m", "f") else t


def gender_status(trf, igv) -> str:
    """Match / Mismatch of Gender_TRF vs Gender_IGV; Pending while either is empty."""
    a, b = _gender_key(trf), _gender_key(igv)
    if not a or not b:
        return "Pending"
    return "Match" if a == b else "Mismatch"


VCF_STATUS_HEAD = "Variant Table Status"  # the VCF QC (variant) table's own Status column
NOT_CHECKED = "Not checked"  # data there, but the VCF QC criteria are switched off

_SAMPLE_TYPES = ("AF", "CVS", "POC")


def info_with_extras(info: dict, al: dict) -> dict:
    """Sample Info plus the optional details (Repeat Expansion, receive dates, TAT) found in the Standard AL;
    a value from Sample Info or from the details upload wins over the Standard AL's."""
    extras = (al or {}).get("extras") or {}
    if not extras:
        return info
    out = {sid: dict(v) for sid, v in info.items()}
    for sid, vals in extras.items():
        cur = out.setdefault(sid, {})
        for k, v in vals.items():
            if not cur.get(k):
                cur[k] = v
    return out


def sample_type(*texts) -> str:
    """AFCC when the sample name (the first text) ends with that tag; else AF, CVS or POC when the sample name /
    Anderson ID carries the tag as a word; any other sample is PB. Same rule as the Hub's sample-type chips
    (ui.jsx sampleTypes)."""
    if texts and re.search(r"(^|[^a-z])AFCC[\s)\]]*$", str(texts[0] or ""), re.I):
        return "AFCC"
    s = " ".join(str(t or "") for t in texts)
    found = [t for t in _SAMPLE_TYPES if re.search(rf"(^|[^a-z]){t}([^a-z]|$)", s, re.I)]
    return ", ".join(found) or "PB"


def sample_overall(fastp_res, hs_res, hs_rules: bool, has_hs: bool, vcf_res, trf, igv) -> str:
    """Per-sample PASS / FAIL / PENDING, by the same rules as the run's automatic validation."""
    fail = pend = False
    if fastp_res is None or fastp_res.get("pass") is None:
        pend = True
    elif fastp_res["pass"] is False:
        fail = True
    if hs_rules:
        if not has_hs:
            pend = True
        elif hs_res:
            fail |= hs_res["key"] == "fail"
            pend |= hs_res["key"] == "incomplete"
    if vcf_res:  # optional stage: counts only when the sample has VCF data and rules exist
        fail |= vcf_res["key"] == "fail"
        pend |= vcf_res["key"] == "incomplete"
    g = gender_status(trf, igv)
    fail |= g == "Mismatch"
    pend |= g == "Pending"
    return "FAIL" if fail else ("PENDING" if pend else "PASS")


_STATUS_STYLE = {  # Excel's standard Good / Bad cell colours
    "PASS": (PatternFill("solid", fgColor="C6EFCE"), Font(name="Arial", size=10, bold=True, color="006100")),
    "FAIL": (PatternFill("solid", fgColor="FFC7CE"), Font(name="Arial", size=10, bold=True, color="9C0006")),
}


def checklist_status(fastp_res, hs_res, hs_rules: bool, has_hs: bool, hs_manual, vcf_res, vcf_rules: bool,
                     has_vcf: bool, trf, igv) -> str:
    """Checklist sheet Status: "FAIL – <stages>" only when a value is actually out of rule / mismatched.
    Missing or incomplete values are NOT a failure (the sample goes for approval as PASS). A Pass/Fail
    typed by hand in the HS metrics table wins over its rule."""
    failed = []
    if fastp_res is not None and fastp_res.get("pass") is False:
        failed.append("Fastp")
    if gender_status(trf, igv) == "Mismatch":
        failed.append("Gender")
    manual = str(hs_manual or "").strip().lower()
    if "fail" in manual:
        failed.append("HS metrics")
    elif "pass" in manual:
        pass
    elif hs_rules and hs_res and hs_res["key"] == "fail":
        failed.append("HS metrics")
    if vcf_rules and vcf_res and vcf_res["key"] == "fail":
        failed.append("VCF QC")
    return "FAIL – " + ", ".join(failed) if failed else "PASS"


# Hand-entered Checklist columns after Review: (key, header). Project File Status is Yes, No or typed text.
CHECKLIST_EXTRA = [("collected_by", "Checklist Given To"), ("received", "Received By"),
                   ("project_file_status", "Project File Status")]
YES_NO_FIELDS = ("project_file_status",)
EXTRA_OLD_NAMES = {"collected_by": ("Collected by",), "received": ("Received",), "project_file_status": ("Project file status",)}  # headers of earlier sheets
YES_NO = ("Yes", "No")


def checklist_rows(ordered: list[dict], info: dict, fastp: dict, hs: dict, tat: dict,
                   review: dict | None = None, extra: dict | None = None) -> list[list]:
    """Checklist values per sample (no formulas in the reference; every value is a copy)."""
    rows = []
    for i, s in enumerate(ordered, 1):
        sid = s["sample_id"]
        v, fp, m = info.get(sid, {}), fastp.get(sid) or {}, hs.get(sid) or {}
        b, a = fp.get("before") or {}, fp.get("after") or {}
        before = total_gb(b["reads"], b["size"]) if b.get("reads") and b.get("size") else None
        after = total_gb(a["reads"], a["size"]) if a.get("reads") and a.get("size") else None
        rows.append([
            i, s["anderson_id"], s["sample_name"], v.get("test"), tat.get(sid) or v.get("tat") or None, v.get("gen_id"),
            v.get("gender_trf"), v.get("gender_igv"), before, after, a.get("q30"),
            m.get("PCT_TARGET_BASES_1X"), m.get("PCT_TARGET_BASES_20X"), v.get("itdose_status"), v.get("repeat_results"),
            gender_status(v.get("gender_trf"), v.get("gender_igv")), (review or {}).get(sid) or None,
            *[((extra or {}).get(sid) or {}).get(k) or None for k, _ in CHECKLIST_EXTRA],
        ])
    return rows


# --------------------------------------------------------------------------- Import a finished workbook

def is_consolidated_workbook(path: str) -> bool:
    try:
        wb = openpyxl.load_workbook(path, read_only=True)
    except Exception:
        return False
    try:
        names = {_name_key(n) for n in wb.sheetnames}
    finally:
        wb.close()
    return "sampleinfo" in names or "fastp" in names


def extract_standard_al(src: str, dest: str) -> dict:
    """Saves the 'Standard AL' tab of a consolidated workbook on its own (exactly as it is) to `dest`,
    so it can stand in for the RAW Excel, and returns it parsed like one."""
    wb = openpyxl.load_workbook(src)
    name = next((n for n in wb.sheetnames if _name_key(n) == "standardal"), None)
    if name is None:
        raise StageError("This workbook has no 'Standard AL' sheet, and no RAW Excel was uploaded for this run. "
                         "Upload the RAW Excel first.")
    for n in list(wb.sheetnames):
        if n != name:
            del wb[n]
    wb.save(dest)
    return parse_standard_al(dest)


VCF_PER_BLOCK = 10


def reason_cell(status, reason):
    """The "Reason for fail" cell: a dash for a passed sample."""
    return "-" if str(status or "").strip().lower().startswith("pass") else reason


def vcf_grid(rows: list) -> list:
    """The VCF QC sheet as one header row and one row per sample. The sheet is written the other way round
    (an S.No row, then Sample_ID, ... down column A, samples across); any other layout comes back unchanged."""
    def label(r):
        return _name_key(r[0]) if r and r[0] is not None else ""

    starts = [i for i in range(len(rows) - 1) if label(rows[i]) == "sno" and label(rows[i + 1]) == "sampleid"]
    if not starts:
        return rows
    head, samples = None, []
    for i in starts:
        block = [rows[i]]
        for r in rows[i + 1:]:
            if label(r) in ("", "sno"):
                break
            block.append(r)
        head = head or [r[0] for r in block]
        samples += [[r[c] if c < len(r) else None for r in block]
                    for c in range(1, len(block[1])) if block[1][c] is not None]
    return [list(r) for r in rows[:starts[0]]] + [head] + samples


def _sheet_rows(wb, *keys, match=None) -> list | None:
    name = next((n for n in wb.sheetnames if _name_key(n) in keys or (match and match(_name_key(n)))), None)
    return [list(r) for r in wb[name].iter_rows(values_only=True)] if name else None


def parse_consolidated_workbook(path: str, samples: list[dict]) -> tuple[dict, list[str]]:
    """Reads a finished consolidated Excel (the layout this website builds: Sample-Info, Fastp,
    BAM QC - HS metrics, VCF QC, Checklist) back into the builder's stage data, matched to the
    run's samples by Sample_ID (Anderson ID on the Checklist). Calculated columns (Reason, Overall QC)
    are not imported: the builder works them out again. The Checklist and HS Status are returned as read
    (`status`, `hs_status`) so the caller can keep a hand-set value that differs from the recalculated one.
    Returns (stages, notes) where stages = {sample_info, fastp, fastp_review, hs, hs_review, hs_status, vcf,
    tat, review, status} — each {sample_id: ...}."""
    sids = [s["sample_id"] for s in samples]
    by_sid = {s.lower(): s for s in sids}
    by_and = {(s["anderson_id"] or "").lower(): s["sample_id"] for s in samples if s["anderson_id"]}
    out = {k: {} for k in ("sample_info", "fastp", "fastp_review", "hs", "hs_review", "hs_status", "vcf", "tat",
                           "review", "status", "checklist_extra")}
    notes: list[str] = []
    text = lambda v: _clean(v)

    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        # ---- Sample-Info: header row + an optional sub-header row (Repeat Expansion: Results / Invalid Genotype)
        rows = _sheet_rows(wb, "sampleinfo")
        if rows:
            h = next((i for i, r in enumerate(rows) if any(_name_key(c) == "sampleid" for c in r if c is not None)), None)
            if h is not None and h + 1 < len(rows):
                head, sub = list(rows[h]), rows[h + 1]
                if any(_name_key(c) in ("results", "invalidgenotype") for c in sub if c is not None):
                    for j, c in enumerate(sub):
                        if c is not None and j < len(head) and (head[j] is None or _name_key(c) == "results"):
                            head[j] = "Repeat Expansion - Results" if _name_key(c) == "results" else c
                    rows = rows[:h] + [head] + rows[h + 2:]
            try:
                info, n = _parse_sample_info_table(rows, samples, None)
                out["sample_info"] = {sid: {k: v for k, v in vals.items() if v is not None} for sid, vals in info.items()}
                notes += [f"Sample-Info: {x}" for x in n[:10]]
            except StageError as e:
                notes.append(f"Sample-Info: {e.message}")
        else:
            notes.append("No Sample-Info sheet in this workbook.")

        # ---- Fastp: values + the Review column (Status / Reason are recalculated)
        rows = _sheet_rows(wb, "fastp")
        if rows:
            h = next((i for i, r in enumerate(rows) if any(_name_key(c) == "sampleid" for c in r if c is not None)), None)
            if h is not None:
                keys = [_name_key(c) if c is not None else "" for c in rows[h]]
                id_c = keys.index("sampleid")
                rev_c = keys.index("review") if "review" in keys else None
                for r in rows[h + 1:]:
                    sid = by_sid.get((text(r[id_c]) or "").lower()) if id_c < len(r) else None
                    if sid and rev_c is not None and rev_c < len(r) and text(r[rev_c]):
                        out["fastp_review"][sid] = text(r[rev_c])
        else:
            notes.append("No Fastp sheet in this workbook.")

        # ---- VCF QC: one row per sample
        rows = vcf_grid(_sheet_rows(wb, "vcfqc") or [])
        if rows:
            h = next((i for i, r in enumerate(rows) if any(_name_key(c) == "sampleid" for c in r if c is not None)), None)
            if h is not None:
                keys = [_name_key(c) if c is not None else "" for c in rows[h]]
                id_c = keys.index("sampleid")
                cols = {key: keys.index(_name_key(head)) for _, key, head, _ in VCF_FIELDS if _name_key(head) in keys}
                ints = {key for _, key, _, is_int in VCF_FIELDS if is_int}
                for r in rows[h + 1:]:
                    sid = by_sid.get((text(r[id_c]) or "").lower()) if id_c < len(r) else None
                    if not sid:
                        continue
                    vals = {}
                    for key, c in cols.items():
                        v = _num(r[c]) if c < len(r) else None
                        if isinstance(v, (int, float)):
                            vals[key] = int(round(v)) if key in ints else round(float(v), 6)
                    if vals:
                        out["vcf"][sid] = vals

        # ---- Checklist: TAT, Review and Status (matched by Anderson ID)
        rows = _sheet_rows(wb, "checklist")
        if rows:
            h = next((i for i, r in enumerate(rows) if any(_name_key(c) == "andersonid" for c in r if c is not None)), None)
            if h is not None:
                keys = [_name_key(c) if c is not None else "" for c in rows[h]]
                and_c = keys.index("andersonid")
                for field in ("tat", "review", "status"):
                    c = keys.index(field) if field in keys else None
                    if c is None:
                        continue
                    for r in rows[h + 1:]:
                        sid = by_and.get((text(r[and_c]) or "").lower()) if and_c < len(r) else None
                        v = text(r[c]) if sid and c < len(r) else None
                        # Status: only PASS / FAIL… (older sheets had Match / Mismatch there, which is not a status).
                        if v and (field != "status" or v[:4].upper() in ("PASS", "FAIL")):
                            out[field][sid] = v
                for field, label in CHECKLIST_EXTRA:
                    name = next((n for n in (label, *EXTRA_OLD_NAMES.get(field, ())) if _name_key(n) in keys), None)
                    c = keys.index(_name_key(name)) if name else None
                    if c is None:
                        continue
                    for r in rows[h + 1:]:
                        sid = by_and.get((text(r[and_c]) or "").lower()) if and_c < len(r) else None
                        v = text(r[c]) if sid and c < len(r) else None
                        if v and field in YES_NO_FIELDS:
                            v = next((y for y in YES_NO if y.lower() == v.lower()), v)  # "yes" -> "Yes"; other text stays
                        if v:
                            out["checklist_extra"].setdefault(sid, {})[field] = v

        # ---- BAM QC - HS metrics: the Review and Status rows
        rows = _sheet_rows(wb, match=is_hs_sheet)
        if rows:
            start = next((i for i, r in enumerate(rows) if any(_name_key(c) == "genomesize" for c in r[:3] if c is not None)), None)
            rev = next((r for r in rows if r and _name_key(r[0]) == "review"), None) if start else None
            stat = next((r for r in rows if r and _name_key(r[0]) == "status"), None) if start else None
            if rev or stat:
                for j, sid in enumerate(hs_id_row(rows, start, 0)):
                    sid = by_sid.get((text(sid) or "").lower())
                    if sid and rev and j < len(rev) and text(rev[j]):
                        out["hs_review"][sid] = text(rev[j])
                    if sid and stat and j < len(stat) and text(stat[j]):
                        out["hs_status"][sid] = text(stat[j])
    finally:
        wb.close()

    # Fastp and HS values: the same readers as the stage uploads use for a workbook.
    raw = Path(path).read_bytes()
    out["fastp"], n = parse_fastp_files([("workbook.xlsx", raw)], samples, out["sample_info"])
    notes += [f"Fastp: {x.removeprefix('workbook.xlsx: ')}" for x in n[:10]]
    out["hs"], n = parse_hs_files([("workbook.xlsx", raw)], samples, {k: v.get("gen_id") for k, v in out["sample_info"].items()})
    notes += [f"HS metrics: {x.removeprefix('workbook.xlsx: ')}" for x in n[:10]]

    missing = [s for s in sids if s not in out["sample_info"] and s not in out["fastp"]]
    if missing:
        notes.append(f"{len(missing)} sample(s) of the RAW Excel are not in this workbook: {', '.join(missing[:8])}"
                     + (" …" if len(missing) > 8 else ""))
    return out, notes[:60]


# --------------------------------------------------------------------------- Workbook generation

def _copy_style(src, dst, plain_fill=False):
    """Copies a cell's formatting. `plain_fill` drops the reference workbook's yellow
    highlight: in Run111 it is hand-highlighting on a few sample rows, not a column rule,
    so it must not be repeated on every generated data row."""
    if src.has_style:
        dst.font = copy(src.font)
        dst.fill = copy(src.fill)
        dst.border = copy(src.border)
        dst.alignment = copy(src.alignment)
        dst.number_format = src.number_format
        dst.protection = copy(src.protection)
        if plain_fill and src.fill and src.fill.fgColor and src.fill.fgColor.rgb == "FFFFFF00":
            from openpyxl.styles import PatternFill
            dst.fill = PatternFill(fill_type=None)


def _copy_sheet_skeleton(src, dst, header_rows: int, data_style_row: int, ncols: int):
    """Copies header rows (values + styles), column widths and row heights."""
    for r in range(1, header_rows + 1):
        for c in range(1, ncols + 1):
            s = src.cell(r, c)
            d = dst.cell(r, c, s.value)
            _copy_style(s, d)
        if src.row_dimensions[r].height:
            dst.row_dimensions[r].height = src.row_dimensions[r].height
    for key, dim in src.column_dimensions.items():
        dst.column_dimensions[key].width = dim.width
        dst.column_dimensions[key].hidden = dim.hidden
    dst.sheet_format.defaultColWidth = src.sheet_format.defaultColWidth
    dst.sheet_format.defaultRowHeight = src.sheet_format.defaultRowHeight


def _cell_range(rng):
    return rng.min_col, rng.min_row, rng.max_col, rng.max_row


def build_workbook(standard_al_path: str, ordered: list[dict], info: dict, fastp: dict, hs: dict,
                   tat: dict, run_label: str | None, platform: str | None, run_number: str,
                   only_sheets: list[str] | None = None, review: dict | None = None, vcf: dict | None = None,
                   fastp_status: dict | None = None, fastp_reason: dict | None = None,
                   fastp_review: dict | None = None, hs_notes: dict | None = None,
                   hs_qc: dict | None = None, vcf_qc: dict | None = None, hs_rules: bool = False,
                   vcf_rules: bool = False, status_override: dict | None = None,
                   checklist_extra: dict | None = None, reason_edits: dict | None = None):
    """Returns (xlsx bytes, preview dict, formula_values dict).
    `only_sheets` (a subset of SHEET_NAMES) builds a partial workbook for the per-stage downloads:
    missing values are left blank instead of being required.
    `status_override` ({sample_id: "PASS" | "FAIL"}) is a Status chosen by hand in the Checklist; it
    replaces the computed Checklist Status for that sample."""
    wb = openpyxl.load_workbook(standard_al_path)  # Standard AL stays exactly as uploaded
    al_name = next((n for n in wb.sheetnames if _name_key(n) == "standardal"), None)
    if al_name is None:  # the table lives on some other tab name
        al_name = wb.sheetnames[0]
    for n in list(wb.sheetnames):
        if n != al_name:
            del wb[n]
    wb[al_name].title = "Standard AL"
    al = wb["Standard AL"]
    # the Standard AL sheet's own formulas (if any) keep working; nothing else is touched

    tpl = openpyxl.load_workbook(TEMPLATE_PATH)
    N = len(ordered)
    label = own_run_label(run_label, run_number)
    plat = (platform + " ") if platform else ""
    formula_values: dict = {}  # (sheet, coord) -> displayed value of a formula cell

    # ---- Sample-Info (the template's columns, with Sample_Type slotted in after Sample_Name)
    t = tpl["Sample-Info"]
    ws = wb.create_sheet("Sample-Info")
    ST = 4  # Sample_Type column

    def at(c):  # a template column -> its column here
        return c if c < ST else c + 1

    for r in (1, 2):
        for c in range(1, 14):
            _copy_style(t.cell(r, c), ws.cell(r, at(c), t.cell(r, c).value))
        if t.row_dimensions[r].height:
            ws.row_dimensions[r].height = t.row_dimensions[r].height
    for key, dim in t.column_dimensions.items():
        n = openpyxl.utils.column_index_from_string(key)
        ws.column_dimensions[openpyxl.utils.get_column_letter(at(n))].width = dim.width
        ws.column_dimensions[openpyxl.utils.get_column_letter(at(n))].hidden = dim.hidden
    ws.sheet_format.defaultColWidth = t.sheet_format.defaultColWidth
    ws.sheet_format.defaultRowHeight = t.sheet_format.defaultRowHeight
    for rng in t.merged_cells.ranges:
        ws.merge_cells(start_row=rng.min_row, end_row=rng.max_row,
                       start_column=at(rng.min_col), end_column=at(rng.max_col))
    for i, s in enumerate(ordered, 1):
        r = 2 + i
        v = info.get(s["sample_id"], {})
        day = lambda k: (_parse_date(v[k]) or v[k]) if v.get(k) else None  # a real date cell; free text stays as typed
        vals = [i, s["sample_id"], s["sample_name"], sample_type(s["sample_name"], s["anderson_id"]), s["anderson_id"],
                v.get("gen_id"), v.get("test"), v.get("client"),
                v.get("gender_trf"), v.get("gender_igv"), v.get("itdose_status"), v.get("repeat_results"),
                v.get("repeat_invalid"), day("date"), day("sample_received"), day("raw_received"), v.get("tat")]
        if fastp_status is not None:
            sid = s["sample_id"]
            vals.append(sample_overall(fastp_status.get(sid), (hs_qc or {}).get(sid), hs_rules, bool(hs.get(sid)),
                                       (vcf_qc or {}).get(sid), v.get("gender_trf"), v.get("gender_igv")))
        for c, val in enumerate(vals, 1):
            cell = ws.cell(r, c, val)
            src = 3 if c == ST else c if c < ST else c - 1
            _copy_style(t.cell(3, min(src, 13)), cell, plain_fill=True)
    ws.cell(1, ST, "Sample_Type")
    for hr in (1, 2):
        _copy_style(t.cell(hr, 3), ws.cell(hr, ST))
    ws.merge_cells(start_row=1, end_row=2, start_column=ST, end_column=ST)
    ws.column_dimensions[openpyxl.utils.get_column_letter(ST)].width = 13
    # After Date: the receive dates and TAT, then Overall QC (the template's Date column gives their look).
    extra = [(15, "Sample Receive Date", 20), (16, "Raw Data Receive Date", 22), (17, "TAT", 14)]
    if fastp_status is not None:
        extra.append((18, "Overall QC", 14))
    for col, head, width in extra:
        letter = openpyxl.utils.get_column_letter(col)
        for hr in (1, 2):
            _copy_style(t.cell(hr, 10), ws.cell(hr, col))
        ws.cell(1, col, head)
        ws.merge_cells(f"{letter}1:{letter}2")
        ws.column_dimensions[letter].width = width

    # ---- Fastp
    t = tpl["Fastp"]
    ws = wb.create_sheet("Fastp")
    _copy_sheet_skeleton(t, ws, 3, 4, 12)
    for rng in t.merged_cells.ranges:
        ws.merge_cells(str(rng))
    ws["A1"] = f"{plat}Run-{label} FASTP comparison "
    # Status / Reason / Review header rows (cols 13-15) mirror the data header style
    for c, h in [(13, "Status"), (14, "Reason for fail"), (15, "Review")]:
        col = openpyxl.utils.get_column_letter(c)
        for hr in (1, 2, 3):
            _copy_style(t.cell(hr, min(c, 12)), ws.cell(hr, c))
        ws.cell(3, c, h)
        ws.column_dimensions[col].width = 28 if c == 14 else 20
    for i, s in enumerate(ordered, 1):
        r = 3 + i
        sid = s["sample_id"]
        fp = fastp.get(sid) or {}
        b, a = fp.get("before") or {}, fp.get("after") or {}
        has_b = bool(b.get("reads") and b.get("size"))
        has_a = bool(a.get("reads") and a.get("size"))
        row = [i, s["sample_id"], s["sample_name"], (info.get(sid) or {}).get("gen_id"),
               b.get("reads"), b.get("size"), b.get("q30"),
               f'=ROUND(VALUE(SUBSTITUTE(SUBSTITUTE(E{r}, " M", ""), ".", "")) * VALUE(SUBSTITUTE(F{r}, "bp", "")) / 10^9,2) & " GB"' if has_b else None,
               a.get("reads"), a.get("size"), a.get("q30"),
               # AFTER total = AFTER reads (I) x AFTER size (J).
               f'=ROUND(VALUE(SUBSTITUTE(SUBSTITUTE(I{r}, " M", ""), ".", "")) * VALUE(SUBSTITUTE(J{r}, "bp", "")) / 10^9,2) & " GB"' if has_a else None,
               ((fastp_status or {}).get(sid) or {}).get("label"),
               ((reason_edits or {}).get("fastp") or {}).get(sid)
               or reason_cell(((fastp_status or {}).get(sid) or {}).get("label"), (fastp_reason or {}).get(sid)),
               (fastp_review or {}).get(sid)]
        for c, val in enumerate(row, 1):
            cell = ws.cell(r, c, val)
            _copy_style(t.cell(4, min(c, 12)), cell, plain_fill=True)
        if has_b:
            formula_values[("Fastp", f"H{r}")] = total_gb(b["reads"], b["size"])
        if has_a:
            formula_values[("Fastp", f"L{r}")] = total_gb(a["reads"], a["size"])

    # ---- HS-Metrices (metrics down, one column per sample)
    t = tpl["HS-Metrices"]
    ws = wb.create_sheet("BAM QC - HS metrics")
    labels = list(hs_metric_labels())
    row_5x = 99  # no 5X row unless a file gave a value
    if any((hs.get(s["sample_id"]) or {}).get("PCT_TARGET_BASES_5X") is not None for s in ordered):
        row_5x = 5 + labels.index("PCT_TARGET_BASES_10X")  # below the 1X row, so the 0X formula stays on row 38
        labels.insert(row_5x - 5, "PCT_TARGET_BASES_5X")
    total_row = 5 + len(labels)
    status_row, reason_row, review_row = total_row + 1, total_row + 2, total_row + 3
    as_template = lambda r: r - 1 if r > row_5x else r  # the template has no 5X row
    last_col = N + 1
    for r in range(1, total_row + 1):
        s0 = t.cell(as_template(r), 1)
        d0 = ws.cell(r, 1, "PCT_TARGET_BASES_5X" if r == row_5x else s0.value)
        _copy_style(s0, d0)
        if t.row_dimensions[as_template(r)].height:
            ws.row_dimensions[r].height = t.row_dimensions[as_template(r)].height
    ws.column_dimensions["A"].width = t.column_dimensions["A"].width
    ws.sheet_format.defaultColWidth = t.sheet_format.defaultColWidth
    ws.sheet_format.defaultRowHeight = t.sheet_format.defaultRowHeight
    hs_ids = [s["sample_id"] for s in ordered]
    # reference workbook order: Picard output order is not recoverable, so samples follow
    # the same Gen_ID order as the other sheets; matching is always by Sample_ID.
    for j, sid in enumerate(hs_ids):
        c = 2 + j
        col = openpyxl.utils.get_column_letter(c)
        m = hs.get(sid) or {}
        for r in range(1, total_row + 1):
            s0 = t.cell(as_template(r), 2)
            cell = ws.cell(r, c)
            _copy_style(s0, cell)
        ws.cell(1, c, t["B1"].value)
        ws.cell(2, c, t["B2"].value)
        ws.cell(3, c, f"HS_metrics_{plat}Run {label}")
        ws.cell(4, c, sid)
        for k, name in enumerate(labels):
            r = 5 + k
            if name == HS_FORMULA_METRIC and m.get(name) is None:  # a 0X from the file or typed by hand is kept
                if m.get("PCT_TARGET_BASES_1X") is not None:
                    ws.cell(r, c, f"=100-({col}38*100)")
                    formula_values[("BAM QC - HS metrics", f"{col}{r}")] = 100 - (m["PCT_TARGET_BASES_1X"] * 100)
            else:
                ws.cell(r, c, m.get(name))
        f = fastp.get(sid) or {}
        fa, fb = f.get("after") or {}, f.get("before") or {}
        if fa.get("reads") and fa.get("size"):
            ws.cell(total_row, c, total_gb(fa["reads"], fa["size"]))
        # Status (from manual notes or QC rules) and Review
        notes = (hs_notes or {}).get(sid, {})
        qc = (hs_qc or {}).get(sid)
        status_val = notes.get("status") or (qc["label"] if qc else None)
        review_val = notes.get("review")
        reason_val = None
        if "fail" in str(status_val or "").lower():
            reason_val = (qc or {}).get("reason") or QR.BY_HAND
        reason_val = ((reason_edits or {}).get("hs") or {}).get(sid) or reason_cell(status_val, reason_val)
        for r, val in ((status_row, status_val), (reason_row, reason_val), (review_row, review_val)):
            _copy_style(t.cell(55, 2), ws.cell(r, c, val))
        if reason_val:
            cell = ws.cell(reason_row, c)
            align = copy(cell.alignment)
            align.wrap_text = True
            cell.alignment = align
            chars = max(1, int(ws.column_dimensions[col].width or t.column_dimensions["B"].width or 15) - 2)
            lines = -(-len(reason_val) // chars) + reason_val.count(";")
            ws.row_dimensions[reason_row].height = max(ws.row_dimensions[reason_row].height or 15, 14 * lines)
        ws.column_dimensions[col].width = (t.column_dimensions["B"].width or 15)
    # Status, Reason and Review row labels in column A
    for r, h in ((status_row, "Status"), (reason_row, "Reason for fail"), (review_row, "Review")):
        _copy_style(t.cell(55, 1), ws.cell(r, 1, h))
    for rng in t.merged_cells.ranges:
        c1, r1, c2, r2 = _cell_range(rng)
        if c2 <= last_col:
            ws.merge_cells(start_row=r1, start_column=c1, end_row=r2, end_column=c2)
    assert t.cell(55, 1).value is not None

    # ---- VCF QC (one row per sample; samples without a summary file stay blank)
    t = tpl["Fastp"]
    ws = wb.create_sheet("VCF QC")
    vf = vcf_fields_shown(vcf)
    head = ["S.No", "Sample_ID", "Sample_Name", "Gen_ID"] + [f[2] for f in vf] + [VCF_STATUS_HEAD, "Reason for fail"]
    ws.cell(1, 1, f"{plat}Run-{label} VCF QC")
    _copy_style(t.cell(1, 1), ws.cell(1, 1))
    ws.column_dimensions["A"].width = 36
    for c in range(2, min(len(ordered), VCF_PER_BLOCK) + 2):
        ws.column_dimensions[openpyxl.utils.get_column_letter(c)].width = 24
    columns = []  # one per sample, in the order of `head`
    for i, s in enumerate(ordered, 1):
        sid = s["sample_id"]
        v = (vcf or {}).get(sid) or {}
        qc = (vcf_qc or {}).get(sid)
        columns.append([i, sid, s["sample_name"], (info.get(sid) or {}).get("gen_id")] + [v.get(f[1]) for f in vf]
                       + [qc["label"] if qc else NOT_CHECKED if v and not vcf_rules else None,
                          ((reason_edits or {}).get("vcf") or {}).get(sid) or reason_cell((qc or {}).get("label"), (qc or {}).get("reason"))])
    # names down the side and samples across, in blocks stacked one under the other (vcf_grid reads it back)
    top = 2
    for start in range(0, len(columns), VCF_PER_BLOCK):
        block = columns[start:start + VCF_PER_BLOCK]
        for k, name in enumerate(head):
            r, col = top + k, min(k + 1, 12)
            _copy_style(t.cell(3, col), ws.cell(r, 1, name), plain_fill=True)
            for c, values in enumerate(block, 2):
                cell = ws.cell(r, c, values[k])
                _copy_style(t.cell(3 if name == "Sample_ID" else 4, col), cell, plain_fill=True)
                if name in ("Sample_Name", "Reason for fail"):
                    align = copy(cell.alignment)
                    align.wrap_text = True
                    cell.alignment = align
            if name in ("Sample_Name", "Reason for fail"):
                lines = max(-(-len(str(values[k] or "")) // 22) for values in block)
                if lines > 1:
                    ws.row_dimensions[r].height = 14 * lines
        top += len(head) + 1

    # ---- Checklist
    t = tpl["Checklist"]
    ws = wb.create_sheet("Checklist")
    _copy_sheet_skeleton(t, ws, 1, 2, 15)
    # Sheet order: ... 20X, Status, ITDose status, Repeat Expansion, Review (Status moved before ITDose).
    w_itdose, w_repeat = t.column_dimensions["N"].width, t.column_dimensions["O"].width
    heads = [(14, "Status", 34), (15, t.cell(1, 14).value, w_itdose), (16, t.cell(1, 15).value, w_repeat), (17, "Review", 30)]
    heads += [(18 + i, h, 22) for i, (_, h) in enumerate(CHECKLIST_EXTRA)]
    for c, h, w in heads:
        _copy_style(t.cell(1, 15), ws.cell(1, c, h))
        ws.column_dimensions[ws.cell(1, c).column_letter].width = w
    for r_i, (s, row) in enumerate(zip(ordered, checklist_rows(ordered, info, fastp, hs, tat, review, checklist_extra)), 2):
        if fastp_status is not None:  # the sheet's Status covers every stage; the Gender views keep Match/Mismatch
            sid, v = s["sample_id"], info.get(s["sample_id"]) or {}
            row[15] = checklist_status(
                fastp_status.get(sid), (hs_qc or {}).get(sid), hs_rules, bool(hs.get(sid)),
                ((hs_notes or {}).get(sid) or {}).get("status"), (vcf_qc or {}).get(sid), vcf_rules,
                bool((vcf or {}).get(sid)), v.get("gender_trf"), v.get("gender_igv"))
        if (status_override or {}).get(s["sample_id"]) in ("PASS", "FAIL"):  # chosen by hand in the Checklist
            row[15] = status_override[s["sample_id"]]
        if re.search(r"(^|[_\-.\s])ntc([_\-.\s\d]|$)", str(s["sample_id"]), re.IGNORECASE):
            row[15] = ""  # negative control: no Pass/Fail
        row = row[:13] + [row[15], row[13], row[14], row[16]] + row[17:]
        for c, val in enumerate(row, 1):
            cell = ws.cell(r_i, c, val)
            _copy_style(t.cell(2, min(c, 15)), cell, plain_fill=True)
            if c == 14 and isinstance(val, str) and val[:4] in ("PASS", "FAIL"):
                cell.fill, cell.font = _STATUS_STYLE[val[:4]]

    if only_sheets is not None:
        for n in list(wb.sheetnames):
            if n not in only_sheets:
                del wb[n]
        formula_values = {k: v for k, v in formula_values.items() if k[0] in wb.sheetnames}

    # ---- preview (before saving) — formula cells show their calculated value
    preview = {"sheets": []}
    for name in [n for n in SHEET_NAMES if n in wb.sheetnames]:
        sh = wb[name]
        max_c = 12 if name == "Standard AL" else sh.max_column
        rows = []
        for r in range(1, sh.max_row + 1):
            row = []
            for c in range(1, max_c + 1):
                v = sh.cell(r, c).value
                if isinstance(v, str) and v.startswith("="):
                    v = formula_values.get((name, sh.cell(r, c).coordinate))
                if isinstance(v, (datetime, date)):
                    v = v.strftime("%d-%m-%Y")
                row.append(v)
            rows.append(row)
        if name == "VCF QC":  # on screen it stays one row per sample
            rows = vcf_grid(rows)
            width = max(map(len, rows), default=0)
            rows = [list(r) + [None] * (width - len(r)) for r in rows]
        while rows and not any(x is not None for x in rows[-1]):
            rows.pop()
        preview["sheets"].append({"name": name, "rows": rows})

    buf = io.BytesIO()
    wb.save(buf)
    data = _inject_cached_values(buf.getvalue(), wb, formula_values)
    return data, preview, formula_values


def _inject_cached_values(data: bytes, wb, formula_values: dict) -> bytes:
    """openpyxl writes formulas without their calculated value, so any reader that doesn't
    recalculate (e.g. the website's own Excel reader) would see empty cells. Writes each
    formula's value next to it, as Excel itself would."""
    by_sheet: dict[int, dict] = {}
    for (sheet, coord), val in formula_values.items():
        by_sheet.setdefault(wb.sheetnames.index(sheet) + 1, {})[coord] = val
    zin = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            raw = zin.read(item.filename)
            m = re.fullmatch(r"xl/worksheets/sheet(\d+)\.xml", item.filename)
            if m and int(m.group(1)) in by_sheet:
                xml = raw.decode("utf-8")
                vals = by_sheet[int(m.group(1))]

                def sub(mm):
                    coord = mm.group(2)
                    if coord not in vals:
                        return mm.group(0)
                    v = vals[coord]
                    attrs = re.sub(r'\st="[^"]*"', "", mm.group(3))
                    if isinstance(v, str):
                        from xml.sax.saxutils import escape
                        return f'<c r="{coord}"{attrs} t="str">{mm.group(4)}<v>{escape(v)}</v>'
                    return f'<c r="{coord}"{attrs}>{mm.group(4)}<v>{repr(v)}</v>'

                xml = re.sub(r'(<c r="([A-Z]+\d+)"([^>]*)>)(<f>.*?</f>)(?:<v\s*/>|<v></v>)', sub, xml, flags=re.S)
                raw = xml.encode("utf-8")
            zout.writestr(item, raw)
    return out.getvalue()


def validate_generated(data: bytes, ordered: list[dict], no_fastp: frozenset = frozenset()) -> list[str]:
    """Checks the finished workbook before it is handed to the normal consolidated-Excel
    workflow: sheet names, one row per sample on every sheet, same unique IDs everywhere,
    formulas present."""
    problems = []
    try:
        wb = openpyxl.load_workbook(io.BytesIO(data))
    except Exception as e:  # pragma: no cover
        return [f"Generated file cannot be opened: {e}"]
    if wb.sheetnames != SHEET_NAMES:
        problems.append(f"Unexpected sheets: {wb.sheetnames}")
        return problems
    ids = [s["sample_id"] for s in ordered]
    N = len(ids)
    if len(set(ids)) != N:
        problems.append("Duplicate Sample_IDs")
    si = [wb["Sample-Info"].cell(r, 2).value for r in range(3, 3 + N)]
    fp = [wb["Fastp"].cell(r, 2).value for r in range(4, 4 + N)]
    if si != ids or fp != ids:
        problems.append("Sample order differs between Sample-Info and Fastp")
    if wb["Sample-Info"].cell(3 + N, 2).value or wb["Fastp"].cell(4 + N, 2).value or wb["Checklist"].cell(2 + N, 2).value:
        problems.append("Extra rows below the last sample")
    hs_ids = [wb["BAM QC - HS metrics"].cell(4, c).value for c in range(2, 2 + N)]
    if sorted(hs_ids) != sorted(ids) or wb["BAM QC - HS metrics"].cell(4, 2 + N).value:
        problems.append("BAM QC - HS metrics sample columns do not match the samples")
    if [r[1] for r in vcf_grid([list(r) for r in wb["VCF QC"].iter_rows(values_only=True)])[2:]] != ids:
        problems.append("VCF QC rows do not match the samples")
    ck_gen = [wb["Checklist"].cell(r, 6).value for r in range(2, 2 + N)]
    if ck_gen != [wb["Sample-Info"].cell(r, 6).value for r in range(3, 3 + N)]:
        problems.append("Checklist order differs from Sample-Info")
    for r, s in zip(range(4, 4 + N), ordered):
        if s["sample_id"] in no_fastp:  # Fastp not added yet: the row is left blank on purpose
            continue
        for col in "HL":
            if not str(wb["Fastp"][f"{col}{r}"].value or "").startswith("="):
                problems.append(f"Fastp {col}{r} lost its formula")
    return problems
