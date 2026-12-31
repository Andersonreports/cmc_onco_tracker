#!/usr/bin/env python3
"""
Snapshot the Anderson organ gene panels (kept in ADVAT) into the coverage tool.
(ADVAT curated panels are left out on purpose: the site offers organ panels only.)

Writes $COVERAGE_DATA_DIR/panels/library.json (default
anderson-coverage/data/panels/library.json). The coverage app reads only
that file, so it does not depend on ADVAT at run time. Re-run this to refresh.

Gene choice matches ADVAT's own loader (core/panels/gene_panels.py): organ
panels use core_genes when present, else all
listed genes.

Also adds the lab's whole-test gene lists (WES, CES) from plain-text files in
$COVERAGE_DATA_DIR/panels/tests/<KEY>.txt (one gene per line, '#' comments),
exported from /data/Sethu/Gene-Coverage/Scripts/gene_list*.xlsx.

Usage:
  python3 build/snapshot_advat_panels.py [--advat-panels /data/advat-suite/annotations/panels]
"""

import argparse
import json
import os
import sys
import time

DEFAULT_SRC = "/data/advat-suite/annotations/panels"
DATA_DIR = os.environ.get("COVERAGE_DATA_DIR", "").strip() or os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")


def _organ_genes(p):
    core = p.get("core_genes")
    if isinstance(core, list) and core:
        return sorted({str(g).upper() for g in core if g})
    out = set()
    for g in p.get("genes") or []:
        sym = g.get("symbol") if isinstance(g, dict) else g
        if sym:
            out.add(str(sym).upper())
    return sorted(out)


TESTS = [   # key (file name), panel name, category
    ("WES", "Whole Exome Sequencing (WES)", "Exome"),
    ("CES", "Clinical Exome Sequencing (CES)", "Exome"),
]


def _test_panels():
    out = []
    for key, name, cat in TESTS:
        path = os.path.join(DATA_DIR, "panels", "tests", key + ".txt")
        if not os.path.exists(path):
            print(f"  (skip {key}: {path} not found)")
            continue
        genes = list(dict.fromkeys(l.strip().upper() for l in open(path)
                                   if l.strip() and not l.startswith("#")))
        out.append({"id": "test:" + key, "name": name, "source": "Anderson tests",
                    "category": cat, "version": "", "genes": genes})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--advat-panels", default=DEFAULT_SRC)
    args = ap.parse_args()

    panels = _test_panels()
    for p in json.load(open(os.path.join(args.advat_panels, "organ_panels.json"))):
        genes = _organ_genes(p)
        pid = p.get("panel_id") or p.get("name")
        if genes and pid:
            org = p.get("organ") or ""
            panels.append({"id": "organ:" + pid, "name": p.get("name", pid),
                           "source": "Anderson organ",
                           "category": org[:1].upper() + org[1:],
                           "version": str(p.get("version", "") or ""), "genes": genes})

    out_dir = os.path.join(DATA_DIR, "panels")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, "library.json")
    tmp = out + ".tmp"
    with open(tmp, "w") as fh:
        json.dump({"snapshot_date": time.strftime("%Y-%m-%d"),
                   "source": "Anderson tests (WES, CES) and organ panels",
                   "panels": panels}, fh)
    os.replace(tmp, out)
    n_test = sum(1 for p in panels if p["source"] == "Anderson tests")
    print(f"wrote {out}: {n_test} test panels + {len(panels) - n_test} organ panels")


if __name__ == "__main__":
    sys.exit(main())
