"""Automatic Consolidated QC PDF (workflow step 8-9).

Recreates the run's results deck that the Primary Team used to assemble by hand:

  1. Title
  2. Gender table ........................ Sample-Info sheet of the approved consolidated Excel
  3. FastQC status checks, Before fastp .. Before folder uploaded by the user, *_R1|R2_fastqc.zip
  4. FastQC status checks, After fastp ... After folder uploaded by the user, *_outfastp_R1|R2_fastqc.zip
  5. Before/After per-base quality ...... Images/per_base_quality.png of a few randomly picked samples
  6. Fastp comparison .................... Fastp sheet of the approved consolidated Excel
  7. HS Metrics .......................... HS-metrics sheet of the approved consolidated Excel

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

import openpyxl
from fpdf import FPDF

from . import consolidated as C
from . import validation
from .fastp_scripts import thresholds as FT
from .sheet_ingest import _cell_value, _find_sheet, _name_key, read_sample_metrics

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


UPLOADED = "@upload"  # folder spec: the files the user uploaded from their computer for this run


def staging_dir(run_number: str, side: str) -> Path:
    from .config import uploads_dir  # per-org uploads folder
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", run_number)
    return uploads_dir() / "_auto_pdf" / safe / ("after" if side == "after" else "before")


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
    platform: str = ""
    label: str = ""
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


def analyse(run_number: str, excel_path: str, seed: int | None = None,
            before: str | None = None, after: str | None = None) -> Plan:
    """Reads only the Before / After folders the user uploaded for this run. `before` /
    `after` are kept for API compatibility and must be "@upload" (or omitted)."""
    for v in (before, after):
        if v not in (None, UPLOADED):
            raise PdfError("Upload the Before and After fastp folders from your computer.")
    plan = Plan(run_number=run_number)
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
    plan.platform, plan.label = _platform_label(fastp_title, run_number)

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


def title_of(plan: Plan) -> str:
    plat = f" {plan.platform}" if plan.platform else ""
    return f"Run{plan.label}_Exome sample{plat} Results"


# --------------------------------------------------------------------------- PDF

PAGE_W, PAGE_H = 338.67, 190.5   # 16:9 slide, like the hand-made deck
MARGIN = 10.0
TOP = 26.0                        # below the slide title
BOTTOM = PAGE_H - 10.0


def _t(v) -> str:
    """Built-in fonts are Latin-1 only."""
    text = "" if v is None else str(v)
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


def _table(pdf, title, header_rows, rows, widths, font_size=7.0, row_h=4.4, row_fill=None, cell_color=None):
    """Paginated bordered table, centred. header_rows: list of [(text, span)] rows.
    row_fill(i, row) -> rgb | None; cell_color(i, j, row) -> rgb | None."""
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
                _cell(pdf, x, y, w, row_h, v, fill=fill, color=color)
                x += w
            y += row_h


def _gender_pages(pdf, plan: Plan):
    heads = ["S.No", "Sample_ID", "Sample_Name", "Description", "Gen_ID", "Gender_TRF", "Gender_IGV"]
    rows = [[i, s["sample_id"], s["sample_name"], s["description"], s["gen_id"], s["gender_trf"], s["gender_igv"]]
            for i, s in enumerate(plan.samples, 1)]

    def mismatch(i, j, row):  # same rule as the Checklist / validation
        if j in (5, 6) and C.gender_status(row[5], row[6]) == "Mismatch":
            return (200, 30, 30)
        return None

    _table(pdf, "Gender Table", [[(h, 1) for h in heads]], rows, [12, 42, 92, 38, 50, 26, 26], cell_color=mismatch)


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
    rows, failing = [], set()
    for i, s in enumerate(plan.samples, 1):
        fp = plan.fastp.get(s["sample_id"]) or {}
        b, a = fp.get("before") or {}, fp.get("after") or {}
        rows.append([i, s["sample_id"], s["sample_name"], s["gen_id"],
                     b.get("reads"), b.get("size"), b.get("q30"), b.get("total"),
                     a.get("reads"), a.get("size"), a.get("q30"), a.get("total")])
        try:
            res = FT.evaluate(cfg, a) if cfg and a and not _is_ntc(s["sample_id"], s.get("gen_id")) else None
        except Exception:
            res = None
        if res and res.get("pass") is False:
            failing.add(i - 1)
    plat = f"{plan.platform} " if plan.platform else ""
    header = [[(f"{plat}Run-{plan.label} FASTP comparison", 12)],
              [("", 4), ("BEFORE FASTP", 4), ("AFTER FASTP", 4)],
              [(h, 1) for h in ("S_NO", "Sample_ID", "Sample_Name", "Genid") +
               ("NUMBER OF READS", "SIZE OF READS", "Q30", "TOTAL DATA") * 2]]
    _table(pdf, f"RUN {plan.label} Exome FASTP Comparison", header, rows,
           [9, 33, 66, 36] + [24, 21, 22, 20] * 2, font_size=6.5, row_h=4.2,
           cell_color=lambda i, j, row: (200, 30, 30) if i in failing and j >= 8 else None)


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
    n_rows = len(plan.hs_metrics) + 1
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

    _gender_pages(pdf, plan)
    _heatmap_pages(pdf, plan, "before")
    _heatmap_pages(pdf, plan, "after")
    _quality_pages(pdf, plan)
    _fastp_pages(pdf, plan)
    _hs_pages(pdf, plan)
    return bytes(pdf.output())


def file_name(plan: Plan) -> str:
    safe = re.sub(r"[^\w.\-]+", "_", title_of(plan)).strip("_")
    return f"{safe}_{date.today():%d.%m.%Y}.pdf"
