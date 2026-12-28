"""Post-processing → TAT sheet: read the Genome analyst project's TAT helper export and keep the
rows of one run's samples.

The helper file (TSV / CSV / Excel) has the columns ANDERSON ID, CATEGORY, RAW DATA RECEIVED and
ANDERSON TAT, for samples of many runs. It is a hand-kept sheet, so the reader is forgiving:
- the header row may repeat further down (sections pasted under each other) and some rows are free
  text or have no ID: those are skipped;
- dates come as 16-05-2026 (day first), 3/24/2026 (month first, Google Sheets) and 17/06/2026 (day
  first again). Dashes are day first; for slashes a part over 12 decides, else the RAW DATA RECEIVED
  date does (a TAT falls on or after it, within a few months), else zero-padded = day first;
- an ID listed more than once: the last non-empty TAT wins and the sample is flagged.
TAT dates are given back as DD-MM-YYYY, the format of the TAT sheet.
"""
import csv
import io
import re
from datetime import date, datetime, timedelta
from typing import Optional

COLUMNS = ["Run_No", "Sample_Name", "Anderson ID", "Gen_ID", "Test", "Client", "RAW DATA RECEIVED", "TAT", "Remarks", "Couple-ID", "Trio"]
KEYS = ["run_no", "sample_name", "anderson_id", "gen_id", "test", "client", "received", "tat", "remarks", "couple_id", "trio"]
WIDTHS = [18.5, 41.5, 20, 24, 50, 60, 20, 13, 24, 16, 16]


class TatFileError(ValueError):
    pass


def _key(s) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def _rows(data: bytes, filename: str) -> list[list[str]]:
    name = (filename or "").lower()
    if name.endswith((".xlsx", ".xlsm")):
        import openpyxl
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        out = []
        for row in wb.worksheets[0].iter_rows(values_only=True):
            out.append(["" if v is None else (v.strftime("%d-%m-%Y") if hasattr(v, "strftime") else str(v)) for v in row])
        return out
    text = data.decode("utf-8-sig", errors="replace")
    delim = "\t" if name.endswith((".tsv", ".txt")) or text.count("\t") > text.count(",") else ","
    return list(csv.reader(io.StringIO(text, newline=""), delimiter=delim))


def _date(s: str, after: Optional[date] = None) -> Optional[date]:
    """A date from the helper file; `after` (RAW DATA RECEIVED) settles 3/4/2026-style ambiguity."""
    s = str(s or "").strip()
    s = re.sub(r"[T\s]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*([AaPp][Mm])?$", "", s)  # drop a time part
    for f in ("%d-%b-%Y", "%d %b %Y", "%d-%B-%Y", "%d %B %Y", "%b %d, %Y", "%B %d, %Y", "%Y/%m/%d", "%d-%b-%y"):
        try:
            return datetime.strptime(s, f).date()
        except ValueError:
            pass
    m = re.fullmatch(r"(\d{1,2})([-/.])(\d{1,2})\2(\d{4})", s)
    if not m:
        m2 = re.fullmatch(r"(\d{4})-(\d{1,2})-(\d{1,2})", s)  # ISO, e.g. from Excel
        if m2:
            try:
                return date(int(m2[1]), int(m2[2]), int(m2[3]))
            except ValueError:
                return None
        return None
    a, sep, b, y = int(m[1]), m[2], int(m[3]), int(m[4])

    def mk(d, mo):
        try:
            return date(y, mo, d)
        except ValueError:
            return None
    day_first, month_first = mk(a, b), mk(b, a)
    if sep != "/":
        return day_first
    if not day_first or not month_first or day_first == month_first:
        return day_first or month_first
    if after:
        fits = [x for x in (month_first, day_first) if after <= x <= after + timedelta(days=150)]
        if len(fits) == 1:
            return fits[0]
    padded = len(m[1]) == 2 and len(m[3]) == 2
    return day_first if padded else month_first


def fmt(d: Optional[date]) -> str:
    return d.strftime("%d-%m-%Y") if d else ""


def parse(data: bytes, filename: str, wanted_ids: set[str]) -> dict:
    """-> {"rows": {ANDERSON ID: {category, tat, tat_raw, conflict: [other TATs]}},
           "stats": {lines, samples_in_file, matched, other_runs, skipped, conflicts}}
    Only the IDs in `wanted_ids` (the run's samples, upper-case) are kept: the file mixes runs."""
    rows = _rows(data, filename)
    head_at, col = None, {}
    for i, r in enumerate(rows[:50]):
        keys = [_key(c) for c in r]
        if "andersonid" in keys:
            head_at = i
            col = {k: keys.index(k) for k in ("andersonid", "category", "rawdatareceived", "andersontat") if k in keys}
            if "rawdatareceived" not in col:  # e.g. "RAW DATA RECEIVED DATE", "Received_Date"
                for j, k in enumerate(keys):
                    if "received" in k:
                        col["rawdatareceived"] = j
                        break
            break
    if head_at is None or "andersontat" not in col:
        raise TatFileError("No 'ANDERSON ID' and 'ANDERSON TAT' columns were found in this file.")

    def cell(r, k):
        i = col.get(k)
        return str(r[i]).strip() if i is not None and i < len(r) and r[i] is not None else ""

    found, seen, skipped, lines = {}, set(), 0, 0
    for r in rows[head_at + 1:]:
        aid = cell(r, "andersonid").upper()
        if not aid or _key(aid) == "andersonid" or not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{4,}", aid):
            skipped += 1 if any(str(c).strip() for c in r) else 0
            continue
        lines += 1
        seen.add(aid)
        if aid not in wanted_ids:
            continue
        received = _date(cell(r, "rawdatareceived"))
        tat_raw = cell(r, "andersontat")
        tat = _date(tat_raw, received)
        prev = found.get(aid)
        entry = {"category": cell(r, "category"), "tat": fmt(tat), "tat_raw": tat_raw,
                 "received": fmt(received), "conflict": []}
        if prev:
            others = sorted({x for x in prev["conflict"] + [prev["tat"]] if x})
            if not entry["tat"]:  # an empty repeat never wipes a TAT out
                entry = {**prev, "conflict": prev["conflict"]}
            entry["conflict"] = [x for x in others if x and x != entry["tat"]]
            if not entry["received"]:  # an empty repeat never wipes the received date out either
                entry["received"] = prev.get("received", "")
        found[aid] = entry
    return {
        "rows": found,
        "stats": {
            "lines": lines, "samples_in_file": len(seen), "matched": len(found),
            "other_runs": len(seen - wanted_ids), "skipped": skipped,
            "conflicts": sum(1 for v in found.values() if v["conflict"]),
        },
    }


def own_run_label(label: Optional[str], run_number: str) -> str:
    """The run's label ('145A' of 'Run-145A'). The run number wins over the heading typed in the RAW Excel,
    which is often left over from the previous run; the heading is only used when the number has no label."""
    m = re.fullmatch(r"\s*run[-_ ]*([A-Za-z0-9]+)\s*", run_number or "", re.I)
    if not m or (label or "").strip().lower() == m.group(1).lower():
        return (label or run_number or "").strip()
    return m.group(1)


def default_run_no(platform: Optional[str], label: Optional[str], run_number: str) -> str:
    """'SURFSeq - RUN -143B', the Run_No of the TAT sheet, from the RAW Excel's platform and run label."""
    plat = (platform or "").strip()
    plat = {"surfseq": "SURFSeq"}.get(plat.lower(), plat)
    lab = own_run_label(label, run_number)
    return f"{plat} - RUN -{lab}" if plat else f"RUN -{lab}"


def workbook(rows: list[list], cols: Optional[list[int]] = None) -> bytes:
    """The TAT sheet as Excel, laid out like the team's sheet: Arial, thin borders, centred, bold header."""
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    thin = Side(style="thin")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    centre = Alignment(horizontal="center", vertical="bottom")
    white = PatternFill("solid", fgColor="FFFFFF")
    cols = list(range(len(COLUMNS))) if cols is None else cols  # indices of the columns to write, in order
    rows = [[v[i] for i in cols] for v in [COLUMNS] + rows]
    widths = [WIDTHS[i] for i in cols]
    for r, values in enumerate(rows, 1):
        for c, v in enumerate(values, 1):
            cell = ws.cell(r, c, v if v not in ("", None) else None)
            cell.font = Font(name="Arial", bold=(r == 1), color="1F1F1F" if r == 1 else "000000")
            cell.alignment, cell.border, cell.fill = centre, border, white
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[openpyxl.utils.get_column_letter(i)].width = w
    ws.freeze_panes = "A2"
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
