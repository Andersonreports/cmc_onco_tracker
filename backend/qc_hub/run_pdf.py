"""Automatic Consolidated QC PDF (workflow step 8-9).

Recreates the run's results deck that the Primary Team used to assemble by hand:

  1. Title
  2. Gender table ........................ Sample-Info sheet of the approved consolidated Excel
  3. FastQC status checks, Before fastp .. Before folder uploaded by the user, *_R1|R2_fastqc.zip
  4. FastQC status checks, After fastp ... After folder uploaded by the user, *_outfastp_R1|R2_fastqc.zip
  5. Before/After per-base quality ...... Images/per_base_quality.png of a few randomly picked samples
  6. Fastp comparison .................... Fastp sheet of the approved consolidated Excel
  7. HS Metrics .......................... HS-metrics sheet of the approved consolidated Excel

A QC summary follows the title: overall sample counts, each QC metric with its failed samples, and
recommendations (figures from the approved consolidated Excel).

Only samples that have FastQC output in BOTH folders are reported; the rest are left out and
listed in the analysis. Only folders the user uploaded are read (no network share); the
finished PDF is stored on the run.
"""
import io
import random
import re
import zipfile
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from statistics import median

import openpyxl
from fpdf import FPDF

from . import consolidated as C
from . import qc_summary, validation
from .tat_sheet import own_run_label
from .fastp_scripts import thresholds as FT
from .tenancy import current_org
from .sheet_ingest import _cell_value, _find_sheet, _name_key, hs_id_row, is_hs_sheet, read_sample_metrics

QUALITY_SAMPLES = 4  # samples given Before/After per-base quality pages, picked at random

# FastQC modules in MultiQC's heatmap order (summary.txt name, lower-case -> column title).
MODULES = [
    ("basic statistics", "Basic Statistics"),
    ("per base sequence quality", "Per Base Sequence Quality"),
    ("per tile sequence quality", "Per Tile Sequence Quality"),
    ("per sequence quality scores", "Per Sequence Quality Scores"),
    ("per base sequence content", "Per Base Sequence Content"),
    ("per sequence gc content", "Per Sequence GC Content"),
    ("per base n content", "Per Base N Content"),
    ("sequence length distribution", "Sequence Length Distribution"),
    ("sequence duplication levels", "Sequence Duplication Levels"),
    ("overrepresented sequences", "Overrepresented Sequences"),
    ("adapter content", "Adapter Content"),
]
from .sheet_ingest import is_ntc as _is_ntc  # noqa: E402

STATUS_RGB = {"PASS": (92, 184, 92), "WARN": (253, 227, 145), "FAIL": (217, 83, 79)}
YELLOW = (255, 255, 0)
HEADER_GREEN = (146, 208, 80)

_FASTQC_ZIP = re.compile(r"^(?P<stem>.+?)_(?P<read>R[12])_fastqc\.zip$", re.I)
_OUTFASTP = re.compile(r"_outfastp$", re.I)


class PdfError(Exception):
    """Something that stops the PDF from being built (shown to the user as is)."""


REASON_KEYS = ("reasonforfail", "reason")  # the column's name, and its name in older Excels

UPLOADED = "@upload"  # folder spec: the files the user uploaded from their computer for this run


def staging_dir(run_number: str, side: str) -> Path:
    from .config import uploads_dir  # per-org uploads folder
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", run_number)
    return uploads_dir() / "_auto_pdf" / safe / ("after" if side == "after" else "before")


def save_part(run_number: str, side: str, files: list[tuple[str, bytes]], part: int, last: bool) -> int:
    """One request of a folder that arrives in several. The parts are held aside, and the folder is
    checked and saved only when the last one is in, so a broken upload leaves the previous one alone."""
    import shutil
    if part == 0 and last:
        return save_upload(run_number, side, files)
    held = staging_dir(run_number, side).with_name(f"_parts_{side}")
    if part == 0:
        shutil.rmtree(held, ignore_errors=True)
        held.mkdir(parents=True)
    elif not held.is_dir():
        raise PdfError("The upload was interrupted. Choose the folder again.")
    for name, data in files:
        base = re.split(r"[\\/]", name)[-1]
        if _FASTQC_ZIP.match(base) and not (held / base).exists():
            (held / base).write_bytes(data)
    if not last:
        return 0
    try:
        return save_upload(run_number, side, [(p.name, p.read_bytes()) for p in sorted(held.iterdir())])
    finally:
        shutil.rmtree(held, ignore_errors=True)


def save_upload(run_number: str, side: str, files: list[tuple[str, bytes]]) -> int:
    """Replaces the run's uploaded Before/After folder with the FastQC zips among `files`
    (other files of the chosen folder are ignored). Returns how many were kept."""
    import shutil
    d = staging_dir(run_number, side)
    after = side == "after"
    right, wrong = {}, {}  # base name -> data; a parent folder may hold both sides' files
    for name, data in files:
        base = re.split(r"[\\/]", name)[-1]
        m = _FASTQC_ZIP.match(base)
        if not m:
            continue
        try:
            zipfile.ZipFile(io.BytesIO(data)).namelist()
        except zipfile.BadZipFile as e:
            raise PdfError(f"{base} is not a readable zip file.") from e
        trimmed = bool(_OUTFASTP.search(m["stem"]))
        (right if trimmed == after else wrong).setdefault(base, data)
    if not right and not wrong:
        raise PdfError("That folder has no FastQC files (*_R1_fastqc.zip / *_R2_fastqc.zip).")
    if not right and not after:
        raise PdfError("That folder holds trimmed FastQC files (*_outfastp_*) — it looks like the "
                       "After fastp folder. Choose the Before fastp folder here.")
    # Only one kind: keep it (After output not named *_outfastp is warned about in the analysis).
    kept = list((right or wrong).items())
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)
    for base, data in kept:
        (d / base).write_bytes(data)
    return len(kept)


def clear_uploads(run_number: str) -> None:
    import shutil
    shutil.rmtree(staging_dir(run_number, "before").parent, ignore_errors=True)


# --------------------------------------------------------------------------- FastQC folders

@dataclass
class ReadQC:
    path: Path
    name: str                 # sample name as FastQC knows it, e.g. GEN_T_2.0.spik_6940AF_outfastp_R1
    status: dict              # module (lower-case) -> PASS | WARN | FAIL
    total_sequences: int | None


def _read_zip(path: Path) -> ReadQC:
    with zipfile.ZipFile(path) as z:
        base = z.namelist()[0].split("/")[0]
        summary = {}
        for line in z.read(f"{base}/summary.txt").decode("utf-8", "replace").splitlines():
            parts = line.split("\t")
            if len(parts) >= 2:
                summary[parts[1].strip().lower()] = parts[0].strip().upper()
        total = None
        for line in z.read(f"{base}/fastqc_data.txt").decode("utf-8", "replace").splitlines():
            if line.startswith("Total Sequences"):
                try:
                    total = int(line.split("\t")[1])
                except (IndexError, ValueError):
                    pass
                break
    return ReadQC(path=path, name=base[:-len("_fastqc")] if base.endswith("_fastqc") else base,
                  status=summary, total_sequences=total)


def quality_png(path: Path) -> bytes | None:
    with zipfile.ZipFile(path) as z:
        base = z.namelist()[0].split("/")[0]
        try:
            return z.read(f"{base}/Images/per_base_quality.png")
        except KeyError:
            return None


def scan_folder(folder: Path, after: bool, warnings: list[str]) -> dict[str, dict[str, Path]]:
    """{normalised Gen_ID: {"R1": zip, "R2": zip}} for one FastQC folder."""
    out: dict[str, dict[str, Path]] = {}
    wrong_side = []
    for p in sorted(folder.iterdir()):
        m = _FASTQC_ZIP.match(p.name)
        if not m:
            continue
        stem = m["stem"]
        trimmed = bool(_OUTFASTP.search(stem))
        reads = out.setdefault(_name_key(_OUTFASTP.sub("", stem)), {})
        read = m["read"].upper()
        if trimmed != after:
            wrong_side.append(p.name)
            reads.setdefault(read, p)  # a right-side file for the same read wins
        else:
            reads[read] = p
    if wrong_side and len(wrong_side) == sum(len(r) for r in out.values()) and not after:
        raise PdfError(f"The Before fastp folder ({folder.name}) holds only trimmed FastQC files "
                       "(*_outfastp_*) — were Before and After swapped?")
    if wrong_side:
        what = "without '_outfastp' (untrimmed?)" if after else "with '_outfastp' (trimmed?)"
        warnings.append(f"{folder.name}: {len(wrong_side)} file(s) {what}, e.g. {wrong_side[0]}")
    return out


# --------------------------------------------------------------------------- consolidated Excel

def _sample_info(path: str) -> list[dict]:
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        keys, rows = validation._table(wb, lambda k: k == "sampleinfo", "sampleid")
        out = []
        for r in rows:
            sid = validation._col(keys, r, "sampleid")
            if not sid:
                continue
            out.append({
                "sample_id": str(sid),
                "sample_name": validation._col(keys, r, "samplename"),
                "description": validation._col(keys, r, "description", "andersonid"),
                "gen_id": validation._col(keys, r, "genid"),
                "gender_trf": validation._col(keys, r, "gendertrf"),
                "gender_igv": validation._col(keys, r, "genderigv"),
                "repeat_results": validation._col(keys, r, "repeatexpansionresults", "repeatexpansion", "results"),
                "sample_received": validation._col(keys, r, "samplereceivedate"),
                "raw_received": validation._col(keys, r, "rawdatareceivedate"),
                "tat": validation._col(keys, r, "tat"),
            })
        # Fastp sheet title, e.g. "Surfseq Run-135A FASTP comparison": platform + run label.
        title = None
        ws = _find_sheet(wb, lambda k: k == "fastp")
        if ws is not None:
            for row in ws.iter_rows(max_row=2, values_only=True):
                title = next((_cell_value(c) for c in row if _cell_value(c)), None)
                if title:
                    break
        return out, title
    finally:
        wb.close()


def _stage_statuses(path: str) -> dict:
    """The Status columns of the approved consolidated Excel, as the builder wrote them (hand-edited ones included):
    fastp {Sample_ID: text} (Fastp sheet), hs {Sample_ID: text} (the Status row of the HS sheet),
    checklist {Gen_ID key / Anderson ID key: text} (Checklist sheet - the Gender stage's Status)."""
    out: dict = {"fastp": {}, "hs": {}, "checklist": {}}
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        keys, rows = validation._table(wb, lambda k: k == "fastp", "sampleid")
        for r in rows:
            sid, st = validation._col(keys, r, "sampleid"), validation._col(keys, r, "status")
            if sid and st:
                out["fastp"][str(sid)] = str(st).strip()
            why = validation._col(keys, r, *REASON_KEYS)
            if sid and why:
                out.setdefault("fastp_reason", {})[str(sid)] = str(why).strip()
        keys, rows = validation._table(wb, lambda k: k == "checklist", "andersonid")
        for r in rows:
            st = validation._col(keys, r, "status")
            if not st:
                continue
            for col in ("genid", "andersonid"):
                v = validation._col(keys, r, col)
                if v:
                    out["checklist"][_name_key(v)] = str(st).strip()
        ws = _find_sheet(wb, is_hs_sheet)
        if ws is not None:
            grid = [list(r) for r in ws.iter_rows(values_only=True)]
            start = next((i for i, r in enumerate(grid) if any(_name_key(c) == "genomesize" for c in r[:3] if c is not None)), None)
            if start:
                label_col = next(j for j, c in enumerate(grid[start][:3]) if c is not None and _name_key(c) == "genomesize")
                ids = hs_id_row(grid, start, label_col)
                for names, store in ((("status",), "hs"), (REASON_KEYS, "hs_reason")):
                    row = next((r for r in grid[start:] if label_col < len(r) and _name_key(r[label_col]) in names), None)
                    if not row:
                        continue
                    for j, sid in enumerate(ids):
                        sid = _cell_value(sid)
                        if sid and j != label_col and j < len(row) and _cell_value(row[j]):
                            out.setdefault(store, {})[str(sid)] = str(_cell_value(row[j])).strip()
    finally:
        wb.close()
    return out


def _vcf_qc(path: str) -> tuple[list, dict]:
    """The VCF QC sheet of the approved consolidated Excel: headers after Gen_ID, and {Sample_ID: {header: value}}.
    Every column is returned, blank ones too; a sheet with no values at all returns nothing."""
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        ws = _find_sheet(wb, lambda k: k == "vcfqc")
        if ws is None:
            return [], {}
        grid = [list(r) for r in ws.iter_rows(values_only=True)]
    finally:
        wb.close()
    grid = C.vcf_grid(grid)
    hdr = next((i for i, r in enumerate(grid) if any(_name_key(c) == "sampleid" for c in r if c is not None)), None)
    if hdr is None:
        return [], {}
    heads = [str(c).strip() if c is not None else "" for c in grid[hdr]]
    gen = next((j for j, h in enumerate(heads) if _name_key(h) == "genid"), 3)
    sid_col = next(j for j, h in enumerate(heads) if _name_key(h) == "sampleid")
    cols = [j for j in range(gen + 1, len(heads)) if heads[j]]
    rows = {}
    for r in grid[hdr + 1:]:
        sid = _cell_value(r[sid_col]) if sid_col < len(r) else None
        if sid:
            rows[str(sid)] = {heads[j]: _cell_value(r[j]) if j < len(r) else None for j in cols}
    if not any(x is not None for v in rows.values() for x in v.values()):
        return [], {}
    return [heads[j] for j in cols], rows


def _is_pass(text) -> bool:
    return str(text or "").strip().lower().startswith("pass")


def _is_fail(text) -> bool:
    return str(text or "").strip().lower().startswith("fail")


def _platform_label(fastp_title, run_number: str) -> tuple[str, str]:
    m = re.match(r"^\s*(.*?)\s*Run[-_ ]?(\S+)\s+FASTP", str(fastp_title or ""), re.I)
    if m:
        return m.group(1).strip(), m.group(2).strip()
    return "", run_number


# --------------------------------------------------------------------------- analysis

@dataclass
class Plan:
    run_number: str
    before_files: int = 0                                  # samples with FastQC zips in each folder
    after_files: int = 0
    samples: list[dict] = field(default_factory=list)      # included, in Sample-Info order
    left_out: list[dict] = field(default_factory=list)     # run samples without FastQC files
    unmatched_files: int = 0                               # samples in the folders not in this run
    before: dict = field(default_factory=dict)             # sample_id -> {"R1": ReadQC, "R2": ReadQC}
    after: dict = field(default_factory=dict)
    fastp: dict = field(default_factory=dict)
    hs: dict = field(default_factory=dict)
    hs_metrics: list = field(default_factory=list)
    statuses: dict = field(default_factory=lambda: {"fastp": {}, "hs": {}, "checklist": {}})
    vcf_head: list = field(default_factory=list)           # VCF QC sheet headers after Gen_ID (Status last, if any)
    vcf: dict = field(default_factory=dict)                # sample_id -> {header: value}
    gender_reasons: dict = field(default_factory=dict)     # Gender Table reasons typed by hand
    qc_summary: dict | None = None                         # qc_summary.build(); None when it could not be built
    platform: str = ""
    label: str = ""
    org: str = ""                                          # short lab name shown in the title ("CMC" / "Anderson")
    quality_samples: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def summary(self) -> dict:
        return {
            "before_samples": self.before_files,
            "after_samples": self.after_files,
            "included": [{"sample_id": s["sample_id"], "gen_id": s["gen_id"], "sample_name": s["sample_name"]}
                         for s in self.samples],
            "left_out": [{"sample_id": s["sample_id"], "gen_id": s["gen_id"], "sample_name": s["sample_name"],
                          "reason": s["reason"]} for s in self.left_out],
            "unmatched_files": self.unmatched_files,
            "quality_samples": self.quality_samples,
            "warnings": self.warnings,
            "title": title_of(self),
        }


def _reads_from_sheet(v) -> int | None:
    """'82.680178 M' -> 82680178 (the sheet keeps reads as millions with 6 decimals)."""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return int(round(float(v) * 1e6)) if float(v) < 1e5 else int(v)
    s = str(v).replace(",", "").strip()
    m = re.match(r"^([\d.]+)\s*M?$", s, re.I)
    if not m:
        return None
    try:
        return int(round(float(m.group(1)) * 1e6))
    except ValueError:
        return None


def summary_plan(run_number: str, excel_path: str, edits: dict | None = None) -> Plan:
    """What the QC Summary page needs, read from the Excel alone (no FastQC folders): the report mail prints
    the same summary as the PDF."""
    info, fastp_title = _sample_info(excel_path)
    plan = Plan(run_number=run_number, samples=info)
    metrics = read_sample_metrics(excel_path)
    plan.fastp, plan.hs = metrics["fastp"], metrics["hs"]
    plan.label = own_run_label(_platform_label(fastp_title, run_number)[1], run_number)
    plan.statuses = _stage_statuses(excel_path)
    plan.vcf_head, plan.vcf = _vcf_qc(excel_path)
    plan.qc_summary = qc_summary.apply_edits(qc_summary.build(excel_path), edits)
    return plan


def analyse(run_number: str, excel_path: str, seed: int | None = None,
            before: str | None = None, after: str | None = None) -> Plan:
    """Reads only the Before / After folders the user uploaded for this run. `before` /
    `after` are kept for API compatibility and must be "@upload" (or omitted)."""
    for v in (before, after):
        if v not in (None, UPLOADED):
            raise PdfError("Upload the Before and After fastp folders from your computer.")
    plan = Plan(run_number=run_number, org=ORG_LABELS.get(current_org.get(), ""))
    dirs = {}
    for side in ("before", "after"):
        d = staging_dir(run_number, side)
        if not d.is_dir() or not any(d.iterdir()):
            raise PdfError(f"Upload the {side.capitalize()} fastp folder first.")
        dirs[side] = d
    before_dir, after_dir = dirs["before"], dirs["after"]

    info, fastp_title = _sample_info(excel_path)
    if not info:
        raise PdfError("The approved consolidated Excel has no Sample-Info rows.")
    metrics = read_sample_metrics(excel_path)
    plan.fastp, plan.hs, plan.hs_metrics = metrics["fastp"], metrics["hs"], metrics["hs_metrics"]
    plan.platform, typed = _platform_label(fastp_title, run_number)
    plan.label = own_run_label(typed, run_number)
    if typed != run_number and typed.lower() != plan.label.lower():
        plan.warnings.append(f"The Excel is headed Run-{typed}, but this is run {run_number}: the PDF uses {plan.label}. "
                             "Check that the right RAW Excel was uploaded.")
    try:
        plan.statuses = _stage_statuses(excel_path)
    except Exception as e:  # noqa: BLE001 - the Status columns are an extra; the tables still print without them
        plan.warnings.append(f"The Status columns were left out: {e}")
    try:
        plan.vcf_head, plan.vcf = _vcf_qc(excel_path)
    except Exception as e:  # noqa: BLE001 - the VCF table is an extra; the rest of the PDF prints without it
        plan.warnings.append(f"The VCF QC table was left out: {e}")
    try:
        plan.qc_summary = qc_summary.build(excel_path)
    except Exception as e:  # noqa: BLE001 - the summary page is an extra; never stop the PDF for it
        plan.warnings.append(f"The QC summary page was left out: {e}")

    before_files = scan_folder(before_dir, after=False, warnings=plan.warnings)
    after_files = scan_folder(after_dir, after=True, warnings=plan.warnings)
    plan.before_files, plan.after_files = len(before_files), len(after_files)

    run_keys = set()
    for s in info:
        key = _name_key(s["gen_id"]) if s["gen_id"] else None
        run_keys.add(key)
        b, a = before_files.get(key, {}), after_files.get(key, {})
        missing = [f"{side} {r}" for side, got in (("Before", b), ("After", a)) for r in ("R1", "R2") if r not in got]
        if not key:
            s["reason"] = "No Gen_ID in Sample-Info"
        elif missing:
            s["reason"] = "No FastQC files" if len(missing) == 4 else "Missing " + ", ".join(missing)
        else:
            try:
                plan.before[s["sample_id"]] = {r: _read_zip(b[r]) for r in ("R1", "R2")}
                plan.after[s["sample_id"]] = {r: _read_zip(a[r]) for r in ("R1", "R2")}
            except (OSError, KeyError, zipfile.BadZipFile) as e:
                s["reason"] = f"Unreadable FastQC zip ({e})"
                plan.before.pop(s["sample_id"], None)
                plan.after.pop(s["sample_id"], None)
            else:
                plan.samples.append(s)
                continue
        plan.left_out.append(s)
    plan.unmatched_files = len((set(before_files) | set(after_files)) - run_keys)

    if not plan.samples:
        raise PdfError(f"None of this run's samples (by Gen_ID) have FastQC files in the uploaded folders. "
                       "The folders may hold another run's output.")

    # Same data? FastQC read counts must match the Excel's Fastp NUMBER OF READS (R1 + R2).
    for s in plan.samples:
        sid = s["sample_id"]
        fp = plan.fastp.get(sid) or {}
        for side, qc in (("before", plan.before[sid]), ("after", plan.after[sid])):
            want = _reads_from_sheet((fp.get(side) or {}).get("reads"))
            r1, r2 = qc["R1"].total_sequences, qc["R2"].total_sequences
            if want is None or r1 is None or r2 is None:
                continue
            if r1 + r2 != want:
                plan.warnings.append(
                    f"{sid}: {side.title()} FastQC has {r1 + r2:,} reads but the Excel Fastp sheet says {want:,}"
                    " — the FastQC files may belong to another run.")
        if plan.before[sid]["R1"].status == plan.after[sid]["R1"].status and \
                plan.before[sid]["R1"].total_sequences == plan.after[sid]["R1"].total_sequences:
            plan.warnings.append(f"{sid}: Before and After FastQC look identical — was fastp output analysed?")

    rng = random.Random(seed)
    picks = set(rng.sample([s["sample_id"] for s in plan.samples], min(QUALITY_SAMPLES, len(plan.samples))))
    plan.quality_samples = [s["sample_id"] for s in plan.samples if s["sample_id"] in picks]
    return plan


ORG_LABELS = {"cmc": "CMC", "ngs": "Anderson"}


def title_of(plan: Plan) -> str:
    plat = f" {plan.platform}" if plan.platform else ""
    lab = f"{plan.org} - " if plan.org else ""
    return f"{lab}Run{plan.label}_Exome sample{plat} Results"


# --------------------------------------------------------------------------- PDF

PAGE_W, PAGE_H = 338.67, 190.5   # 16:9 slide, like the hand-made deck
MARGIN = 10.0
TOP = 26.0                        # below the slide title
BOTTOM = PAGE_H - 10.0


def _t(v) -> str:
    """Built-in fonts are Latin-1 only."""
    text = "" if v is None else str(v)
    text = text.replace("\u2013", "-").replace("\u2014", "-").replace("\u2265", ">=").replace("\u2264", "<=").replace("\u2018", "'").replace("\u2019", "'")
    return text.encode("latin-1", "replace").decode("latin-1")


def _fmt(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v.is_integer() and abs(v) >= 1:
            return str(int(v))
        return f"{v:.6g}"
    s = str(v).strip()
    try:  # numbers stored as text, e.g. "2.94750000000001"
        f = float(s)
        return _fmt(int(f) if f.is_integer() and "." not in s else f)
    except ValueError:
        return s


class _Deck(FPDF):
    def footer(self):
        if self.page_no() == 1:
            return
        self.set_y(-8)
        self.set_font("Helvetica", "", 7)
        self.set_text_color(140, 140, 140)
        self.cell(0, 4, f"{self.page_no()} / {{nb}}", align="R")
        self.set_text_color(0, 0, 0)


def _slide(pdf: _Deck, title: str):
    pdf.add_page()
    pdf.set_font("Times", "", 22)
    pdf.set_xy(MARGIN, 8)
    pdf.cell(PAGE_W - 2 * MARGIN, 12, _t(title), align="C")


def _fit_text(pdf: FPDF, text: str, width: float) -> str:
    text = _t(text)
    if pdf.get_string_width(text) <= width - 1.2:
        return text
    while text and pdf.get_string_width(text + "..") > width - 1.2:
        text = text[:-1]
    return text + ".."


def _cell(pdf, x, y, w, h, text, fill=None, bold=False, color=(0, 0, 0), align="C", size=None):
    if size:
        pdf.set_font_size(size)
    pdf.set_font(style="B" if bold else "")
    if fill:
        pdf.set_fill_color(*fill)
    pdf.set_text_color(*color)
    pdf.set_xy(x, y)
    pdf.cell(w, h, _fit_text(pdf, text, w), border=1, align=align, fill=bool(fill))
    pdf.set_text_color(0, 0, 0)


def _table(pdf, title, header_rows, rows, widths, font_size=7.0, row_h=4.4, row_fill=None, cell_color=None, shrink=()):
    """Paginated bordered table, centred. header_rows: list of [(text, span)] rows.
    row_fill(i, row) -> rgb | None; cell_color(i, j, row) -> rgb | None.
    shrink: columns whose long text takes a smaller font instead of being cut off."""
    total_w = sum(widths)
    x0 = (PAGE_W - total_w) / 2
    per_page = max(1, int((BOTTOM - TOP - row_h * len(header_rows)) // row_h))
    for start in range(0, max(len(rows), 1), per_page):
        _slide(pdf, title)
        pdf.set_font("Helvetica", "", font_size)
        y = TOP
        for hdr in header_rows:
            x, j = x0, 0
            for text, span in hdr:
                w = sum(widths[j:j + span])
                _cell(pdf, x, y, w, row_h, text, fill=YELLOW, bold=True)
                x += w
                j += span
            y += row_h
        for i, row in enumerate(rows[start:start + per_page], start):
            x = x0
            fill = row_fill(i, row) if row_fill else None
            for j, (v, w) in enumerate(zip(row, widths)):
                color = (cell_color(i, j, row) if cell_color else None) or (0, 0, 0)
                if j in shrink:
                    size = font_size
                    pdf.set_font("Helvetica", "", size)
                    while size > 4 and pdf.get_string_width(_t(v)) > w - 1.2:
                        size -= 0.25
                        pdf.set_font_size(size)
                _cell(pdf, x, y, w, row_h, v, fill=fill, color=color)
                pdf.set_font_size(font_size)
                x += w
            y += row_h


RED_TEXT, AMBER_TEXT, GREEN_TEXT, BLACK_TEXT = (200, 30, 30), (172, 128, 20), (56, 135, 60), (0, 0, 0)
TITLE_BLUE, HEADING_BLUE = (54, 95, 145), (79, 129, 189)
LAB, ACCEPTABLE = "Pass - Laboratory Threshold", "Pass - Acceptance Laboratory Threshold"
BANDS = [("lab", LAB, GREEN_TEXT), ("acc", ACCEPTABLE, AMBER_TEXT), ("fail", "Fail", RED_TEXT)]
VARIANT_COUNT = "Total variant count"
MAPQ_LINE = "Excluded for low mapping quality (%)"  # HS metrics have no mapping quality score of their own
IF_AVAILABLE = (MAPQ_LINE, "Target bases 0", "Target bases \u22655", "Ti/Tv")  # lines left out when no sample has a value
LISTED_FAILS = 3  # failed samples given a line of their own under a metric


def _number(v):
    try:
        return float(str(v).replace(",", "").replace("%", "").strip())
    except ValueError:
        return None


def _shown(value, places: int = 1) -> str:
    return f"{value:,.0f}" if abs(value) >= 1000 else f"{value:.{places}f}"


def _span(values: list, places: int = 1) -> str:
    low, high = _shown(min(values), places), _shown(max(values), places)
    return low if low == high else f"{low}\u2013{high}"


def _sample_label(sample: dict) -> str:
    return str(sample["gen_id"] or sample["sample_id"])


def _short_id(label: str) -> str:
    """'GEN_T_2.0.spik_7261' -> '7261'."""
    return label.split("spik_")[-1]


def _fastp_values(plan: Plan, key: str) -> dict:
    """{sample_id: the AFTER-fastp value of one of the thresholds.METRICS}."""
    out = {}
    for sid, data in plan.fastp.items():
        try:
            out[sid] = FT.METRICS[key]((data or {}).get("after") or {})
        except (KeyError, ValueError, TypeError):
            pass
    return out


def _depth_target(plan: Plan, values: dict, key: str, places: int):
    """Amount of data this run needs for 100x mean coverage: 100 x the median (amount / coverage) of its
    samples. Without coverage figures, the laboratory tier of the Fastp thresholds; None when neither exists."""
    per_x = []
    for sid, v in values.items():
        cover = _number((plan.hs.get(sid) or {}).get("MEAN_TARGET_COVERAGE"))
        if cover:
            per_x.append(v / cover)
    if per_x:
        return round(100 * median(per_x), places)
    param = next((p for p in FT.load("exome")["parameters"] if p["key"] == key and p.get("enabled", True)), None)
    return ((param or {}).get("tiers", {}).get("laboratory") or {}).get("min")


def _band(value, lab, acceptable) -> str:
    return "lab" if lab(value) else "acc" if acceptable(value) else "fail"


def _judged_samples(plan: Plan) -> list[dict]:
    """The run's samples without the no-template controls, which the app does not count either."""
    return [s for s in plan.samples + plan.left_out
            if not validation.is_ntc(s["sample_id"], s["sample_name"], s["gen_id"])]


def _metric_results(plan: Plan) -> list:
    """Each QC metric over every sample: {name, limit, values: [(Gen_ID, value, band)], total, places,
    fail_text, cause}. Yield, reads and the fold enrichment trend are worked out from the run itself; the
    other limits are fixed. `band` is None for the variant count, which is not judged."""
    samples = _judged_samples(plan)

    def numbers(source, key, scale=1.0):
        out = {}
        for sid, data in source.items():
            v = _number((data or {}).get(key)) if key else None
            if v is not None:
                out[sid] = v * scale
        return out

    def depth(key, unit, places):
        values = _fastp_values(plan, key)
        target = _depth_target(plan, values, key, places)
        if target is None:
            return {}, "", lambda v: None
        return values, f"{target:.{places}f}{unit} or more", lambda v: _band(v, lambda x: x >= target,
                                                                           lambda x: x >= 0.8 * target)

    zero = numbers(plan.hs, "PCT_TARGET_BASES_0X")
    for sid, v in numbers(plan.hs, "PCT_TARGET_BASES_1X", 100).items():
        zero.setdefault(sid, 100 - v)  # as the BAM QC stage works it out

    def shown_only(name, values, places):  # a range, no limit to judge it
        return (name, "", values, lambda v: None, places, "{}", "")

    fold = numbers(plan.hs, "FOLD_ENRICHMENT")
    low = high = 0.0
    if fold:
        middle = median(fold.values())
        low, high = round(middle * 0.9, 1), round(middle * 1.1, 1)

    def vcf(head):  # by the whole heading: "% on-target" and "On-target" differ only by the %
        return numbers(plan.vcf, next((h for h in plan.vcf_head if h.lower() == head.lower()), None))

    yields, yield_limit, yield_band = depth("total_gb", " GB", 1)
    reads, reads_limit, reads_band = depth("reads_m", "M", 0)
    length_min = next((p["tiers"].get("laboratory", {}).get("min") for p in FT.load("exome")["parameters"]
                       if p["key"] == "read_length"), None)
    rows = [  # name, limit wording, values, band of a value, decimals, failed value, likely cause
        ("Data yield (GB)", yield_limit, yields, yield_band, 2, "{} GB", "under-sequenced"),
        ("Reads (M)", reads_limit, reads, reads_band, 1, "{}M reads", "under-sequenced"),
        ("Read length (bp)", f"above {length_min:g} bp" if length_min is not None else "lab limit",
         _fastp_values(plan, "read_length"),
         lambda v: "lab" if length_min is None or v > length_min else "acc", 0, "{} bp", "short reads"),
        ("Q30 (%)", "90% or more", _fastp_values(plan, "q30"),
         lambda v: _band(v, lambda x: x >= 90, lambda x: x >= 85), 1, "{}% Q30", "low base quality"),
        ("Mean target coverage (\u00d7)", "100\u00d7 or more", numbers(plan.hs, "MEAN_TARGET_COVERAGE"),
         lambda v: _band(v, lambda x: x >= 100, lambda x: x >= 80), 1, "{}\u00d7", "poor capture"),
        shown_only(MAPQ_LINE, numbers(plan.hs, "PCT_EXC_MAPQ", 100), 2),
        ("Fold enrichment", f"trend {low:.1f}\u2013{high:.1f}", fold,
         lambda v: "lab" if low <= v <= high else "acc", 1, "{}", ""),
        shown_only("Target bases 0\u00d7 (%)", zero, 2),
        shown_only("Target bases \u22655\u00d7 (%)", numbers(plan.hs, "PCT_TARGET_BASES_5X", 100), 1),
        ("Target bases \u226520\u00d7 (%)", "95% or more", numbers(plan.hs, "PCT_TARGET_BASES_20X", 100),
         lambda v: _band(v, lambda x: x >= 95, lambda x: x >= 90), 1, "{}% at 20\u00d7", "poor capture"),
        ("Off-bait (%)", "15% or less", numbers(plan.hs, "PCT_OFF_BAIT", 100),
         lambda v: _band(v, lambda x: x <= 15, lambda x: x <= 25), 1, "{}% off-bait", "low capture efficiency"),
        ("Fold-80", "1.5 or less", numbers(plan.hs, "FOLD_80_BASE_PENALTY"),
         lambda v: _band(v, lambda x: x <= 1.5, lambda x: x <= 2.0), 2, "{} Fold-80", "uneven coverage"),
        *(shown_only(name, vcf(head), places) for name, head, places in VCF_SUMMARY),
    ]
    return [{"name": name, "limit": limit, "total": len(samples), "places": places, "fail_text": fail_text,
             "cause": cause,
             "values": [(_sample_label(smp), values[smp["sample_id"]], judge(values[smp["sample_id"]]))
                        for smp in samples if smp["sample_id"] in values]}
            for name, limit, values, judge, places, fail_text, cause in rows]


def _app_failures(plan: Plan) -> dict:
    """{sample_id: [reason, ...]} of the samples the app records as failed: their Checklist Status (hand-set ones
    included), or without that column any failed stage. A failed sample may have no reason on record."""
    reasons: dict = {}
    for st in plan.qc_summary["stages"]:
        for f in st["failures"]:
            if f.get("sid"):
                reasons.setdefault(f["sid"], []).extend(f["reason"].split("; "))
    ck = plan.statuses.get("checklist", {})
    if not ck:
        return reasons
    out = {}
    for s in _judged_samples(plan):
        keys = [_name_key(v) for v in (s["gen_id"], s["description"]) if v]
        if _is_fail(next((ck[k] for k in keys if k in ck), "")):
            out[s["sample_id"]] = reasons.get(s["sample_id"], [])
    return out


def _reason_prefixes() -> dict:
    """{how the app's reason for a failure starts: the summary metric it is about}."""
    out = {"MEAN_TARGET_COVERAGE": "Mean target coverage", "FOLD_ENRICHMENT": "Fold enrichment",
           "PCT_TARGET_BASES_20X": "Target bases \u226520", "PCT_OFF_BAIT": "Off-bait", "FOLD_80_BASE_PENALTY": "Fold-80"}
    names = {"total_gb": "Data yield", "reads_m": "Reads", "read_length": "Read length", "q30": "Q30"}
    for p in FT.load("exome")["parameters"]:
        if p["key"] in names:
            out[p["label"]] = names[p["key"]]
    return out


def _follow_app(plan: Plan, metrics: list) -> tuple[list, dict, list, list]:
    """Marks as Fail exactly what the app failed. A value outside a summary limit on a sample the app did not
    fail for it counts as Acceptance. Returns (metrics, {Gen_ID: reasons} of the failed samples,
    gender failures [(Gen_ID, reason)], other failures [(Gen_ID, reason)] that no metric line shows)."""
    labels = {s["sample_id"]: _sample_label(s) for s in _judged_samples(plan)}
    failed = {labels[sid]: why for sid, why in _app_failures(plan).items() if sid in labels}
    prefixes = _reason_prefixes()
    shown: dict = {}  # Gen_ID -> reasons a line already covers
    for m in metrics:
        values = []
        m["below"] = [n for n, _, band in m["values"] if band == "fail"]  # for the recommendations
        for name, v, band in m["values"]:
            mine = [r for r in failed.get(name, []) for start, metric in prefixes.items()
                    if r.startswith(start + " ") and m["name"].startswith(metric)]
            if mine:
                shown.setdefault(name, set()).update(mine)
                band = "fail"
            elif band == "fail":
                band = "acc"
            values.append((name, v, band))
        m["values"] = values
    gender, other = [], []
    for name, why in failed.items():
        rest = [r for r in why if r not in shown.get(name, ())]
        sex = [r for r in rest if r.startswith("Gender")]
        gender += [(name, r) for r in sex]
        if left := [r for r in rest if r not in sex]:
            other.append((name, "; ".join(left)))
        elif not why:
            other.append((name, "Status is Fail in the workbook"))
    return ([m for m in metrics
             if (not m["name"].startswith("Read length") or any(b == "fail" for _, _, b in m["values"]))
             and (m["values"] or not m["name"].startswith(IF_AVAILABLE))],
            failed, gender, other)


def _sample_bands(metrics: list) -> dict:
    """{Gen_ID: its worst band over every judged metric}."""
    order = {"lab": 0, "acc": 1, "fail": 2}
    worst: dict = {}
    for m in metrics:
        for name, _, band in m["values"]:
            if band and order[band] >= order.get(worst.get(name), -1):
                worst[name] = band
    return worst


def _counts(bands: list) -> list:
    """Coloured "34 Pass - ..., 3 Pass - ..., 1 Fail" runs."""
    runs = []
    for key, label, color in BANDS:
        runs += [(", ", BLACK_TEXT), (f"{sum(b == key for b in bands)} {label}", color)]
    return runs[1:]


VCF_SUMMARY = (  # (summary line, column of the VCF QC sheet, decimals); shown as ranges, no limits to judge them
    (VARIANT_COUNT, "Total records per VCF", 0), ("On-target variants", "On-target variants", 0),
    ("% on-target", "% on-target variants", 1), ("Mean depth on target (\u00d7)", "Mean DP on-target (X)", 1),
    ("Ti/Tv", "Ti/Tv", 2),
)


def _metric_stage(name: str) -> str:
    if name.startswith(("Data yield", "Reads", "Read length", "Q30")):
        return "Fastp"
    return "VCF QC" if name in {line for line, _, _ in VCF_SUMMARY} else "HS Metrics"


def _metric_runs(m: dict) -> list:
    head = [(f"{m['name']}: ", BLACK_TEXT, "B")]
    values = [v for _, v, _ in m["values"]]
    missing = m["total"] - len(values)
    if not values:
        return head + [("no data", BLACK_TEXT)]
    if all(band is None for _, _, band in m["values"]):
        verdict = [("Pass", GREEN_TEXT), ("; ", BLACK_TEXT)] if m["name"] == VARIANT_COUNT else []
        gap = f" (no value for {missing} sample(s))" if missing else ""
        return head + verdict + [(f"range {_span(values, m['places'])}{gap}", BLACK_TEXT)]
    bands = [band for _, _, band in m["values"]]
    if set(bands) == {"lab"} and m["name"] != "Fold enrichment":
        runs = head + [(f"all {len(bands)} {LAB}", GREEN_TEXT)]
    else:
        runs = head + _counts(bands)
    if m["name"] == "Fold enrichment":  # outside the trend is a review; Fail shows only when the app failed it
        note = [(" (outside trend)", AMBER_TEXT)]
        runs = runs[:-2] + note + (runs[-2:] if "fail" in bands else [])
    gap = f", {missing} without data" if missing else ""
    return runs + [(f"; range {_span(values, m['places'])}{gap} ({LAB}: {m['limit']})", BLACK_TEXT)]


def _failed(m: dict) -> list:
    """(Gen_ID, value) of a metric's failures, the worst first."""
    high_is_bad = m["name"].startswith(("Off-bait", "Fold-80"))
    return sorted(((n, v) for n, v, band in m["values"] if band == "fail"),
                  key=lambda nv: nv[1], reverse=high_is_bad)


def _sex(text) -> str:
    return {"m": "Male", "f": "Female"}.get(str(text or "").strip()[:1].lower(), "")


def _name_sex(name) -> str:
    """The sex a sample name states: '(32Y/M)', 'MR.', 'MRS.'; '' when it states none."""
    text = str(name or "").strip().upper()
    age = re.search(r"/\s*([MF])\s*\)", text)
    if age:
        return _sex(age[1])
    title = re.match(r"(MRS|MS|MISS|MR)\b", text)
    return "" if not title else "Male" if title[1] == "MR" else "Female"


def _sex_checks(plan: Plan) -> list[str]:
    out = []
    for s in _judged_samples(plan):
        trf, igv, named = _sex(s.get("gender_trf")), _sex(s.get("gender_igv")), _name_sex(s.get("sample_name"))
        if trf and igv and trf != igv:
            why = f"TRF says {trf}, IGV says {igv}"
        elif named and (trf or igv) and named != (trf or igv):
            why = f"name reads {named.lower()}, table says {trf or igv}"
        else:
            continue
        out.append(f"Verify sex recorded for {s['sample_id']} ({why}).")
    return out


def _recommendations(plan: Plan, metrics: list) -> list[str]:
    def failing(*starts):
        return sorted({_short_id(n) for m in metrics if m["name"].startswith(starts) for n in m["below"]})

    out = []
    if off := failing("Off-bait"):
        out.append(f"Review hybridisation and wash conditions for the {len(off)} sample(s) over 25% off-bait.")
    if capture := failing("Mean target", "Target bases", "Fold-80"):
        out.append(f"Check library input and GC dropout for {', '.join(capture)}.")
    out += _sex_checks(plan)
    dupes = [_number(v.get("PCT_EXC_DUPE")) for v in plan.hs.values()]
    if dupes and all(d == 0 for d in dupes):  # Picard excludes nothing when duplicates were never marked
        out.append("Mark duplicates and recalculate HS metrics before release.")
    out.append("Validate the yield, read, fold enrichment and off-bait limits locally.")
    return out


def _summary_items(plan: Plan) -> list:
    """The summary as (kind, runs) lines; kind is title / heading / bullet / sub, a run (text, color[, style])."""
    ov = plan.qc_summary["overall"]
    metrics, failed_by_app, gender, other = _follow_app(plan, _metric_results(plan))
    by_name = {m["name"]: m for m in metrics}
    worst = _sample_bands(metrics) | dict.fromkeys(failed_by_app, "fail")
    total = len(_judged_samples(plan))

    fails = sum(band == "fail" for band in worst.values())
    first = [(f"{total} sample{'' if total == 1 else 's'}: ", BLACK_TEXT), (f"{len(worst) - fails} Pass", GREEN_TEXT),
             (", ", BLACK_TEXT), (f"{fails} Fail", RED_TEXT)]
    reads = [v for _, v, _ in by_name["Reads (M)"]["values"]]
    if reads:
        first += [(", with ", BLACK_TEXT), (f"{_span(reads, 0)}M reads", GREEN_TEXT), (" per sample", BLACK_TEXT)]
    if total > len(worst):
        first.append((f"; {total - len(worst)} without QC data", BLACK_TEXT))

    second = []
    q30 = by_name["Q30 (%)"]["values"]
    if q30:
        bands = {band for _, _, band in q30}
        word = "high" if bands == {"lab"} else "low in some samples" if "fail" in bands else "acceptable"
        second += [(f"Base quality is {word} (", BLACK_TEXT),
                   (f"Q30 {_span([v for _, v, _ in q30])}%", GREEN_TEXT), (")", BLACK_TEXT)]

    def outside(m):
        return (sum(band in ("acc", "fail") for _, _, band in m["values"]),
                sum(band == "fail" for _, _, band in m["values"]))

    issue = max((m for m in metrics if not m["name"].startswith("Read length")), key=outside)
    if outside(issue)[0]:
        label = issue["name"].split(" (")[0]
        unit = "%" if "(%)" in issue["name"] else ""
        second += [("; the main issue is " if second else "The main issue is ", BLACK_TEXT),
                   (f"{label.lower()} {_span([v for _, v, _ in issue['values']], issue['places'])}{unit}", RED_TEXT)]

    items = [("title", [(f"Run {plan.label}", TITLE_BLUE)]), ("heading", [("Report AI Summary", HEADING_BLUE)]),
             ("bullet", first)]
    if second:
        items.append(("bullet", second))
    if ov.get("edited"):
        items.append(("bullet", [(ov["sentence"], BLACK_TEXT)]))

    items.append(("heading", [("Analysis", HEADING_BLUE)]))
    # the stage that recorded each reason, so a failure no metric line shows still sits under its own stage
    stage_of = {r: st["heading"] for st in plan.qc_summary["stages"] for f in st["failures"] for r in f["reason"].split("; ")}
    rest_by_stage: dict = {}
    for name, why in other:
        by: dict = {}
        for r in why.split("; "):
            by.setdefault(stage_of.get(r, "Other"), []).append(r)
        for stage, reasons in by.items():
            rest_by_stage.setdefault(stage, []).append((name, "; ".join(reasons)))

    for stage in ("Fastp", "HS Metrics", "Gender", "VCF QC", "Other"):
        lines = [m for m in metrics if _metric_stage(m["name"]) == stage]
        groups = [("Gender (TRF / IGV)", gender)] if stage == "Gender" else []
        groups.append(("Other checks", rest_by_stage.get(stage, [])))
        if not lines and not any(fails for _, fails in groups):
            continue
        items.append(("stage", [(stage, BLACK_TEXT)]))
        for m in lines:
            items.append(("bullet", _metric_runs(m)))
            failed = _failed(m)
            for name, v in failed[:LISTED_FAILS]:
                items.append(("sub", [(name, AMBER_TEXT, "U"), (": ", BLACK_TEXT),
                                      (m["fail_text"].format(_shown(v, m["places"])), RED_TEXT),
                                      (f", {m['cause']}", BLACK_TEXT)]))
            if rest := failed[LISTED_FAILS:]:
                listed = ", ".join(f"{_short_id(n)} ({_shown(v, m['places'])})" for n, v in rest)
                items.append(("sub", [(f"{len(rest)} more fail: {listed}", BLACK_TEXT)]))
        for title, fails in groups:
            if not fails:
                continue
            n = len({name for name, _ in fails})
            items.append(("bullet", [(f"{title}: ", BLACK_TEXT, "B"), (f"{n} Fail", RED_TEXT)]))
            items += [("sub", [(name, AMBER_TEXT, "U"), (": ", BLACK_TEXT), (why, RED_TEXT)]) for name, why in fails]

    items.append(("heading", [("Recommendations", HEADING_BLUE)]))
    items += [("bullet", [(line, BLACK_TEXT)]) for line in _recommendations(plan, metrics)]
    return items


def _encodable(text: str) -> str:
    return str(text).encode("cp1252", "replace").decode("cp1252")


def _summary_pages(pdf, plan: Plan):
    """QC Summary as a written report: overall counts, one bullet per metric with its failed samples, and
    recommendations. No tables."""
    if not plan.qc_summary:
        return
    looks = {"title": (20, 11, 0, "B"), "heading": (13, 7, 1.5, "B"), "stage": (11, 5.4, 0.8, "B"), "bullet": (10, 4.7, 0, ""), "sub": (10, 4.7, 0, "")}
    indent = {"title": 0, "heading": 0, "stage": 3, "bullet": 7, "sub": 14}
    left, right = pdf.l_margin, pdf.r_margin
    pdf.set_right_margin(MARGIN)
    encoding, pdf.core_fonts_encoding = pdf.core_fonts_encoding, "windows-1252"  # for the en dash
    pdf.add_page()
    y = 8.0
    for kind, runs in _summary_items(plan):
        size, line_h, gap, style = looks[kind]
        x = MARGIN + indent[kind]
        pdf.set_font("Helvetica", style, size)
        text = _encodable("".join(r[0] for r in runs).replace("\u2265", ">"))
        bold = any("B" in r[2:] for r in runs)
        if bold:
            pdf.set_font("Helvetica", "B", size)
        need = len(pdf.multi_cell(PAGE_W - MARGIN - x, line_h, text, dry_run=True, output="LINES")) * line_h
        if y + gap + need + {"heading": 2 * line_h, "stage": line_h}.get(kind, 0) > BOTTOM:
            pdf.add_page()
            y, gap = 8.0, 0
        y += gap
        if kind in ("bullet", "sub"):
            pdf.set_fill_color(0, 0, 0)
            pdf.ellipse(x - 4, y + line_h / 2 - 0.7, 1.4, 1.4, style="F")
        pdf.set_left_margin(x)
        pdf.set_xy(x, y)
        for run, color, *extra in runs:
            pdf.set_text_color(*color)
            for i, part in enumerate(run.split("\u2265")):
                if i:  # Helvetica has no "greater or equal"; byte 0xB3 of the Symbol font is it
                    pdf.set_font("Symbol", "", size)
                    pdf.write(line_h, "\u00b3")
                pdf.set_font("Helvetica", extra[0] if extra else style, size)
                pdf.write(line_h, _encodable(part))
        y = pdf.get_y() + line_h + 0.5
    pdf.set_left_margin(left)
    pdf.set_right_margin(right)
    pdf.set_text_color(0, 0, 0)
    pdf.core_fonts_encoding = encoding


def _gender_pages(pdf, plan: Plan):
    heads = ["S.No", "Sample_ID", "Sample_Name", "Description", "Gen_ID", "Gender_TRF", "Gender_IGV", "Status", "Reason for fail"]
    rows = []
    for i, s in enumerate(plan.samples, 1):
        trf, igv = s["gender_trf"], s["gender_igv"]
        check = "" if _is_ntc(s["sample_id"], s["gen_id"]) else C.gender_status(trf, igv)
        status = {"Match": "PASS", "Mismatch": "FAIL"}.get(check, "")
        rows.append([i, s["sample_id"], s["sample_name"], s["description"], s["gen_id"], trf, igv, status,
                     plan.gender_reasons.get(s["sample_id"])
                     or (f"TRF {trf}, IGV {igv}" if status == "FAIL" else "-" if status == "PASS" else "")])

    def mismatch(i, j, row):
        return (200, 30, 30) if j in (5, 6, 7, 8) and _is_fail(row[7]) else None

    _table(pdf, "Gender Table", [[(h, 1) for h in heads]], rows, [11, 40, 72, 36, 46, 22, 22, 18, 50],
           cell_color=mismatch, shrink=(8,))


def _day(v) -> str:
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", str(v or ""))
    return f"{m.group(3)}/{m.group(2)}/{m.group(1)}" if m else _fmt(v)


def _details_pages(pdf, plan: Plan):
    keys = ("repeat_results", "sample_received", "raw_received", "tat")
    if not any(s.get(k) for s in plan.samples for k in keys):
        return
    heads = ["S.No", "Sample_ID", "Sample_Name", "Gen_ID", "Repeat Expansion", "Sample Receive Date", "Raw Data Receive Date", "TAT"]
    rows = [[i, s["sample_id"], s["sample_name"], s["gen_id"], _fmt(s.get("repeat_results")),
             _day(s.get("sample_received")), _day(s.get("raw_received")), _fmt(s.get("tat"))]
            for i, s in enumerate(plan.samples, 1)]
    _table(pdf, "Sample Details", [[(h, 1) for h in heads]], rows, [12, 40, 80, 46, 40, 34, 36, 30])


def _heatmap_pages(pdf, plan: Plan, side: str):
    data = plan.before if side == "before" else plan.after
    title = "Before Fastp FastQC Status Checks" if side == "before" else "After Fastp FastQC Status Checks"
    reads = [(qc[r].name, qc[r].status) for s in plan.samples for qc in [data[s["sample_id"]]] for r in ("R1", "R2")]
    present = {k for _, st in reads for k in st}
    cols = [(k, label) for k, label in MODULES if k in present]
    label_w = 58.0
    cell_w = (PAGE_W - 2 * MARGIN - label_w - 4) / max(len(cols), 1)
    head_h = 9.0
    # Always two pages per heatmap (more only for very large runs), split equally and
    # never between a sample's R1 and R2.
    max_rows = 52
    n_samples = len(reads) // 2
    pages = max(2 if n_samples > 1 else 1, -(-len(reads) // max_rows))
    per_page = 2 * -(-n_samples // pages)
    row_h = min(5.0, (BOTTOM - TOP - head_h - 6) / per_page)  # fill the page
    for start in range(0, len(reads), per_page):
        chunk = reads[start:start + per_page]
        _slide(pdf, title)
        # legend
        pdf.set_font("Helvetica", "", 7)
        lx = PAGE_W - MARGIN - 66
        for name, key in (("Pass", "PASS"), ("Warn", "WARN"), ("Fail", "FAIL")):
            pdf.set_fill_color(*STATUS_RGB[key])
            pdf.rect(lx, 20.2, 4, 3, style="F")
            pdf.set_xy(lx + 5, 19.9)
            pdf.cell(14, 3.6, name)
            lx += 22
        x0 = MARGIN + label_w + 2
        # column titles
        pdf.set_font("Helvetica", "B", 6.2)
        for j, (_, label) in enumerate(cols):
            pdf.set_xy(x0 + j * cell_w, TOP)
            pdf.multi_cell(cell_w, 3, _t(label), align="C", max_line_height=3)
        y = TOP + head_h
        pdf.set_font("Helvetica", "", min(7.0, row_h * 1.6))
        for i, (name, st) in enumerate(chunk):
            pdf.set_xy(MARGIN, y)
            pdf.cell(label_w, row_h, _fit_text(pdf, name, label_w), align="R")
            for j, (key, _) in enumerate(cols):
                pdf.set_fill_color(*STATUS_RGB.get(st.get(key, ""), (230, 230, 230)))
                pdf.rect(x0 + j * cell_w, y, cell_w, row_h, style="F")
            y += row_h
            if i % 2 == 1:  # thin separator between samples (R1/R2 pairs)
                pdf.set_draw_color(255, 255, 255)
                pdf.set_line_width(0.25)
                pdf.line(x0, y, x0 + cell_w * len(cols), y)
        pdf.set_draw_color(0, 0, 0)
        pdf.set_line_width(0.2)


def _quality_pages(pdf, plan: Plan):
    from PIL import Image
    box_h = (BOTTOM - TOP - 6) / 2
    for sid in plan.quality_samples:
        _slide(pdf, f"{sid} Before and After Fastp")
        cells = [("Before", "R1", plan.before), ("Before", "R2", plan.before),
                 ("After", "R1", plan.after), ("After", "R2", plan.after)]
        for k, (side, read, data) in enumerate(cells):
            col, row = k % 2, k // 2
            x = MARGIN + col * (PAGE_W - 2 * MARGIN) / 2
            y = TOP + row * (box_h + 6)
            pdf.set_font("Helvetica", "", 13)
            pdf.set_xy(x, y + 2)
            pdf.multi_cell(26, 6, f"{side}\n    {read}")
            png = quality_png(data[sid][read].path)
            if not png:
                pdf.set_xy(x + 28, y + box_h / 2)
                pdf.set_font("Helvetica", "I", 9)
                pdf.cell(100, 5, "per_base_quality.png not found in the FastQC zip")
                continue
            with Image.open(io.BytesIO(png)) as im:
                iw, ih = im.size
            w = min((PAGE_W - 2 * MARGIN) / 2 - 32, box_h * iw / ih)
            pdf.image(io.BytesIO(png), x=x + 28, y=y, w=w, h=w * ih / iw)


def _fastp_pages(pdf, plan: Plan):
    cfg = None
    try:
        cfg = FT.load("exome")
    except Exception:
        pass
    rows = []
    for i, s in enumerate(plan.samples, 1):
        fp = plan.fastp.get(s["sample_id"]) or {}
        b, a = fp.get("before") or {}, fp.get("after") or {}
        try:
            res = FT.evaluate(cfg, a) if cfg and a and not _is_ntc(s["sample_id"], s.get("gen_id")) else None
        except Exception:
            res = None
        status = plan.statuses.get("fastp", {}).get(s["sample_id"], "")
        reason = ""
        written = plan.statuses.get("fastp_reason", {}).get(s["sample_id"])  # may have been typed by hand
        if _is_fail(status):  # an Excel from before the Reason column: work it out from the thresholds
            reason = written or FT.explain(cfg, a, res)
        elif _is_pass(status):
            reason = written or "-"
        rows.append([i, s["sample_id"], s["sample_name"], s["gen_id"],
                     b.get("reads"), b.get("size"), b.get("q30"), b.get("total"),
                     a.get("reads"), a.get("size"), a.get("q30"), a.get("total"),
                     status, reason])
    plat = f"{plan.platform} " if plan.platform else ""
    header = [[(f"{plat}Run-{plan.label} FASTP comparison", 14)],
              [("", 4), ("BEFORE FASTP", 4), ("AFTER FASTP", 4), ("", 2)],
              [(h, 1) for h in ("S_NO", "Sample_ID", "Sample_Name", "Genid") +
               ("NUMBER OF READS", "SIZE OF READS", "Q30", "TOTAL DATA") * 2 + ("Status", "Reason for fail")]]
    _table(pdf, f"RUN {plan.label} Exome FASTP Comparison", header, rows,
           [8, 28, 34, 28] + [24, 19, 17, 16] * 2 + [32, 46], font_size=6.5, row_h=4.2,
           cell_color=lambda i, j, row: (200, 30, 30) if _is_fail(row[12]) and j >= 8 else None,
           shrink=range(14))


def _vcf_value(v) -> str:
    if isinstance(v, bool) or v is None:
        return _fmt(v)
    if isinstance(v, int) or (isinstance(v, float) and v.is_integer() and abs(v) >= 1000):
        return f"{int(v):,}"
    return _fmt(v)


def _vcf_pages(pdf, plan: Plan):
    """Metrics down the side and samples across, like the HS metrics table, in as many blocks as a page holds."""
    heads = plan.vcf_head
    if not heads or not any(plan.vcf.get(s["sample_id"]) for s in plan.samples):
        return
    status_head = next((h for h in heads if _name_key(h) in (_name_key(C.VCF_STATUS_HEAD), "status")), None)  # "status": older Excels
    reason_head = next((h for h in heads if _name_key(h) in REASON_KEYS), None)
    values = [h for h in heads if h not in (status_head, reason_head)]
    per_block, label_w, row_h, line_h, fs, gap = 10, 52.0, 2.85, 2.5, 5.8, 3.0
    col_w = (PAGE_W - 2 * MARGIN - label_w) / per_block

    def state(sid):
        v = plan.vcf.get(sid) or {}
        # an older Excel made with the criteria off has no status column: its samples were not checked
        return v.get(status_head) if status_head else C.NOT_CHECKED if v else None

    def wrapped(text):
        pdf.set_font("Helvetica", "", fs - 0.5)
        return pdf.multi_cell(col_w, line_h, _t(str(text or "")), dry_run=True, output="LINES") if text else []

    blocks = []  # [(samples, name lines, reason lines, height)]
    for start in range(0, len(plan.samples), per_block):
        chunk = plan.samples[start:start + per_block]
        names = [wrapped(s["sample_name"]) for s in chunk]
        reasons = [wrapped("-" if _is_pass(state(s["sample_id"])) else (plan.vcf.get(s["sample_id"]) or {}).get(reason_head)) for s in chunk]
        name_h = max(row_h, line_h * max(map(len, names)) + 0.6)
        reason_h = max(row_h, line_h * max(map(len, reasons)) + 0.6) if reason_head else 0
        height = name_h + reason_h + row_h * (len(values) + 3)  # + Sample_ID, Genid, status
        blocks.append((start, chunk, names, reasons, name_h, reason_h, height))

    pages, y = [[]], TOP
    for block in blocks:
        if pages[-1] and y + block[-1] > BOTTOM:
            pages.append([])
            y = TOP
        pages[-1].append((y, block))
        y += block[-1] + gap

    def wrapped_row(x0, y, h, label, texts):
        _cell(pdf, x0, y, label_w, h, label, bold=True)
        pdf.set_font("Helvetica", "", fs - 0.5)
        for k, lines in enumerate(texts):
            x = x0 + label_w + k * col_w
            pdf.rect(x, y, col_w, h)
            for n, line in enumerate(lines):
                pdf.set_xy(x, y + (h - line_h * len(lines)) / 2 + n * line_h)
                pdf.cell(col_w, line_h, line, align="C")
        pdf.set_font_size(fs)

    plat = f"{plan.platform} " if plan.platform else ""
    for page in pages:
        _slide(pdf, f"{plat}Run-{plan.label} VCF QC")
        for y, (start, chunk, names, reasons, name_h, reason_h, _height) in page:
            pdf.set_font("Helvetica", "", fs)
            x0 = (PAGE_W - label_w - col_w * len(chunk)) / 2  # a short last block sits in the middle

            def row(label, texts, fill=None, bold=False, colors=None):
                nonlocal y
                _cell(pdf, x0, y, label_w, row_h, label, fill=fill, bold=True)
                for k, text in enumerate(texts):
                    _cell(pdf, x0 + label_w + k * col_w, y, col_w, row_h, text, fill=fill, bold=bold,
                          color=colors[k] if colors else (0, 0, 0))
                y += row_h

            row("Sample_ID (S_NO)", [f"{s['sample_id']} ({start + k})" for k, s in enumerate(chunk, 1)], fill=YELLOW, bold=True)
            wrapped_row(x0, y, name_h, "Sample_Name", names)
            y += name_h
            row("Genid", [s["gen_id"] for s in chunk])
            for head in values:
                row(head, [_vcf_value((plan.vcf.get(s["sample_id"]) or {}).get(head)) for s in chunk])
            states = [state(s["sample_id"]) for s in chunk]
            row(C.VCF_STATUS_HEAD, [_vcf_value(v) for v in states], fill=HEADER_GREEN, bold=True,
                colors=[(200, 30, 30) if _is_fail(v) else (0, 0, 0) for v in states])
            if reason_h:
                wrapped_row(x0, y, reason_h, "Reason for fail", reasons)


def _hs_pages(pdf, plan: Plan):
    sids = [s["sample_id"] for s in plan.samples if plan.hs.get(s["sample_id"])]
    if not sids or not plan.hs_metrics:
        _slide(pdf, "HS Metrics")
        pdf.set_font("Helvetica", "I", 11)
        pdf.set_xy(MARGIN, PAGE_H / 2)
        pdf.cell(PAGE_W - 2 * MARGIN, 8, "No HS metrics in the approved consolidated Excel for these samples.", align="C")
        return
    per_page = 10
    label_w = 52.0
    col_w = (PAGE_W - 2 * MARGIN - label_w) / per_page
    n_rows = len(plan.hs_metrics) + 8  # + the header rows, Status and the taller Reason row
    row_h = min(3.6, (BOTTOM - TOP) / n_rows)
    fs = min(6.0, row_h * 1.75)
    plat = f"{plan.platform} " if plan.platform else ""
    for start in range(0, len(sids), per_page):
        chunk = sids[start:start + per_page]
        _slide(pdf, "HS Metrics")
        pdf.set_font("Helvetica", "", fs)
        x0 = (PAGE_W - label_w - col_w * len(chunk)) / 2
        y = TOP - row_h
        _cell(pdf, x0, y, label_w, row_h, "BAIT_SET", fill=HEADER_GREEN, bold=True)
        _cell(pdf, x0 + label_w, y, col_w * len(chunk), row_h, f"HS_metrics_{plat}Run {plan.label}", fill=YELLOW, bold=True)
        y += row_h
        _cell(pdf, x0, y, label_w, row_h, "", fill=YELLOW)
        for k, sid in enumerate(chunk):
            _cell(pdf, x0 + label_w + k * col_w, y, col_w, row_h, sid, fill=YELLOW, bold=True)
        y += row_h
        for metric in plan.hs_metrics:
            hl = YELLOW if _name_key(metric) == "pcttargetbases0x" else None
            _cell(pdf, x0, y, label_w, row_h, metric, fill=hl, bold=True)
            for k, sid in enumerate(chunk):
                _cell(pdf, x0 + label_w + k * col_w, y, col_w, row_h, _fmt(plan.hs[sid].get(metric)), fill=hl)
            y += row_h
        _cell(pdf, x0, y, label_w, row_h, "Status", fill=HEADER_GREEN, bold=True)
        for k, sid in enumerate(chunk):
            st = plan.statuses.get("hs", {}).get(sid, "")
            _cell(pdf, x0 + label_w + k * col_w, y, col_w, row_h, st, fill=HEADER_GREEN, bold=True,
                  color=(200, 30, 30) if _is_fail(st) else (0, 0, 0))
        y += row_h
        reason_h = row_h * 5
        _cell(pdf, x0, y, label_w, reason_h, "Reason for fail", bold=True)
        pdf.set_font(style="")
        pdf.set_font_size(fs - 0.8)
        line_h = reason_h / 6
        for k, sid in enumerate(chunk):
            x = x0 + label_w + k * col_w
            pdf.rect(x, y, col_w, reason_h)
            passed = _is_pass(plan.statuses.get("hs", {}).get(sid))
            text = _t(plan.statuses.get("hs_reason", {}).get(sid, "")) or ("-" if passed else "")
            if not text:
                continue
            lines = pdf.multi_cell(col_w, line_h, text, dry_run=True, output="LINES")
            if len(lines) > 6:
                lines = lines[:5] + [lines[5] + ".."]
            for n, line in enumerate(lines):
                pdf.set_xy(x, y + n * line_h)
                pdf.cell(col_w, line_h, _fit_text(pdf, line, col_w + 1.2), align="C")
        pdf.set_font_size(fs)


def build_pdf(plan: Plan) -> bytes:
    pdf = _Deck(orientation="L", unit="mm", format=(PAGE_H, PAGE_W))
    pdf.set_auto_page_break(False)
    pdf.set_margins(MARGIN, MARGIN, MARGIN)
    pdf.alias_nb_pages()
    pdf.set_title(_t(title_of(plan)))

    pdf.add_page()
    pdf.set_font("Times", "B", 34)
    pdf.set_xy(MARGIN, 48)
    pdf.multi_cell(PAGE_W - 2 * MARGIN, 15, _t(f"{title_of(plan)}\n({date.today():%d.%m.%Y})"), align="C")

    _summary_pages(pdf, plan)
    _gender_pages(pdf, plan)
    _details_pages(pdf, plan)
    _heatmap_pages(pdf, plan, "before")
    _heatmap_pages(pdf, plan, "after")
    _quality_pages(pdf, plan)
    _fastp_pages(pdf, plan)
    _hs_pages(pdf, plan)
    _vcf_pages(pdf, plan)
    return bytes(pdf.output())


def file_name(plan: Plan) -> str:
    safe = re.sub(r"[^\w.\-]+", "_", title_of(plan)).replace("_-_", "_").strip("_")
    return f"{safe}_{date.today():%d.%m.%Y}.pdf"
