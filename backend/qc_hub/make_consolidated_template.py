"""One-off: builds backend/qc_hub/assets/consolidated_template.xlsx from a reference consolidated
workbook (e.g. a past run's workbook) with every sample value removed — only headers, labels, banner
text, formulas' pattern, styles, merges and column widths remain."""
import sys
import openpyxl

src, dst = sys.argv[1], sys.argv[2]
wb = openpyxl.load_workbook(src)
del wb["Standard AL"]

si = wb["Sample-Info"]
for row in si.iter_rows(min_row=3):
    for c in row:
        c.value = None
fp = wb["Fastp"]
for row in fp.iter_rows(min_row=4):
    for c in row:
        c.value = None
ck = wb["Checklist"]
for row in ck.iter_rows(min_row=2):
    for c in row:
        c.value = None
hs = wb["HS-Metrices"]
for row in hs.iter_rows(min_row=4):
    for c in row:
        if c.column >= 2:
            c.value = None
wb.save(dst)
print("saved", dst)
