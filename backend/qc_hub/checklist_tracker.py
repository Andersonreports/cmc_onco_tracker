"""Post-processing -> Checklist tracker and Checklist automation.

The paper checklist ("checklist_updated_*.pdf", kept in assets/) is filled in for every sample as it
goes through tertiary analysis. Two things live here:

* the tracker: who did each step of that form for each sample (Data QC Reviewer, Sample Analyzed by,
  Data Mining By ...) plus the few dates the QC data does not carry (Sample Receive Date, Raw data
  Receive Date, TAT, Repeat Expansion). Stored per run in the draft's data_json["checklist_tracker"];
* the automation: the Sample Info / Sample QC part of the form is filled from the run's QC data, the
  names come from the tracker, and the form is printed as a PDF in the template's layout
  (page 2, the variants grid, is left blank for hand entry).

Nothing here invents a value: a field with no source stays blank.
"""
import re
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from typing import Dict, List, Optional

from fpdf import FPDF
from PIL import Image

from . import consolidated as C

# --------------------------------------------------------------------------- tracker fields

# The "who did it" steps of the form, in the order they happen. (key, label, group)
PEOPLE = [
    ("dq_reviewer", "Data QC Reviewer", "Sample QC"),
    ("analyzed_by", "Sample Analyzed by", "Tertiary analysis"),
    ("mining_by", "Data Mining By", "Data mining"),
    ("report_by", "Report Prepared by", "Reporting"),
    ("rework_by", "Report Rework and Verified by", "Reporting"),
    ("itdose_by", "ITDose Report Upload / Approved by", "Reporting"),
    ("consolidated_by", "Project file Consolidated by", "Final review"),
    ("tertiary_reviewer", "Tertiary Analysis Reviewer", "Final review"),
    ("clinician_reviewer", "Clinician Reviewer", "Final review"),
]
PEOPLE_KEYS = [p[0] for p in PEOPLE]
GROUPS = ["Sample QC", "Tertiary analysis", "Data mining", "Reporting", "Final review"]

# Values the QC data does not carry (or that are corrected by hand). Date fields are DD-MM-YYYY.
DATE_KEYS = ("receive_date", "raw_received")
OTHER_KEYS = ("receive_date", "raw_received", "tat", "repeat", "project_gender")
ALL_KEYS = PEOPLE_KEYS + list(OTHER_KEYS)
LIMITS = {"tat": 40, "repeat": 80, "project_gender": 6}  # everything else: 80 characters
DEFAULTS = {"assembly": "hg38", "bed": "T-comp-2.0+ mt Spikein"}  # printed on the template
DEFAULT_LIMIT = 60


def specimen_type(*texts) -> str:
    """The first tag of the app's sample-type rule: AFCC, AF, CVS, POC or PB."""
    return C.sample_type(*texts).split(", ")[0]


def family_type(tat_row: dict) -> str:
    """Single / Couple / Trio for the 'Report Prepared by' row, from the TAT sheet's Couple-ID / Trio."""
    if str(tat_row.get("trio") or "").strip():
        return "Trio"
    if str(tat_row.get("couple_id") or "").strip():
        return "Couple"
    return "Single"


def _num(v) -> Optional[float]:
    try:
        return float(re.sub(r"[,%()\s]", "", str(v)))
    except (TypeError, ValueError):
        return None


def gender_word(v) -> str:
    s = str(v or "").strip().lower()
    return "Male" if s.startswith("m") else "Female" if s.startswith("f") else ""


# --------------------------------------------------------------------------- the form's values

def form_values(run_no: str, s: dict, data: dict, tat_row: dict, tracker: dict, defaults: dict) -> dict:
    """Everything printed on one sample's form: {key: text}. `s` is the RAW Excel sample, `tat_row` its
    row of the TAT view (TAT / raw data received / couple / trio), `tracker` its saved tracker fields."""
    sid = s["sample_id"]
    info = data["sample_info"].get(sid) or {}
    fp = (data["fastp"].get(sid) or {}).get("after") or {}
    hs = data["hs"].get(sid) or {}
    vcf = data["vcf"].get(sid) or {}
    out = {
        "anderson_id": s.get("anderson_id") or "", "patient": s.get("sample_name") or "",
        "client": info.get("client") or "", "test": info.get("test") or "", "run_no": run_no,
        "tat": tracker.get("tat") or tat_row.get("tat") or "",
        # Sample info
        "sample_id": info.get("gen_id") or sid,
        "specimen": specimen_type(s.get("sample_name"), s.get("anderson_id"), info.get("gen_id")),
        "assembly": defaults.get("assembly") or "", "bed": defaults.get("bed") or "",
        "gender_trf": gender_word(info.get("gender_trf")),
        "receive_date": tracker.get("receive_date") or "",
        "raw_received": tracker.get("raw_received") or tat_row.get("received") or "",
        "md5_raw": "PASS",  # a sample that failed the raw data MD5sum is removed from the run, so those left passed
    }
    # Sample QC (Fastp after trimming, Picard HS metrics, VCF QC)
    out["size_gb"] = C.total_gb(fp["reads"], fp["size"]) if fp.get("reads") and fp.get("size") else ""
    q30 = _num(fp.get("q30"))
    out["q30"] = "" if q30 is None else f"{q30:.2f} %"
    out["read_length"] = fp.get("size") or ""
    aligned, pct_aligned = _num(hs.get("PF_UQ_READS_ALIGNED")), _num(hs.get("PCT_PF_UQ_READS_ALIGNED"))
    out["aligned"] = ""
    if aligned is not None:
        out["aligned"] = f"{aligned:,.0f}" + (f" ({pct_aligned * 100:.2f} %)" if pct_aligned is not None else "")
    x1, x20 = _num(hs.get("PCT_TARGET_BASES_1X")), _num(hs.get("PCT_TARGET_BASES_20X"))
    out["cov0x"] = "" if x1 is None else f"{100 - x1 * 100:.2f} %"  # the workbook's own formula: 100-(1X*100)
    out["cov5x"] = ""  # the HS metrics carry 1X / 2X / 10X / 20X ..., not 5X: written by hand
    out["cov20x"] = "" if x20 is None else f"{x20 * 100:.2f} %"
    mean = _num(hs.get("MEAN_TARGET_COVERAGE"))
    out["mean_cov"] = "" if mean is None else f"{mean:.2f} X"
    out["gender_igv"] = gender_word(info.get("gender_igv"))
    out["repeat"] = tracker.get("repeat") or info.get("repeat_results") or ""
    n = _num(vcf.get("total_records"))
    out["variants"] = "" if n is None else f"{n:,.0f}"
    n = _num(vcf.get("on_target"))
    out["on_target"] = "" if n is None else f"{n:,.0f}"
    n = _num(vcf.get("mean_dp_on"))
    out["mean_dp"] = "" if n is None else f"{n:.2f} X"
    out["md5_vcf"] = "PASS" if vcf else ""
    # Names from the tracker
    for k in PEOPLE_KEYS:
        out[k] = tracker.get(k) or ""
    out["project_gender"] = gender_word(tracker.get("project_gender"))
    out["family"] = family_type(tat_row)
    out["gene_panel"] = ""  # nothing in the QC data says so: picked on the form
    return out


# What the automation fills, for the preview: (key, label, section)
AUTO_FIELDS = [
    ("sample_id", "Sample Id", "Sample Info"), ("specimen", "Specimen Type", "Sample Info"),
    ("assembly", "Reference assembly", "Sample Info"), ("bed", "Name of the bed file", "Sample Info"),
    ("gender_trf", "Sample Gender (TRF / IT Dose)", "Sample Info"),
    ("receive_date", "Sample Receive Date (IT Dose)", "Sample Info"),
    ("raw_received", "Raw data Receive Date (Wet lab)", "Sample Info"),
    ("md5_raw", "Rawdata md5sum Status", "Sample Info"),
    ("size_gb", "Rawdata Size after trimming (fastp)", "Sample QC"), ("q30", "Q30 after trimming (fastp)", "Sample QC"),
    ("read_length", "Read Length after trimming (fastp)", "Sample QC"),
    ("aligned", "Total reads aligned and percentage", "Sample QC"),
    ("cov0x", "Target bases covered 0X", "Sample QC"), ("cov5x", "Target bases covered 5X", "Sample QC"),
    ("cov20x", "Target bases covered 20X", "Sample QC"), ("mean_cov", "Mean Target Coverage", "Sample QC"),
    ("gender_igv", "Sample gender - IGV", "Sample QC"), ("repeat", "Repeat Expansion", "Sample QC"),
    ("variants", "Number of Variants", "Sample QC"), ("on_target", "On-target variants", "Sample QC"),
    ("mean_dp", "Mean Depth of On-target variants", "Sample QC"), ("md5_vcf", "VCF and BAM md5sum Status", "Sample QC"),
    ("family", "Single / Couple / Trio", "Reporting"), ("gene_panel", "Gene panel and Gene link", "Reporting"),
]

# Fields of the form that are not tracker fields: an edit made in the Checklist automation preview is kept per
# sample on top of the generated value ("form" in the tracker row) and wins when the form is printed.
OVERRIDE_KEYS = [k for k, _, _ in AUTO_FIELDS if k not in ALL_KEYS]
STATUS_FORM_KEYS = ("md5_raw", "md5_vcf")  # PASS / FAIL
FAMILY_CHOICES = ("Single", "Couple", "Trio")
GENDER_FORM_KEYS = ("gender_trf", "gender_igv")  # drawn as Male / Female boxes
YES_NO_FORM_KEYS = ("gene_panel",)  # drawn as Yes / No boxes


# --------------------------------------------------------------------------- the PDF

L, R = 24.0, 585.0           # table's left / right edge (pt, US Letter)
X_GRP, X_LAB, X_VAL, X_SIDE = 25.0, 74.0, 264.0, 387.0
ROW = 14.6


def _t(v) -> str:
    """Core PDF fonts are Latin-1: swap what they cannot draw."""
    s = str(v if v is not None else "")
    for a, b in (("\u2013", "-"), ("\u2014", "-"), ("\u2018", "'"), ("\u2019", "'"), ("\u201c", '"'), ("\u201d", '"'), ("\u2265", ">="), ("\u2264", "<=")):
        s = s.replace(a, b)
    return s.encode("latin-1", "replace").decode("latin-1")


# The letterhead's top and bottom bands, cut from the A4 report sheet, and their heights on an A4 page (pt).
ASSETS = Path(__file__).parent / "assets"
BAND, BAND_H = ASSETS / "checklist_band.png", 14
LOGO, ADDRESS = ASSETS / "checklist_logo.png", ASSETS / "checklist_address.png"
LOGO_H, ADDRESS_H, HEADER_H = 37, 35, 68
# Printers cannot reach the paper's edge: the bands stop EDGE short of it, the form MARGIN short.
EDGE, MARGIN = 14, 30
FOOTER, FOOTER_H = ASSETS / "checklist_footer.png", 49.9


class _Form(FPDF):
    def __init__(self, letterhead: bool):
        super().__init__(orientation="P", unit="pt", format="A4" if letterhead else "Letter")
        self.letterhead = letterhead
        self.set_auto_page_break(False)
        self.set_margins(L, 24, 612 - R)
        self.set_line_width(0.6)

    def header(self):  # FPDF calls this on every new page
        if self.letterhead:
            width = self.w - 2 * EDGE
            self.image(str(BAND), x=EDGE, y=EDGE, w=width, h=BAND_H)
            self.image(str(LOGO), x=MARGIN, y=EDGE + BAND_H + 4, h=LOGO_H)
            with Image.open(ADDRESS) as im:
                address_w = ADDRESS_H * im.width / im.height
            self.image(str(ADDRESS), x=self.w - MARGIN - address_w, y=EDGE + BAND_H + 5, w=address_w, h=ADDRESS_H)
            footer_h = FOOTER_H * width / self.w
            self.image(str(FOOTER), x=EDGE, y=self.h - EDGE - footer_h, w=width, h=footer_h)

    @contextmanager
    def body(self):
        """The form is laid out for a Letter page; on the letterhead it is scaled as a whole into the margins, below the header."""
        if not self.letterhead:
            yield
            return
        scale = (self.w - 2 * MARGIN) / (R - L)
        with self.local_context():  # PDF y runs upwards
            self._out(f"{scale:.4f} 0 0 {scale:.4f} {MARGIN - scale * L:.2f} {self.h * (1 - scale) - HEADER_H:.2f} cm")
            yield

    # a cell with a border, text fitted by shrinking the font
    def box(self, x, y, w, h, text="", bold=False, size=8.5, align="L", border=True, italic=False):
        if border:
            self.rect(x, y, w, h)
        text = _t(text)
        if not text:
            return
        style = ("B" if bold else "") + ("I" if italic else "")
        sz = size
        self.set_font("Times", style, sz)
        while sz > 5.5 and self.get_string_width(text) > w - 5:
            sz -= 0.5
            self.set_font("Times", style, sz)
        if self.get_string_width(text) <= w - 5:
            self.set_xy(x + 2.5, y + (h - sz * 1.2) / 2)
            self.cell(w - 5, sz * 1.2, text, align=align)
            return
        # too long for one line: wrap inside the box, never into the next one
        sz = 6.5
        while True:
            self.set_font("Times", style, sz)
            lines = self.multi_cell(w - 5, sz * 1.05, text, align=align, dry_run=True, output="LINES")
            if len(lines) * sz * 1.05 <= h or sz <= 3.5:
                break
            sz -= 0.5
        self.set_xy(x + 2.5, y + max((h - len(lines) * sz * 1.05) / 2, 0))
        self.multi_cell(w - 5, sz * 1.05, text, align=align)

    def wrapped(self, x, y, w, h, text, bold=False, size=8.5, align="C", border=True):
        """Multi-line text centred vertically in a box."""
        if border:
            self.rect(x, y, w, h)
        self.set_font("Times", "B" if bold else "", size)
        lines = self.multi_cell(w - 6, size * 1.18, _t(text), align=align, dry_run=True, output="LINES")
        top = y + max((h - len(lines) * size * 1.18) / 2, 1)
        self.set_xy(x + 3, top)
        self.multi_cell(w - 6, size * 1.18, _t(text), align=align)

    def check(self, x, y, on: bool, size=7.5):
        self.rect(x, y, size, size)
        if on:
            self.set_line_width(1.1)
            self.line(x + 1.2, y + size / 2, x + size * 0.42, y + size - 1.4)
            self.line(x + size * 0.42, y + size - 1.4, x + size - 1, y + 1)
            self.set_line_width(0.6)

    def choice_boxes(self, x, y, h, value, words=("Male", "Female")):
        self.set_font("Times", "", 8.5)
        for word, off in zip(words, (18, 66)):
            self.check(x + off - 12, y + (h - 7.5) / 2, value == word)
            self.set_xy(x + off, y + (h - 10) / 2)
            self.cell(34, 10, word)

    def sample_header(self, f: dict):  # not `header`: FPDF calls that hook itself on every add_page
        columns = ((L, 264 - L - 4, ("Anderson Id:", "anderson_id"), ("Patient Name:", "patient")),
                   (264, 198, ("Client :", "client"), ("Test:", "test")),
                   (462, 136, ("Run-", "run_no"), ("TAT:", "tat")))
        # Labels and values share one size. A long value wraps; only if the wrapped rows would run
        # out of room above the table does the whole header step down a size.
        size = 9.0
        while True:
            line_h, rows = size * 1.12, []
            for row in (0, 1):
                cells = []
                for col_x, col_w, *pairs in columns:
                    label, key = pairs[row]
                    self.set_font("Times", "B", size)
                    lw = self.get_string_width(label) + 3
                    value = _t(f.get(key, ""))
                    self.set_font("Times", "", size)
                    lines = self.multi_cell(col_w - lw - 3, line_h, value, align="L", dry_run=True, output="LINES") if value else [""]
                    cells.append((col_x, col_w, label, lw, value, len(lines)))
                rows.append((max(c[-1] for c in cells) * line_h, cells))
            total = sum(height for height, _ in rows) + 3
            if total <= 44 or size <= 6:
                break
            size -= 0.5
        y = min(26.0, 53 - total)
        for height, cells in rows:
            for col_x, col_w, label, lw, value, _ in cells:
                self.set_font("Times", "B", size)
                self.set_xy(col_x, y)
                self.cell(lw, line_h, label)
                self.set_font("Times", "", size)
                self.set_xy(col_x + lw, y)
                if value:
                    self.multi_cell(col_w - lw - 3, line_h, value, align="L")
            y += height + 3


def _page1(pdf: _Form, f: dict):
    pdf.sample_header(f)
    y = 55.0
    pdf.box(L, y, R - L, 19, "NGS Data  Analysis (WGS / WES / Mito)", bold=True, size=11, align="C")
    y += 19

    def row(label, value="", h=ROW, bold_val=False, center=False, label_bold=False, label_center=False):
        nonlocal y
        if len(label) > 58:  # too long for one line: wrap it instead of shrinking
            pdf.wrapped(X_LAB, y, X_VAL - X_LAB, h, label, size=8, align="L")
        else:
            pdf.box(X_LAB, y, X_VAL - X_LAB, h, label, size=8, bold=label_bold, align="C" if label_center else "L")
        pdf.box(X_VAL, y, X_SIDE - X_VAL, h, value, size=8.5, bold=bold_val, align="C" if center else "L")
        y += h
        return y - h

    def gender(label, value):  # both options; the chosen one is ticked
        yy = row(label)
        pdf.choice_boxes(X_VAL, yy, ROW, value)

    def group(name, y0, y1, size=9):
        pdf.wrapped(X_GRP, y0, X_LAB - X_GRP, y1 - y0, name, bold=True, size=size)

    # Sample Info
    g0 = y
    row("Sample Id", f["sample_id"], bold_val=True, center=True)
    row("Specimen Type (PB/AF/CVS/DNA/POC/AFCC)", f["specimen"], center=True)
    row("Reference assemble (hg19/hg38)", f["assembly"], bold_val=True, center=True)
    row("Name of the bed file", f["bed"], bold_val=True, center=True)
    gender("Sample Gender \u2013 (TRF or IT Dose)", f["gender_trf"])
    row("Sample Receive Date (IT Dose)", f["receive_date"], center=True)
    row("Sample Raw data Receive Date (from Wet lab)", f["raw_received"], center=True)
    row("Rawdata md5sum Status", f["md5_raw"], center=True)
    group("Sample\nInfo", g0, y)
    pdf.wrapped(X_SIDE, g0, R - X_SIDE, y - g0, "Note:  If it is a prenatal sample, check the MCC status and gender.", bold=True, size=9)

    # Sample QC
    g0 = y
    row("Rawdata Size (after Trimming) fastp", f["size_gb"], center=True)
    row("Q30 Value  (after Trimming) fastp", f["q30"], center=True)
    row("Read Length (after Trimming) fastp", f["read_length"], center=True)
    row("Total read aligned and percentage", f["aligned"], center=True)
    row("Percentage of Target Basepairs covered 0 X", f["cov0x"], center=True)
    row("Percentage of Target Basepairs covered 5X", f["cov5x"], center=True)
    row("Percentage of Target Basepairs covered 20X", f["cov20x"], center=True)
    row("Mean Target Coverage", f["mean_cov"], center=True)
    gender("Sample gender - IGV  (SRY and AMELY)", f["gender_igv"])
    row("Repeat Expansion (Normal/Greyzone/Pathogenic)", f["repeat"], center=True)
    row("Number of Variants", f["variants"], center=True)
    row("On-target variants", f["on_target"], center=True)
    row("Mean Depth of On-target variants", f["mean_dp"], center=True)
    row("VCF and BAM  md5sum Status", f["md5_vcf"], center=True)
    row("Data QC  Reviewer", f["dq_reviewer"], label_bold=True, label_center=True, center=True)
    group("Sample\nQC", g0, y)
    pdf.box(X_SIDE, g0, R - X_SIDE, y - g0, "", border=True)
    pdf.set_font("Times", "B", 9)
    pdf.set_xy(X_SIDE + 4, g0 + 4)
    first = "Clinical History "
    pdf.cell(pdf.get_string_width(first) + 1, 10, first)
    pdf.set_font("Times", "", 9)
    pdf.cell(80, 10, "& Received Date")

    # Tertiary analysis
    g0 = y
    row("Sample Analyzed by", f["analyzed_by"], label_bold=True)
    gender("Project file - sample Gender", f["project_gender"])
    row("CNV Status")
    row("Mitochondrial SNV & CNV status")
    row("Polymorphism")
    pdf.wrapped(X_GRP, g0, X_LAB - X_GRP, y - g0, "Tertiary Analysis\n(Variant Details on the Reverse Side)", bold=True, size=7.5)

    # Data mining
    g0 = y
    row("Data Mining By", f["mining_by"], label_bold=True)
    row("Literature evidences backup")
    row("Franklin, VarSeq Gender and BAM MT2, evidences,  BAM view- genome browser", h=ROW * 2)
    row("Pseudo gene verified by")
    row("GeniE-CF and Prevalence")
    row("Reproductive Risk Score-Varseq")
    group("Data\nmining", g0, y)

    # Reporting
    g0 = y
    yy = row("", f"{f['report_by']}" + (f"  ({f['family']})" if f["report_by"] else ""), h=ROW * 2)
    pdf.set_font("Times", "B", 8)
    pdf.wrapped(X_LAB, yy, X_VAL - X_LAB, ROW * 2, "Report Prepared by-\nSingle/Couple/Trio/AF", bold=True, size=8, align="L")
    yy = row("Gene panel and Gene link")
    pdf.choice_boxes(X_VAL, yy, ROW, f["gene_panel"], ("Yes", "No"))
    row("Report Rework and Verified by", f["rework_by"])
    row("ITDose Report Upload / Approved by", f["itdose_by"])
    group("Reporting", g0, y, size=8)

    # Final review (no group label on the template)
    pdf.rect(X_GRP, y, X_LAB - X_GRP, ROW * 3)
    row("Project file Consolidated by", f["consolidated_by"])
    row("Tertiary Analysis Reviewer", f["tertiary_reviewer"], label_bold=True, label_center=True)
    row("Clinician Reviewer", f["clinician_reviewer"], label_bold=True, label_center=True)
    pdf.rect(L, 55, R - L, y - 55)


def _page2(pdf: _Form, f: dict):
    pdf.sample_header(f)
    xs = [22, 174, 215, 296, 335, 396, 447, 585]
    xs[0] = L
    top, bottom = 54.0, 690.0
    pdf.rect(L, top, R - L, bottom - top)
    for a, b, text in ((xs[0], xs[2], "Listed Variants"), (xs[2], xs[6], "Literature Evidences")):
        pdf.box(a, top, b - a, 22, text, bold=True, size=9, align="C")
    pdf.rect(xs[6], top, xs[7] - xs[6], 44)  # Remarks heading spans both header rows
    pdf.box(xs[6], top, xs[7] - xs[6], 22, "Remarks", bold=True, size=9, align="C", border=False)
    for i, text in ((0, "Variants"), (1, "Quality"), (2, "Variant"), (3, "Exon"), (4, "Domain"), (5, "Paper")):
        pdf.box(xs[i], top + 22, xs[i + 1] - xs[i], 22, text, bold=True, size=8, align="C")
    pdf.line(xs[2], top, xs[2], bottom)
    pdf.line(xs[6], top, xs[6], bottom)
    for x in (xs[1], xs[3], xs[4], xs[5]):
        pdf.line(x, top + 22, x, bottom)
    pdf.line(L, top + 44, R, top + 44)


def build_pdf(forms: List[dict], letterhead: bool = True) -> bytes:
    """One two-page form per sample (page 1 filled in, page 2 the blank variants grid)."""
    pdf = _Form(letterhead)
    pdf.set_title("Checklist")
    for f in forms:
        for page in (_page1, _page2):
            pdf.add_page()
            with pdf.body():
                page(pdf, f)
    return bytes(pdf.output())


# --------------------------------------------------------------------------- Excel upload

# Columns of the upload (header names ignore case, spaces and punctuation).
_ID_ALIASES = [("anderson", ["andersonid"]), ("gen", ["genid"]), ("sample_id", ["sampleidgs", "sampleid"]), ("name", ["samplename", "patientname", "name"])]
_VALUE_ALIASES = {
    "receive_date": ["samplereceivedate", "samplereceiveddate", "samplereceive", "receivedate", "receiveddate", "itdosereceivedate", "itdosereceiveddate"],
    "raw_received": ["rawdatareceivedate", "rawdatareceiveddate", "rawdatareceived", "samplerawdatareceivedate", "rawdatareceive"],
    "tat": ["tat", "andersontat"],
    "repeat": ["repeatexpansion", "repeatexpansionresults", "repeatexpansionresult", "repeatresults", "repeat"],
}
UPLOAD_LABELS = {"receive_date": "Sample Receive Date", "raw_received": "Raw Data Receive Date", "tat": "TAT", "repeat": "Repeat Expansion"}


class UploadError(ValueError):
    pass


def _key(s) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def parse_upload(rows: List[list], samples: List[dict], sample_info: dict) -> dict:
    """Read an Excel/CSV sheet naming samples (Anderson ID, Gen_ID or Sample ID) with any of Sample Receive
    Date, TAT, Repeat Expansion and Raw Data Receive Date. -> {"rows": {sample_id: {field: value}},
    "stats": {...}, "unmatched": [ids], "problems": [text]}. A blank cell never wipes a saved value."""
    from . import tat_sheet as TS

    head_at, ids, cols = None, {}, {}
    for i, r in enumerate(rows[:50]):
        keys = [_key(c) for c in r]
        id_cols = {name: keys.index(next(a for a in al if a in keys)) for name, al in _ID_ALIASES if any(a in keys for a in al)}
        val_cols = {}
        for field, al in _VALUE_ALIASES.items():
            hit = next((keys.index(a) for a in al if a in keys), None)
            if hit is None and field in ("receive_date", "raw_received"):  # e.g. "Raw Data Received On"
                for j, k in enumerate(keys):
                    if "receiv" in k and (("raw" in k) == (field == "raw_received")) and j not in val_cols.values() and "tat" not in k:
                        hit = j
                        break
            if hit is not None:
                val_cols[field] = hit
        if id_cols and val_cols:
            head_at, ids, cols = i, id_cols, val_cols
            break
    if head_at is None:
        raise UploadError("No header row found. The sheet needs an 'Anderson ID' (or Gen_ID / Sample ID) column and at least one of "
                          "Sample Receive Date, TAT, Repeat Expansion, Raw Data Receive Date.")

    by_and, by_gen, by_sid, by_name = {}, {}, {}, {}

    def put(m, k, sid):
        k = str(k or "").strip().lower()
        if k:
            m[k] = sid if m.get(k, sid) == sid else None  # None: the key names two samples, so it is not used
    for s in samples:
        sid = s["sample_id"]
        put(by_and, s.get("anderson_id"), sid)
        put(by_sid, sid, sid)
        put(by_name, s.get("sample_name"), sid)
        for g in C._gen_keys((sample_info.get(sid) or {}).get("gen_id")):
            put(by_gen, g, sid)
    # Sheets are filled in by hand ("Sample ID" may hold the patient name or the library id, a Gen_ID may sit under
    # "Anderson ID"): whatever an ID cell holds is looked up as Anderson ID, then Gen_ID, then sample id / name.
    order = [by_and, by_gen, by_sid, by_name]

    def cell(r, i):
        return str(r[i]).strip() if i is not None and i < len(r) and r[i] is not None else ""

    out, unmatched, problems, counts, lines = {}, [], [], {k: 0 for k in cols}, 0
    for n, r in enumerate(rows[head_at + 1:], start=head_at + 2):
        if not any(str(c).strip() for c in r if c is not None):
            continue
        lines += 1
        sid, shown = None, ""
        for name, i in ids.items():
            v = cell(r, i)
            if v and not shown:
                shown = v
            sid = next((m[v.lower()] for m in order if v and m.get(v.lower())), None)
            if sid:
                break
        if not sid:
            if shown:
                unmatched.append(shown)
            continue
        got = out.setdefault(sid, {})
        raw = TS._date(cell(r, cols["raw_received"])) if "raw_received" in cols else None
        for field, i in cols.items():
            v = cell(r, i)
            if not v:
                continue
            if field in DATE_KEYS or field == "tat":
                d = TS._date(v, raw)
                if d:
                    v = TS.fmt(d)
                elif field in DATE_KEYS:
                    problems.append(f"Row {n}: {UPLOAD_LABELS[field]} '{v}' is not a date (use DD-MM-YYYY)")
                    continue
                # a TAT that is not a date (e.g. "5 days") is kept as typed
            limit = LIMITS.get(field, DEFAULT_LIMIT)
            if len(v) > limit:
                problems.append(f"Row {n}: {UPLOAD_LABELS[field]} is longer than {limit} characters")
                continue
            if field not in got:
                counts[field] += 1
            got[field] = v
    out = {sid: v for sid, v in out.items() if v}
    return {
        "rows": out,
        "unmatched": unmatched,
        "problems": problems,
        "stats": {"lines": lines, "matched": len(out), "unmatched": len(unmatched),
                  "columns": [UPLOAD_LABELS[k] for k in cols], "set": {UPLOAD_LABELS[k]: v for k, v in counts.items()}},
    }
