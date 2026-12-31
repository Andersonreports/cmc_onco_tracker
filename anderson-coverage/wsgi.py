"""
wsgi.py — the Coverage Checker as the trackers serve it.

backend/backend.py mounts this at /anderson-coverage/. It came from the hosted
site (coverage.advatngs.com) with that site's own sign-in removed: the tracker
session is checked before a request gets here. Do NOT expose this module on its
own, it has no login.

Wraps the original Coverage Checker (app.py) and adds:
  * panel-wise coverage for clinical gene panels (gene_panels.py),
  * the new page (templates/index.html + static/*.js/css) at "/".

All coverage numbers come from app.py's own engine (do_query /
coverage DB); nothing here changes how coverage is computed.
"""

import csv
import datetime
import io
import os
import re

from flask import request, jsonify, render_template, Response

import app as core
from app import (app, do_query, get_panel, sample_order, sample_list_and_thresholds,
                 GENOME_BUILD, PANEL_ORDER)
import gene_panels


@app.after_request
def _headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    resp.headers["Cache-Control"] = "no-store"
    return resp


def index():
    # The Clinical History Tracker shows this page in a tab (?embed=1), where the
    # tracker's own navigation is already on screen.
    embedded = request.args.get("embed") == "1"
    return render_template("index.html", panels=PANEL_ORDER, build=GENOME_BUILD,
                           parent_url=None if embedded else "/anderson/")


app.view_functions["index"] = index     # "/" serves the new page; app.py's own page is untouched


# ── transcript-ID search (NM_ / ENST / ENSG) ──────────────────────────────────
# The coverage designs are annotated by gene symbol only, so app.py's token
# lookup never matches a transcript ID. Map the ID to its gene through the MANE
# summary table, then hand the gene symbol to app.py's unchanged engine.
import gzip
import os
from werkzeug.datastructures import ImmutableMultiDict

# Public NCBI table, kept in the repo.
_MANE_FILE = os.path.join(core.HERE, "build", "ref", "MANE.GRCh38.v1.5.summary.txt.gz")
_mane = None


def _mane_map():
    """{unversioned ID: (symbol, versioned ID, status, MANE Select RefSeq)}"""
    global _mane
    if _mane is None:
        m = {}
        try:
            with gzip.open(_MANE_FILE, "rt") as fh:
                rows = [l.rstrip("\n").split("\t") for l in fh if not l.startswith("#")]
            select_nm = {r[3]: r[5] for r in rows if len(r) > 9 and r[9] == "MANE Select"}
            for r in rows:
                if len(r) < 10:
                    continue
                sym, status = r[3], r[9]
                for ident in (r[5], r[7]):                  # RefSeq NM_, Ensembl ENST
                    if ident:
                        m[ident.split(".")[0].upper()] = (sym, ident, status, select_nm.get(sym, ""))
                if r[1] and status == "MANE Select":       # Ensembl gene ENSG
                    m[r[1].split(".")[0].upper()] = (sym, r[1], "gene", select_nm.get(sym, ""))
        except OSError:
            app.logger.warning("MANE table not found at %s; transcript search disabled", _MANE_FILE)
        _mane = m
    return _mane


def _map_transcript(tok):
    """Return (symbol, message) for a transcript/Ensembl ID, or None."""
    if not core.RE_NM.match(tok):
        return None
    hit = _mane_map().get(tok.split(".")[0].upper())
    if not hit:
        return None
    sym, ident, status, sel = hit
    if status == "gene":
        return sym, f"{tok} is the Ensembl gene ID of {sym} — shown as {sym}."
    msg = f"{tok} is the {status} transcript of {sym} — shown via its gene {sym}."
    if "." in tok and tok.upper() != ident.upper():
        msg += f" (Current MANE version is {ident}.)"
    if status != "MANE Select" and sel:
        msg += f" The design follows the MANE Select transcript {sel}."
    return sym, msg


def _with_transcripts(view, as_json):
    def wrapped(*a, **kw):
        q = request.args.get("q", "").strip()
        qtype = request.args.get("type", "auto")
        if not q or qtype not in ("auto", "gene", "transcript", "genes") \
                or core.RE_REGION.match(q) or core.RE_RSID.match(q):
            return view(*a, **kw)
        tokens = [t for t in re.split(r"[,\s]+", q) if t]
        mapped = [(_map_transcript(t), t) for t in tokens]
        if not any(m for m, _t in mapped):
            return view(*a, **kw)
        new_q = ", ".join(m[0] if m else t for m, t in mapped)
        args = request.args.to_dict()
        args["q"] = new_q
        if args.get("type") == "transcript":
            args["type"] = "gene"
        request.args = ImmutableMultiDict(args)
        resp = view(*a, **kw)
        if not as_json:
            return resp
        d = resp.get_json(silent=True)
        if not isinstance(d, dict):
            return resp
        d["query"] = q
        if len(tokens) == 1 and d.get("type") == "gene":
            d["type"] = "transcript"
        d["messages"] = [m[1] for m, _t in mapped if m] + list(d.get("messages") or [])
        return jsonify(d)
    wrapped.__name__ = view.__name__
    return wrapped


app.view_functions["api_query"] = _with_transcripts(app.view_functions["api_query"], as_json=True)
app.view_functions["api_bed"] = _with_transcripts(app.view_functions["api_bed"], as_json=False)


# ── panel-wise coverage (clinical gene panels) ─────────────────────────────────
def _overall(cov, thresholds):
    """Average across reference sample types (same rule as the page's
    'Overall Coverage' row)."""
    valid = [c for c in (cov or []) if not c.get("error") and c.get("total_bases")]
    if not valid:
        return None
    avg = lambda xs: round(sum(xs) / len(xs), 1)
    return {
        "mean": avg([c["mean"] for c in valid]),
        "pct": {str(t): avg([c["pct"].get(str(t)) or 0 for c in valid]) for t in thresholds},
        "by_type": [{"id": c["id"], "label": c["label"], "mean": c["mean"],
                     "pct": c["pct"]} for c in valid],
    }


def panel_coverage(genes, design_name):
    """Coverage of every gene of a clinical panel against one capture design."""
    _, thresholds = sample_list_and_thresholds()
    res = do_query(", ".join(genes), "genes", design_name, sample_order())
    rows = []
    for gx in res["genes"]:
        s = gx.get("summary") or {}
        rows.append({
            "gene": gx["name"], "alias_of": gx.get("alias_of"), "found": gx["found"],
            "intervals": s.get("intervals", 0), "targeted_bp": s.get("targeted_bp", 0),
            "chrom": ", ".join(s.get("chroms") or []),
            "coding_pct": gx.get("coding_pct"),
            "overall": _overall(gx.get("sample_coverage"), thresholds),
        })
    return {
        "ok": True, "design": res["panel"], "build": GENOME_BUILD,
        "thresholds": thresholds, "messages": res.get("messages", []),
        "n_genes": res["n_genes"], "n_found": res["n_found"],
        "combined_summary": res["combined_summary"],
        "combined_sample_coverage": res["combined_sample_coverage"],
        "genes": rows,
    }


# Library panels never change between snapshots and the coverage data is
# static, so their results are cached (memory + gzip on disk). WES (~20k genes)
# takes ~30 s to compute; cached it is served instantly. User panels / pasted
# lists are always computed fresh.
import gzip as _gz
import json as _json
import threading

_PC_DIR = os.path.join(gene_panels.DATA_DIR, "cache")
_PC_MEM = {}
_PC_LOCK = threading.Lock()


def _pc_stamp():
    files = [gene_panels.LIBRARY_PATH] + [d.path for d in getattr(core, "COVDBS", []) if getattr(d, "path", None)]
    return "|".join(f"{f}:{os.path.getmtime(f):.0f}" for f in files if os.path.exists(f))


def cached_panel_coverage(pid, genes, design_name):
    if not pid or not pid.startswith(("test:", "organ:")):
        return panel_coverage(genes, design_name)
    design = get_panel(design_name).name
    key = f"{pid}|{design}"
    stamp = _pc_stamp()
    with _PC_LOCK:
        hit = _PC_MEM.get(key)
        if hit and hit[0] == stamp:
            return hit[1]
        path = os.path.join(_PC_DIR, re.sub(r"[^A-Za-z0-9]+", "_", key) + ".json.gz")
        try:
            with _gz.open(path, "rt") as fh:
                d = _json.load(fh)
            if d.get("_stamp") == stamp:
                _PC_MEM[key] = (stamp, d["res"])
                return d["res"]
        except (OSError, EOFError, ValueError, KeyError):
            pass
        res = panel_coverage(genes, design_name)
        if not pid.startswith("organ:"):          # organ panels are small; keep disk cache to tests
            os.makedirs(_PC_DIR, exist_ok=True)
            tmp = f"{path}.{os.getpid()}.tmp"      # each gunicorn worker writes its own
            with _gz.open(tmp, "wt") as fh:
                _json.dump({"_stamp": stamp, "res": res}, fh)
            os.replace(tmp, path)
        _PC_MEM[key] = (stamp, res)
        return res


def _prewarm():
    for p in gene_panels.all_panels():
        if p["id"].startswith("test:"):
            try:
                cached_panel_coverage(p["id"], list(p["genes"]), "")
            except Exception:
                app.logger.exception("prewarm failed for %s", p["id"])


threading.Thread(target=_prewarm, name="panel-prewarm", daemon=True).start()


def _only_genes():
    """Optional ?only=GENE1,GENE2 — export just the genes the user selected."""
    raw = request.values.get("only", "")
    s = {t.strip().upper() for t in re.split(r"[,\s]+", raw) if t.strip()}
    return s or None


def _panel_genes_from_request():
    """(name, genes, error) from ?id=<panel id> or a pasted gene list."""
    pid = request.values.get("id", "").strip()
    if pid:
        p = gene_panels.get_panel(pid)
        if not p:
            return None, None, "Panel not found."
        return p["name"], list(p["genes"]), None
    genes, _rej = gene_panels.parse_gene_list(request.values.get("genes", ""))
    if not genes:
        return None, None, "No valid gene symbols given."
    if len(genes) > gene_panels.MAX_GENES:
        return None, None, f"At most {gene_panels.MAX_GENES} genes."
    return "Custom gene list", genes, None


@app.route("/api/genepanels")
def api_genepanels():
    return jsonify({"panels": gene_panels.list_panels(), "library": gene_panels.library_info()})


@app.route("/api/genepanels/<path:pid>")
def api_genepanel(pid):
    p = gene_panels.get_panel(pid)
    if not p:
        return jsonify({"ok": False, "error": "Panel not found."}), 404
    return jsonify({"ok": True, "panel": p})


@app.route("/api/genepanels", methods=["POST"])
@app.route("/api/genepanels/<path:pid>", methods=["PUT"])
def api_genepanel_save(pid=None):
    data = request.get_json(silent=True) or {}
    genes, rejected = gene_panels.parse_gene_list(data.get("genes", ""))
    try:
        if pid and not pid.startswith("user:"):
            return jsonify({"ok": False, "error": "Library panels are read-only — save a copy instead."}), 400
        p = gene_panels.save_user_panel(data.get("name", ""), genes, panel_id=pid)
    except KeyError:
        return jsonify({"ok": False, "error": "Panel not found."}), 404
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    return jsonify({"ok": True, "panel": p, "rejected": rejected})


@app.route("/api/genepanels/<path:pid>", methods=["DELETE"])
def api_genepanel_delete(pid):
    if not pid.startswith("user:"):
        return jsonify({"ok": False, "error": "Library panels cannot be deleted."}), 400
    try:
        gene_panels.delete_user_panel(pid)
    except KeyError:
        return jsonify({"ok": False, "error": "Panel not found."}), 404
    return jsonify({"ok": True})


@app.route("/api/panel_coverage", methods=["GET", "POST"])
def api_panel_coverage():
    name, genes, err = _panel_genes_from_request()
    if err:
        return jsonify({"ok": False, "error": err})
    try:
        res = dict(cached_panel_coverage(request.values.get("id", "").strip(), genes,
                                         request.values.get("design", "")))
    except Exception:
        app.logger.exception("panel coverage failed for %r", name)
        return jsonify({"ok": False, "error": "Panel coverage failed; see server log."})
    res["panel_name"] = name
    res["panel_id"] = request.values.get("id", "")
    return jsonify(res)


@app.route("/api/panel_coverage.csv", methods=["GET", "POST"])
def api_panel_coverage_csv():
    name, genes, err = _panel_genes_from_request()
    if err:
        return Response(err + "\n", mimetype="text/plain", status=400)
    res = cached_panel_coverage(request.values.get("id", "").strip(), genes,
                                request.values.get("design", ""))
    only = _only_genes()
    if only:
        res = dict(res, genes=[r for r in res["genes"] if r["gene"].upper() in only])
        name += " (selected genes)"
    thr = res["thresholds"]
    types = []
    for r in res["genes"]:
        if r["overall"]:
            types = [(t["id"], t["label"]) for t in r["overall"]["by_type"]]
            break
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([f"# Panel: {name}", f"Design: {res['design']}", f"Build: {res['build']}",
                f"Generated: {datetime.datetime.now():%Y-%m-%d %H:%M}"])
    w.writerow(["gene", "current_symbol", "in_design", "intervals", "targeted_bp",
                "coding_region_covered_pct", "overall_mean_depth"] +
               [f"overall_pct_ge_{t}x" for t in thr] +
               [f"{lbl} mean depth" for _i, lbl in types])
    for r in res["genes"]:
        o = r["overall"] or {}
        bt = {t["id"]: t["mean"] for t in o.get("by_type", [])}
        w.writerow([r["gene"], r["alias_of"] or "", "yes" if r["found"] else "no",
                    r["intervals"], r["targeted_bp"],
                    "" if r["coding_pct"] is None else r["coding_pct"],
                    o.get("mean", "")] +
                   [o.get("pct", {}).get(str(t), "") for t in thr] +
                   [bt.get(i, "") for i, _l in types])
    fn = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_") or "panel"
    return Response(buf.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": f"attachment; filename={fn}_coverage.csv"})


@app.route("/api/panel_bed", methods=["GET", "POST"])
def api_panel_bed():
    name, genes, err = _panel_genes_from_request()
    if err:
        return Response("# " + err + "\n", mimetype="text/plain", status=400)
    only = _only_genes()
    if only:
        genes = [t for t in genes if t.upper() in only]
        name += " selected genes"
    panel = get_panel(request.values.get("design", ""))
    lines, seen = [], set()
    for tok in genes:
        for i in (panel.rows_for_token(tok) or []):
            if i not in seen:
                seen.add(i)
                c, s, e, a = panel.row(i)
                lines.append((c, s, e, a))
    lines.sort(key=lambda x: (x[0], x[1]))
    body = "".join(f"{c}\t{s}\t{e}\t{a}\n" for c, s, e, a in lines)
    fn = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_") or "panel"
    return Response(body, mimetype="text/plain",
                    headers={"Content-Disposition": f"attachment; filename={fn}.bed"})
