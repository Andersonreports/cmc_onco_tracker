"""Configurable Fastp status thresholds, kept apart from the analysis scripts.

* One configuration per analysis type (today only "exome"); Genome / Mito get their own later by
  adding an entry to DEFAULTS — nothing here is shared between analysis types.
* Status uses AFTER-filtering values only.
* A parameter's tiers are tried in order (best first); the first tier whose range holds the value
  wins. A value that falls in no tier (a boundary or gap the reference table does not define) is
  handled by `gap_status` — it is never guessed. "undefined" leaves the sample without a status.
* A sample's status is its worst parameter; any undefined parameter makes it "undefined" unless
  another parameter already makes it a Fail.
* The active configuration is a JSON file in the organization's data folder; DEFAULTS (the
  reference table) are used until someone saves a change.
"""
import copy
import json
import math
import threading
from datetime import datetime

from ..config import org_data_dir
from ..tenancy import current_org

UNDEFINED = "undefined"
_lock = threading.Lock()

TIERS = [
    {"key": "laboratory", "label": "Pass – Laboratory Threshold", "pass": True, "color": "green"},
    {"key": "acceptable", "label": "Pass – Acceptable Threshold", "pass": True, "color": "yellow"},
    {"key": "unusable", "label": "Fail – Unusable Threshold", "pass": False, "color": "red"},
]


def _b(lo=None, lo_inc=False, hi=None, hi_inc=False):
    return {"min": lo, "min_inclusive": lo_inc, "max": hi, "max_inclusive": hi_inc}


# Metric extractors: AFTER values {reads: "82.38 M", size: "140bp", q30: "(96.4%)"} -> number.
def _reads_m(a):
    return float(str(a["reads"]).replace("M", "").replace(",", "").strip())


def _length(a):
    return float(str(a["size"]).lower().replace("bp", "").strip())


def _q30(a):
    return float(str(a["q30"]).replace("(", "").replace(")", "").replace("%", "").strip())


def _total_gb(a):  # same formula as the Exome script: reads(M) x length / 1000, 2 decimals
    return float(f"{_reads_m(a) * _length(a) / 1000:.2f}")


# Pre-processing (sequencer run summary) metrics: a parsed demultiplex row from run_summary.py,
# already numbers: {output_reads: 44850243, q30: 96.05, yield_gb: 14.35, ...}.
def _pp_reads_m(s):
    return float(s["output_reads"]) / 1e6


def _pp(key):
    return lambda s: float(s[key])


METRICS = {"reads_m": _reads_m, "read_length": _length, "q30": _q30, "total_gb": _total_gb,
           "pp_reads_m": _pp_reads_m, "pp_q30": _pp("q30"), "pp_yield_gb": _pp("yield_gb"),
           "pp_q40": _pp("q40"), "pp_gc": _pp("gc"), "pp_n": _pp("n"), "pp_demultiplex": _pp("demultiplex")}

DEFAULTS = {
    "exome": {
        "tiers": TIERS,
        "gap_status": UNDEFINED,
        "parameters": [
            {"key": "reads_m", "label": "Number of Reads", "unit": "Million", "enabled": True, "range": [0, None],
             "tiers": {"laboratory": _b(50), "acceptable": _b(45, True), "unusable": _b(None, False, 45)}},
            {"key": "read_length", "label": "Read Length", "unit": "bp", "enabled": True, "range": [0, None],
             "tiers": {"laboratory": _b(145), "acceptable": _b(135, True), "unusable": _b(None, False, 135)}},
            {"key": "q30", "label": "Q30", "unit": "%", "enabled": True, "range": [0, 100],
             "tiers": {"laboratory": _b(95), "acceptable": _b(85, True), "unusable": _b(None, False, 85)}},
            {"key": "total_gb", "label": "Total Data Generated", "unit": "GB", "enabled": True, "range": [0, None],
             "tiers": {"laboratory": _b(7.5), "acceptable": _b(6.5, True, 7.5, True), "unusable": _b(None, False, 6)}},
        ],
    },
    # Pre-processing stage: the sequencer's run summary, before fastp. Its Output Reads are read
    # PAIRS (fastp counts Read1 + Read2, so about double), hence half the Fastp read limits; Yield
    # already counts both reads, so it uses the Fastp "Total Data Generated" limits. Starting values
    # only: the lab edits them in the Pre-processing tab ("Configure thresholds").
    "preprocessing": {
        "tiers": TIERS,
        "gap_status": UNDEFINED,
        "parameters": [
            {"key": "pp_reads_m", "label": "Output Reads", "unit": "Million read pairs", "enabled": True, "range": [0, None],
             "tiers": {"laboratory": _b(25), "acceptable": _b(22.5, True), "unusable": _b(None, False, 22.5)}},
            {"key": "pp_q30", "label": "Q30", "unit": "%", "enabled": True, "range": [0, 100],
             "tiers": {"laboratory": _b(95), "acceptable": _b(85, True), "unusable": _b(None, False, 85)}},
            {"key": "pp_yield_gb", "label": "Yield", "unit": "Gb", "enabled": True, "range": [0, None],
             "tiers": {"laboratory": _b(7.5), "acceptable": _b(6.5, True, 7.5, True), "unusable": _b(None, False, 6)}},
            # Off until the lab sets its own limits ("Use for status" in the dialog). Each tier is one
            # range, so GC's Fail range covers low GC only; GC above the Acceptable range lands in no
            # range and is marked Undefined (grey) for review.
            {"key": "pp_q40", "label": "Q40", "unit": "%", "enabled": False, "range": [0, 100],
             "tiers": {"laboratory": _b(90), "acceptable": _b(80, True), "unusable": _b(None, False, 80)}},
            {"key": "pp_gc", "label": "GC", "unit": "%", "enabled": False, "range": [0, 100],
             "tiers": {"laboratory": _b(40, True, 60, True), "acceptable": _b(35, True, 65, True), "unusable": _b(None, False, 35)}},
            {"key": "pp_n", "label": "N", "unit": "%", "enabled": False, "range": [0, 100],
             "tiers": {"laboratory": _b(None, False, 0.1, True), "acceptable": _b(None, False, 0.5, True), "unusable": _b(0.5)}},
            {"key": "pp_demultiplex", "label": "Demultiplex", "unit": "% of the lane", "enabled": False, "range": [0, 100],
             "tiers": {"laboratory": _b(0.5, True), "acceptable": _b(0.25, True), "unusable": _b(None, False, 0.25)}},
        ],
    },
}


def defaults(analysis: str):
    d = DEFAULTS.get(analysis)
    return copy.deepcopy(d) if d else None


# ----------------------------------------------------------------------- evaluation

def _inside(v, t):
    lo, hi = t.get("min"), t.get("max")
    if lo is not None and not (v > lo or (t.get("min_inclusive") and v == lo)):
        return False
    if hi is not None and not (v < hi or (t.get("max_inclusive") and v == hi)):
        return False
    return True


def evaluate(config: dict | None, after: dict) -> dict | None:
    """-> {key, label, color, pass, details: {param: tier key | 'undefined'}} or None when the
    AFTER values are incomplete / the analysis has no configuration."""
    if not config:
        return None
    tiers = config["tiers"]
    order = {t["key"]: i for i, t in enumerate(tiers)}
    by_key = {t["key"]: t for t in tiers}
    gap = config.get("gap_status", UNDEFINED)
    details, any_undefined = {}, False
    for p in config["parameters"]:
        if not p.get("enabled", True):
            continue
        try:
            v = METRICS[p["key"]](after)
        except (KeyError, ValueError, TypeError):
            return None
        hit = next((t["key"] for t in tiers if _inside(v, p["tiers"].get(t["key"]) or {})), None)
        if hit is None:
            hit = gap if gap in by_key else UNDEFINED
        details[p["key"]] = hit
        any_undefined = any_undefined or hit == UNDEFINED
    if not details:
        return None
    worst = max((order[k] for k in details.values() if k != UNDEFINED), default=None)
    if any_undefined and (worst is None or by_key[tiers[worst]["key"]]["pass"]):
        return {"key": UNDEFINED, "label": "Undefined – outside the configured ranges", "color": "grey",
                "pass": None, "details": details}
    t = tiers[worst]
    return {"key": t["key"], "label": t["label"], "color": t["color"], "pass": t["pass"], "details": details}


def explain(config: dict | None, after: dict, res: dict | None) -> str:
    """Why a sample failed: the parameters that landed in a failing range, with their values,
    e.g. "Read Length 100 bp (Unusable); Q30 78 % (Unusable)". Empty when it did not fail."""
    if not config or not res or res.get("pass") is not False:
        return ""
    if res.get("manual"):
        return "Status set by hand"
    tiers = {t["key"]: t for t in config["tiers"]}
    parts = []
    for p in config["parameters"]:
        t = tiers.get(res["details"].get(p["key"]))
        if not p.get("enabled", True) or not t or t["pass"]:
            continue
        try:
            v = METRICS[p["key"]](after)
            shown = f"{v:g}" if isinstance(v, (int, float)) else str(v)
        except (KeyError, ValueError, TypeError):
            shown = "?"
        name = t["label"].split("–")[-1].replace("Threshold", "").strip()
        parts.append(f"{p['label']} {shown} {p.get('unit') or ''}".rstrip() + f" ({name})")
    return "; ".join(parts)


# ----------------------------------------------------------------------- validation

def _num(x):
    if x is None or (isinstance(x, str) and not x.strip()):
        return None
    if isinstance(x, bool):
        raise ValueError
    v = float(x)
    if not math.isfinite(v):
        raise ValueError
    return v


def _overlap(a, b):
    """Do two ranges share at least one value?"""
    def lower(t):
        return (-math.inf, False) if t["min"] is None else (t["min"], t["min_inclusive"])

    def upper(t):
        return (math.inf, False) if t["max"] is None else (t["max"], t["max_inclusive"])
    (l1, li1), (l2, li2) = lower(a), lower(b)
    (u1, ui1), (u2, ui2) = upper(a), upper(b)
    lo, lo_inc = (l1, li1) if l1 > l2 else (l2, li2) if l2 > l1 else (l1, li1 and li2)
    hi, hi_inc = (u1, ui1) if u1 < u2 else (u2, ui2) if u2 < u1 else (u1, ui1 and ui2)
    return lo < hi or (lo == hi and lo_inc and hi_inc)


def validate_and_build(analysis: str, submitted: dict) -> tuple[dict | None, list[str]]:
    """Applies the editable parts of `submitted` (bounds, inclusivity, enabled, gap rule) onto the
    analysis' own structure. Returns (config, errors); config is None when there are errors."""
    base = defaults(analysis)
    if base is None:
        return None, [f"'{analysis}' has no threshold configuration"]
    errors: list[str] = []
    tier_keys = [t["key"] for t in base["tiers"]]
    gap = (submitted or {}).get("gap_status", UNDEFINED)
    if gap != UNDEFINED and gap not in tier_keys:
        errors.append("The rule for values outside every range must be 'Undefined' or one of the status categories")
    base["gap_status"] = gap
    subs = {p.get("key"): p for p in (submitted or {}).get("parameters", []) if isinstance(p, dict)}
    for p in base["parameters"]:
        s = subs.get(p["key"])
        if s is None:
            errors.append(f"{p['label']}: missing from the submitted configuration")
            continue
        p["enabled"] = bool(s.get("enabled", True))
        lo_lim, hi_lim = p.get("range", [None, None])
        for tk in tier_keys:
            st = (s.get("tiers") or {}).get(tk) or {}
            name = f"{p['label']} – {next(t['label'] for t in base['tiers'] if t['key'] == tk)}"
            try:
                mn, mx = _num(st.get("min")), _num(st.get("max"))
            except (ValueError, TypeError):
                errors.append(f"{name}: values must be numbers")
                continue
            if mn is None and mx is None:
                errors.append(f"{name}: set a minimum, a maximum or both")
            if mn is not None and mx is not None and (mn > mx or (mn == mx and not (st.get("min_inclusive") and st.get("max_inclusive")))):
                errors.append(f"{name}: the minimum must be below the maximum")
            for lbl, v in (("minimum", mn), ("maximum", mx)):
                if v is not None and ((lo_lim is not None and v < lo_lim) or (hi_lim is not None and v > hi_lim)):
                    errors.append(f"{name}: {lbl} must be between {lo_lim if lo_lim is not None else '-∞'} and {hi_lim if hi_lim is not None else '∞'}")
            p["tiers"][tk] = _b(mn, bool(st.get("min_inclusive")) and mn is not None, mx, bool(st.get("max_inclusive")) and mx is not None)
        if not any(e.startswith(p["label"]) for e in errors):
            # A Fail range must never share a value with a Pass range; two Pass ranges may overlap
            # (the better one wins), as in the reference table (> 50 and > 45).
            for ta in base["tiers"]:
                for tb in base["tiers"]:
                    if ta["key"] < tb["key"] and (not ta["pass"] or not tb["pass"]) and _overlap(p["tiers"][ta["key"]], p["tiers"][tb["key"]]):
                        errors.append(f"{p['label']}: '{ta['label']}' and '{tb['label']}' overlap")
    return (None if errors else base), errors


# ----------------------------------------------------------------------- storage

def _path():
    return org_data_dir(current_org.get()) / "fastp_thresholds.json"


def _read() -> dict:
    try:
        return json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def load(analysis: str) -> dict | None:
    """The active configuration (saved one, else the reference defaults); None for an analysis
    type that has no thresholds."""
    saved = _read().get(analysis)
    if saved:
        sub = copy.deepcopy(saved.get("config", {}))
        have = {p.get("key") for p in sub.get("parameters", []) if isinstance(p, dict)}
        sub["parameters"] = sub.get("parameters", []) + [p for p in (defaults(analysis) or {}).get("parameters", []) if p["key"] not in have]
        cfg, errs = validate_and_build(analysis, sub)
        if cfg and not errs:
            return cfg
    return defaults(analysis)


def meta(analysis: str) -> dict:
    s = _read().get(analysis) or {}
    return {"updated_by": s.get("updated_by"), "updated_at": s.get("updated_at"), "is_default": not s}


def save(analysis: str, config: dict, user_name: str):
    with _lock:
        all_ = _read()
        all_[analysis] = {"config": config, "updated_by": user_name, "updated_at": datetime.utcnow().isoformat()}
        _path().write_text(json.dumps(all_, indent=2), encoding="utf-8")
