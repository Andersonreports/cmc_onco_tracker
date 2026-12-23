"""The Checklist sheet as a printable landscape PDF (A3, so every column stays readable on paper)."""
import io
import re
from datetime import date, datetime

import openpyxl
from fpdf import FPDF

from .run_pdf import _cell, _fmt, _t

PAGE_W, PAGE_H, MARGIN, TOP = 420.0, 297.0, 8.0, 22.0
ROW_H, FONT = 5.2, 6.5
HEAD_FILL, ZEBRA, FAIL_RGB, PASS_RGB = (255, 255, 0), (244, 247, 251), (200, 30, 30), (20, 120, 50)


class _Page(FPDF):
    def footer(self):
        self.set_y(-7)
        self.set_font("Helvetica", "", 7)
        self.set_text_color(140, 140, 140)
        self.cell(0, 4, f"{self.page_no()} / {{nb}}", align="R")
        self.set_text_color(0, 0, 0)


def _show(v) -> str:
    if isinstance(v, (datetime, date)):
        return f"{v:%d/%m/%Y}"
    text = _fmt(v)
    return text if not re.match(r"^\d{4}-\d{2}-\d{2}", text) else f"{text[8:10]}/{text[5:7]}/{text[:4]}"


def build(xlsx: bytes, title: str, which: str = "all") -> bytes:
    """`which`: all rows, or only the samples whose Status is PASS ("passed") / FAIL ("failed")."""
    ws = openpyxl.load_workbook(io.BytesIO(xlsx), data_only=True)["Checklist"]
    grid = [list(r) for r in ws.iter_rows(values_only=True)]
    head = [str(c or "").strip() for c in grid[0]]
    keep = [j for j, h in enumerate(head) if h]
    status_col = head.index("Status") if "Status" in head else None
    rows = []
    for r in grid[1:]:
        if not any(v not in (None, "") for v in r):
            continue
        st = str(r[status_col] or "").strip().upper() if status_col is not None else ""
        if which == "passed" and not st.startswith("PASS") or which == "failed" and not st.startswith("FAIL"):
            continue
        rows.append([_show(r[j]) if j < len(r) else "" for j in keep])
    cols = [head[j] for j in keep]
    st_at = cols.index("Status") if "Status" in cols else None

    pdf = _Page(orientation="L", unit="mm", format=(PAGE_H, PAGE_W))
    pdf.set_auto_page_break(False)
    pdf.alias_nb_pages()
    pdf.set_font("Helvetica", "", FONT)
    avail = PAGE_W - 2 * MARGIN
    want = [min(max([pdf.get_string_width(_t(c)) + 3] + [pdf.get_string_width(_t(r[i])) + 3 for r in rows]), 70)
            for i, c in enumerate(cols)]
    scale = avail / sum(want)
    widths = [w * scale for w in want]
    per_page = int((PAGE_H - TOP - 12) // ROW_H) - 1

    for start in range(0, max(len(rows), 1), per_page):
        pdf.add_page()
        pdf.set_font("Times", "", 18)
        pdf.set_xy(MARGIN, 6)
        pdf.cell(avail, 9, _t(title), align="C")
        pdf.set_font("Helvetica", "", FONT)
        x, y = MARGIN, TOP
        for text, w in zip(cols, widths):
            _cell(pdf, x, y, w, ROW_H, text, fill=HEAD_FILL, bold=True)
            x += w
        y += ROW_H
        for k, row in enumerate(rows[start:start + per_page]):
            x = MARGIN
            for j, (text, w) in enumerate(zip(row, widths)):
                colour = (0, 0, 0)
                if j == st_at:
                    colour = FAIL_RGB if text.upper().startswith("FAIL") else PASS_RGB if text.upper().startswith("PASS") else colour
                _cell(pdf, x, y, w, ROW_H, text, fill=ZEBRA if k % 2 else None, color=colour, bold=j == st_at)
                x += w
            y += ROW_H
        if not rows:
            pdf.set_xy(MARGIN, y + 4)
            pdf.cell(avail, 6, "No samples to list.", align="C")
    return bytes(pdf.output())
