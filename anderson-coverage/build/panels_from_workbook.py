#!/usr/bin/env python3
"""
Build the Coverage Checker's panel library from the ADVAT gene panel workbook.

Writes $COVERAGE_DATA_DIR/panels/library.json (default
anderson-coverage/data/panels/library.json, which is not in git: the panel lists
are lab data). An existing library is kept beside it as library.json.bak.

Genes are read from the "Genes (long format)" sheet. The comma-separated column on
the "Panels" sheet is cut off by Excel's cell limit for the WES and CES lists.

Former gene symbols (GBA) are replaced by the current one (GBA1) using HGNC's
table, only when coverage.db does not know the old name, does know the new one,
and there is exactly one successor. HGNC renames genes faster than coverage.db is
rebuilt, so run this again after a rebuild.

Usage:
  python build/panels_from_workbook.py WORKBOOK.xlsx hgnc_complete_set.txt

HGNC table: https://www.genenames.org/download/  (complete set, TSV)
"""

import csv
import datetime
import json
import os
import re
import shutil
import sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
DATA_DIR = os.environ.get("COVERAGE_DATA_DIR", "").strip() or os.path.join(os.path.dirname(HERE), "data")
GENE_RE = re.compile(r"^[A-Z0-9][A-Z0-9._\-]{0,39}$")
NOT_GENES = {"INTRONS"}

# Whole-test lists: the page looks these two up by id.
TESTS = {
    "prenatal-wes": ("test:WES", "Whole Exome Sequencing (WES)"),
    "ces-panel": ("test:CES", "Clinical Exome Sequencing (CES)"),
}

CATEGORY = {"prenatal-panel": "Prenatal"}     # filed under the WES heading in the workbook


def load_hgnc(path, design):
    """(symbols in use, {former symbol: only successor}); design = symbols in coverage.db"""
    current, former = set(), defaultdict(set)
    with open(path, encoding="utf-8", newline="") as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            if r["status"] != "Approved":
                continue
            sym = r["symbol"].upper()
            current.add(sym)
            for p in r["prev_symbol"].split("|"):
                if p.strip():
                    former[p.strip().upper()].add(sym)
    former = {p: next(iter(s)) for p, s in former.items() if len(s) == 1}
    return current | design, {p: s for p, s in former.items()
                              if p not in current and p not in design and s in design}


def clean(raw, current, former):
    """Gene symbols in one workbook cell ([] when it is not a gene)."""
    text = re.split(r"[/<]", str(raw).replace("\ufffd", " "))[0].strip().upper()
    known = lambda s: s in current or s in former
    m = re.match(r"^(\S+?)\s*\((\S+)\)$", text)          # "ODAD1(CCDC114)", "NKX2(NKX2-1)"
    if m:
        parts = [next((p for p in m.groups() if p in current), m.group(1))]
    else:
        parts = text.split()
        if len(parts) > 1 and not all(known(p) for p in parts):
            return []                                    # a sentence, not genes
    return [former.get(p, p) for p in parts if GENE_RE.match(p) and p not in NOT_GENES]


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    from openpyxl import load_workbook
    book, hgnc = sys.argv[1:]
    import coverage_db
    panel = coverage_db.open_db(os.path.join(os.path.dirname(HERE), "docs", "coverage.db")).panel
    panel.load()
    current, former = load_hgnc(hgnc, set(panel.token_map))
    wb = load_workbook(book, read_only=True, data_only=True)

    genes, renamed, dropped = defaultdict(dict), {}, set()
    for _organ, _title, pid, _name, raw, *_ in wb["Genes (long format)"].iter_rows(min_row=2, values_only=True):
        if not pid or raw is None:
            continue
        got = clean(raw, current, former)
        if not got:
            dropped.add(str(raw))
        elif got != [str(raw).strip().upper()]:
            renamed[str(raw)] = ", ".join(got)
        genes[pid].update(dict.fromkeys(got))

    panels, empty = [], []
    for _organ, title, pid, name, *_ in wb["Panels"].iter_rows(min_row=2, values_only=True):
        if not pid:
            continue
        lst = list(genes.get(pid, ()))
        if not lst:
            empty.append(f"{pid} {name}")
            continue
        if pid in TESTS:
            i, n = TESTS[pid]
            panels.append({"id": i, "name": n, "source": "Anderson tests", "category": "Exome",
                           "version": "", "genes": lst})
        else:
            panels.append({"id": f"organ:{pid}", "name": str(name).strip(), "source": "Anderson organ",
                           "category": CATEGORY.get(pid, str(title).strip()), "version": "", "genes": lst})
    panels.sort(key=lambda p: p["source"] != "Anderson tests")

    out = os.path.join(DATA_DIR, "panels", "library.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if os.path.exists(out):
        shutil.copy2(out, out + ".bak")
    made = datetime.date.fromtimestamp(os.path.getmtime(book)).isoformat()
    with open(out + ".tmp", "w", encoding="utf-8") as fh:
        json.dump({"snapshot_date": made, "source": "ADVAT gene panel workbook", "panels": panels}, fh)
    os.replace(out + ".tmp", out)

    print(f"wrote {out}: {len(panels)} panels")
    print(f"{len(renamed)} entries corrected or renamed: " + "; ".join(f"{a} -> {b}" for a, b in sorted(renamed.items())))
    print(f"{len(dropped)} entries left out (not genes): " + "; ".join(sorted(dropped)))
    if empty:
        print("panels without genes, left out: " + "; ".join(empty))


if __name__ == "__main__":
    main()
