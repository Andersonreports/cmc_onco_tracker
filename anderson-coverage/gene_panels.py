"""
gene_panels.py — clinical gene panels for panel-wise coverage.

Two kinds of panel:
  * Library panels — a read-only snapshot of ADVAT's curated and Anderson organ
    panels, written by build/snapshot_advat_panels.py into
    $COVERAGE_DATA_DIR/panels/library.json. The app never reads ADVAT directly,
    so it keeps working if ADVAT moves or changes.
  * My panels — gene lists saved from the web page, kept in
    $COVERAGE_DATA_DIR/user_panels.json.

$COVERAGE_DATA_DIR defaults to anderson-coverage/data/. Neither file is in git
(the panel lists are lab data). "My panels" are shared by everyone who can open
the Coverage Checker.
"""

import json
import os
import re
import threading
import time
import uuid

DATA_DIR = os.environ.get("COVERAGE_DATA_DIR", "").strip() or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data")
LIBRARY_PATH = os.path.join(DATA_DIR, "panels", "library.json")
USER_PATH = os.path.join(DATA_DIR, "user_panels.json")

SRC_CURATED = "ADVAT curated"
SRC_ORGAN = "Anderson organ"
SRC_USER = "My panels"

MAX_GENES = 5000          # per saved panel
MAX_USER_PANELS = 500
_GENE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\-]{0,39}$")

_lock = threading.Lock()
_library = None           # list of panel dicts, loaded once
_library_mtime = None


def parse_gene_list(text):
    """Split pasted text (comma / space / newline / tab / semicolon) into unique,
    upper-cased gene symbols, preserving order. Returns (genes, rejected)."""
    genes, rejected, seen = [], [], set()
    for tok in re.split(r"[,\s;]+", text or ""):
        tok = tok.strip()
        if not tok:
            continue
        if not _GENE_RE.match(tok):
            rejected.append(tok[:40])
            continue
        g = tok.upper()
        if g not in seen:
            seen.add(g)
            genes.append(g)
    return genes, rejected


# ── library (snapshot) ───────────────────────────────────────────────────────
def _load_library():
    global _library, _library_mtime
    try:
        mtime = os.path.getmtime(LIBRARY_PATH)
    except OSError:
        _library, _library_mtime = [], None
        return _library
    if _library is not None and mtime == _library_mtime:
        return _library
    with open(LIBRARY_PATH) as fh:
        data = json.load(fh)
    _library = data.get("panels", [])
    _library_mtime = mtime
    return _library


def library_info():
    try:
        with open(LIBRARY_PATH) as fh:
            d = json.load(fh)
        return {"snapshot_date": d.get("snapshot_date"), "source": d.get("source")}
    except (OSError, ValueError):
        return {"snapshot_date": None, "source": None}


# ── user panels ──────────────────────────────────────────────────────────────
def _read_user():
    try:
        with open(USER_PATH) as fh:
            return json.load(fh).get("panels", [])
    except (OSError, ValueError):
        return []


def _write_user(panels):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = USER_PATH + ".tmp"
    with open(tmp, "w") as fh:
        json.dump({"panels": panels}, fh, indent=1)
    os.chmod(tmp, 0o600)
    os.replace(tmp, USER_PATH)


def save_user_panel(name, genes, panel_id=None):
    name = (name or "").strip()[:120]
    if not name:
        raise ValueError("Give the panel a name.")
    if not genes:
        raise ValueError("The panel has no valid gene symbols.")
    if len(genes) > MAX_GENES:
        raise ValueError(f"A panel can hold at most {MAX_GENES} genes.")
    with _lock:
        panels = _read_user()
        now = time.strftime("%Y-%m-%d %H:%M")
        if panel_id:
            for p in panels:
                if p["id"] == panel_id:
                    p.update(name=name, genes=genes, updated=now)
                    _write_user(panels)
                    return p
            raise KeyError(panel_id)
        if len(panels) >= MAX_USER_PANELS:
            raise ValueError("Too many saved panels; delete some first.")
        p = {"id": "user:" + uuid.uuid4().hex[:12], "name": name, "source": SRC_USER,
             "category": "", "version": "", "genes": genes, "created": now, "updated": now}
        panels.append(p)
        _write_user(panels)
        return p


def delete_user_panel(panel_id):
    with _lock:
        panels = _read_user()
        keep = [p for p in panels if p["id"] != panel_id]
        if len(keep) == len(panels):
            raise KeyError(panel_id)
        _write_user(keep)


# ── combined view ────────────────────────────────────────────────────────────
def all_panels():
    return list(_load_library()) + _read_user()


def list_panels():
    """Listing for the picker (gene lists included so the page can search
    panels by gene; ~40k symbols in all)."""
    out = []
    for p in all_panels():
        out.append({"id": p["id"], "name": p["name"], "source": p["source"],
                    "category": p.get("category", ""), "version": p.get("version", ""),
                    "n_genes": len(p.get("genes", [])), "genes": p.get("genes", []),
                    "updated": p.get("updated", "")})
    return out


def get_panel(panel_id):
    for p in all_panels():
        if p["id"] == panel_id:
            return p
    return None
