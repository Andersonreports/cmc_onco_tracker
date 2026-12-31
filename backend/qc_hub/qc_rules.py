"""User-configured Pass/Fail rules for Stage 4 (BAM QC - HS metrics) and Stage 5 (VCF QC).

Unlike the Fastp thresholds (thresholds.py, untouched), nothing is hardcoded here: each stage starts
with NO configuration and the user enters the rules in the website. The two stages are stored and
evaluated completely independently, one JSON file per organization (qc_rules.json).

A rule says when a metric PASSES:  {id, metric, op, value, value2, enabled}
  op: gt, gte, lt, lte, eq, neq, between (value..value2 inclusive), outside (not between).
A sample is "pass" when its enabled rules all pass ("all") or at least one passes ("any"),
"fail" otherwise, and "incomplete" when a needed value is missing and no rule already fails.
"""
import json
import math
import threading
from datetime import datetime

from . import consolidated as C
from .config import org_data_dir
from .tenancy import current_org

_lock = threading.Lock()

STAGES = ("hs_metrics", "vcf_qc")
OPTIONAL_STAGES = ("vcf_qc",)  # may be saved with no rules at all: the stage then has no criteria and no status
OPS = {
    "gt": "greater than (>)", "gte": "greater than or equal (≥)", "lt": "less than (<)", "lte": "less than or equal (≤)",
    "eq": "equal to (=)", "neq": "not equal to (≠)", "between": "between (inclusive)", "outside": "outside the range",
}
TWO_VALUE = {"between", "outside"}
MEAN_OPS = {"gt", "gte", "lt", "lte"}  # a rule against the column mean


def metrics(stage: str) -> list[dict]:
    """The metrics a rule may refer to — the columns the stage actually collects (not thresholds)."""
    if stage == "hs_metrics":
        return [{"key": l, "label": l} for l in C.hs_metric_labels() if l != C.HS_FORMULA_METRIC]
    if stage == "vcf_qc":
        return [{"key": f[1], "label": f[2]} for f in C.VCF_FIELDS]
    return []


def _num(x):
    if x is None or (isinstance(x, str) and not x.strip()):
        return None
    if isinstance(x, bool):
        raise ValueError
    v = float(str(x).replace(",", "")) if isinstance(x, str) else float(x)
    if not math.isfinite(v):
        raise ValueError
    return v


def _passes(v: float, r: dict) -> bool:
    op, a, b = r["op"], r.get("value"), r.get("value2")
    if op == "gt":
        return v > a
    if op == "gte":
        return v >= a
    if op == "lt":
        return v < a
    if op == "lte":
        return v <= a
    if op == "eq":
        return math.isclose(v, a, rel_tol=0, abs_tol=1e-9)
    if op == "neq":
        return not math.isclose(v, a, rel_tol=0, abs_tol=1e-9)
    inside = a <= v <= b
    return inside if op == "between" else not inside


_REASON_WORDS = {"gt": "above", "gte": "at least", "lt": "below", "lte": "at most", "eq": "equal to", "neq": "not"}
BY_HAND = "Marked Fail by hand"


def fail_reason(config: dict, values: dict | None, res: dict, labels: dict | None = None) -> str:
    """Why a Fail sample failed: each failed metric, its value and what was required. A Fail that the
    rules themselves would not give was set by hand."""
    if res.get("auto") != "fail":
        return BY_HAND
    mean = config.get("mode") == "mean"
    rules = {} if mean else {r["id"]: r for r in config["rules"]}
    out = []
    for key, verdict in res["details"].items():
        if verdict != "fail":
            continue
        r = None if mean else rules[key]
        metric = key if mean else r["metric"]
        if mean:
            need = f"at least the run mean {round(config['means'][key], 2):.10g}"
        elif r.get("ref") == "mean":
            need = f"{_REASON_WORDS[r['op']]} the run mean {round((config.get('means') or {})[metric], 2):.10g}"
        elif r["op"] in _REASON_WORDS:
            need = f"{_REASON_WORDS[r['op']]} {r['value']:.10g}"
        else:
            need = f"{'between' if r['op'] == 'between' else 'outside'} {r['value']:.10g} and {r['value2']:.10g}"
        out.append(f"{(labels or {}).get(metric, metric)} {(values or {}).get(metric)} (required: {need})")
    return "; ".join(out)


def validate_and_build(stage: str, submitted: dict) -> tuple[dict | None, list[str]]:
    if stage not in STAGES:
        return None, [f"'{stage}' has no QC rule configuration"]
    errors: list[str] = []
    keys = {m["key"]: m["label"] for m in metrics(stage)}
    if (submitted or {}).get("method") == "none":  # deliberately no criteria: no status is calculated or shown
        return {"method": "none", "combine": "all", "rules": []}, []
    method = "mean" if (submitted or {}).get("method") == "mean" else "rules"
    combine = (submitted or {}).get("combine", "all")
    if combine not in ("all", "any"):
        errors.append("Combine rule must be 'all rules must pass' or 'any rule may pass'")
    rules, seen = [], set()
    for i, r in enumerate((submitted or {}).get("rules") or [], 1):
        if not isinstance(r, dict):
            continue
        name = f"Rule {i}"
        metric, op = r.get("metric"), r.get("op")
        if stage in OPTIONAL_STAGES and not metric and r.get("value") in (None, "") and r.get("value2") in (None, ""):
            continue  # an untouched blank row
        if metric not in keys:
            errors.append(f"{name}: choose a metric")
            continue
        name = f"Rule {i} ({keys[metric]})"
        if op not in OPS:
            errors.append(f"{name}: choose a condition")
            continue
        try:
            a, b = _num(r.get("value")), _num(r.get("value2"))
        except (ValueError, TypeError):
            errors.append(f"{name}: values must be numbers")
            continue
        ref = "mean" if r.get("ref") == "mean" else "value"
        if ref == "mean":  # compared with the mean of this metric's column instead of a typed value
            if op not in MEAN_OPS:
                errors.append(f"{name}: a column-mean rule needs >, ≥, < or ≤")
                continue
            a = b = None
        elif a is None:
            errors.append(f"{name}: enter a value")
            continue
        if ref == "mean":
            pass
        elif op in TWO_VALUE:
            if b is None:
                errors.append(f"{name}: enter both ends of the range")
                continue
            if a > b:
                errors.append(f"{name}: the first value must not exceed the second")
                continue
        else:
            b = None
        sig = (metric, op, a, b, ref)
        if sig in seen:
            errors.append(f"{name}: duplicate of another rule")
        seen.add(sig)
        rules.append({"id": str(r.get("id") or f"r{i}"), "metric": metric, "op": op, "value": a, "value2": b, "ref": ref,
                      "enabled": bool(r.get("enabled", True))})
    if method == "mean":  # validated by the column means: the rules are kept (when valid) but not used
        return {"method": "mean", "combine": combine if combine in ("all", "any") else "all", "rules": [] if errors else rules}, []
    if stage not in OPTIONAL_STAGES:
        if not rules:
            errors.append("Add at least one rule")
        elif not any(r["enabled"] for r in rules):
            errors.append("Enable at least one rule")
    return (None if errors else {"method": "rules", "combine": combine, "rules": rules}), errors


# ----------------------------------------------------------------------- evaluation

def evaluate(config: dict | None, values: dict | None, override: str | None = None) -> dict | None:
    """-> {key: pass|fail|incomplete, label, color, details: {rule id | metric: pass|fail|missing}};
    None when the stage has no configuration (nothing is validated) or the sample has no data at all.
    A "mean" configuration (see mean_config) is judged by evaluate_mean, with the hand-set `override`."""
    if config and config.get("mode") == "mean":
        return evaluate_mean(config, values, override)
    res = _evaluate_rules(config, values)
    if res is None:
        return None
    if override in _OVERRIDE_LABEL:  # a status set by hand wins over the rules
        label, color = _OVERRIDE_LABEL[override]
        return {**res, "key": override, "label": label, "color": color, "auto": res["key"], "manual": True}
    return {**res, "auto": res["key"], "manual": False}


def _evaluate_rules(config: dict | None, values: dict | None) -> dict | None:
    if not config or not values:
        return None
    rules = [r for r in config["rules"] if r.get("enabled", True)]
    if not rules:
        return None
    details = {}
    for r in rules:
        try:
            v = _num(values.get(r["metric"]))
        except (ValueError, TypeError):
            v = None
        if r.get("ref") == "mean":
            m = (config.get("means") or {}).get(r["metric"])
            tol = 1e-9 * max(1.0, abs(m or 0))
            r = {**r, "value": None if m is None else (m - tol if r["op"] == "gte" else m + tol if r["op"] == "lte" else m)}
            if r["value"] is None:
                v = None
        details[r["id"]] = "missing" if v is None else ("pass" if _passes(v, r) else "fail")
    got = list(details.values())
    if config.get("combine") == "any":
        key = "pass" if "pass" in got else ("incomplete" if "missing" in got else "fail")
    else:
        key = "fail" if "fail" in got else ("incomplete" if "missing" in got else "pass")
    label, color = {"pass": ("Pass", "green"), "fail": ("Fail", "red"), "incomplete": ("Incomplete – value missing", "grey")}[key]
    return {"key": key, "label": label, "color": color, "details": details}


# ----------------------------------------------------------------------- dynamic (mean-based) status
# Stage 4 and Stage 5 are judged against the mean of each metric column over the samples currently in the
# run: a value below its column mean is a Fail, otherwise a Pass; any failing metric fails the sample.
# Nothing is stored — means and automatic statuses are recomputed from the data on every request, so they
# follow every upload / edit. Only the hand-set overrides ({sample_id: "pass" | "fail"}) are stored, per stage.

HS_STATUS_METRICS = [  # the HS columns shown in the table (the calculated PCT_TARGET_BASES_0X is left out)
    "MEAN_TARGET_COVERAGE", "PCT_TARGET_BASES_20X", "PCT_TARGET_BASES_30X", "PCT_TARGET_BASES_50X",
    "PCT_TARGET_BASES_100X", "PCT_TARGET_BASES_1X", "PCT_PF_UQ_READS_ALIGNED", "PCT_EXC_MAPQ", "PCT_EXC_BASEQ",
    "PCT_EXC_DUPE", "PCT_OFF_BAIT", "PCT_SELECTED_BASES", "FOLD_ENRICHMENT",
]
_OVERRIDE_LABEL = {"pass": ("Pass", "green"), "fail": ("Fail", "red")}


def candidate_keys(stage: str) -> list[str]:
    """Every column that may count toward the stage's status."""
    if stage == "hs_metrics":
        return [k for k in HS_STATUS_METRICS if k in C.hs_metric_labels()]
    if stage == "vcf_qc":
        return [k for k in C.VCF_KEYS if k not in C.VCF_IF_GIVEN_KEYS]  # shown, never judged
    return []


def _status_keys(stage: str, exclude=()) -> list[str]:
    return [k for k in candidate_keys(stage) if k not in exclude]


def mean_config(stage: str, store: dict | None, exclude=()) -> dict | None:
    """{mode: "mean", means: {metric: mean}} from every numeric value in `store` ({sample_id: {metric: value}});
    each column is averaged on its own. None while the stage has no numeric data (no status then)."""
    means = {}
    for key in _status_keys(stage, exclude):
        vals = []
        for v in (store or {}).values():
            try:
                n = _num((v or {}).get(key))
            except (ValueError, TypeError):
                n = None
            if n is not None:
                vals.append(n)
        if vals:
            means[key] = sum(vals) / len(vals)
    return {"mode": "mean", "means": means} if means else None


def evaluate_mean(config: dict, values: dict | None, override: str | None = None) -> dict | None:
    if not values:
        return None
    details = {}
    for key, mean in config["means"].items():
        try:
            v = _num(values.get(key))
        except (ValueError, TypeError):
            v = None
        # the tolerance keeps a value equal to its mean (e.g. one sample, or identical samples) a Pass
        details[key] = "missing" if v is None else ("fail" if v < mean - 1e-9 * max(1.0, abs(mean)) else "pass")
    got = list(details.values())
    auto = "fail" if "fail" in got else ("incomplete" if "missing" in got else "pass")
    key = override if override in _OVERRIDE_LABEL else auto
    label, color = _OVERRIDE_LABEL[key] if key in _OVERRIDE_LABEL else ("Incomplete – value missing", "grey")
    # "manual" marks a hand-set status even when it happens to equal the automatic one
    return {"key": key, "label": label, "color": color, "details": details, "auto": auto,
            "manual": override in _OVERRIDE_LABEL}


# ----------------------------------------------------------------------- storage

def _path():
    return org_data_dir(current_org.get()) / "qc_rules.json"


def _read() -> dict:
    try:
        return json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def load(stage: str) -> dict | None:
    """The saved configuration of this stage, or None when nobody has configured it yet."""
    saved = _read().get(stage)
    if saved:
        cfg, errs = validate_and_build(stage, saved.get("config", {}))
        if cfg and not errs and (cfg.get("method") in ("mean", "none") or any(r["enabled"] for r in cfg["rules"])):
            return cfg
    return None


def uses_rules(cfg: dict | None) -> bool:
    return bool(cfg) and cfg.get("method") not in ("mean", "none") and cfg.get("mode") != "mean"


def is_none(stage: str) -> bool:
    """True when the stage was saved with no criteria on purpose (no status column, nothing validated)."""
    return (load(stage) or {}).get("method") == "none"


def active(stage: str, store: dict | None, exclude=()) -> dict | None:
    """What judges the stage: the saved rules, or the column means (chosen in Configure criteria, and the
    default while nothing is saved)."""
    cfg = load(stage)
    if cfg and cfg.get("method") == "none":
        return None
    if not uses_rules(cfg):
        return mean_config(stage, store, exclude)
    if any(r.get("ref") == "mean" for r in cfg["rules"]):  # some rules compare with a column mean
        cfg = {**cfg, "means": (mean_config(stage, store, exclude) or {}).get("means", {})}
    return cfg


def meta(stage: str) -> dict:
    s = _read().get(stage) or {}
    return {"updated_by": s.get("updated_by"), "updated_at": s.get("updated_at")}


def save(stage: str, config: dict, user_name: str):
    with _lock:
        all_ = _read()
        all_[stage] = {"config": config, "updated_by": user_name, "updated_at": datetime.utcnow().isoformat()}
        _path().write_text(json.dumps(all_, indent=2), encoding="utf-8")


def payload(stage: str) -> dict:
    """The saved rules of the stage (config None until someone configures them)."""
    cfg = load(stage)
    if cfg and cfg.get("method") == "none":  # "config" stays None so the dialog starts from an empty rule
        return {"stage": stage, "config": None, "none": True, "metrics": metrics(stage), "ops": OPS, **meta(stage)}
    return {"stage": stage, "config": cfg, "metrics": metrics(stage), "ops": OPS, **meta(stage)}


def mean_payload(stage: str, store: dict | None, exclude=()) -> dict:
    """What the UI needs for a mean-based stage: the column means (None until there is data)."""
    labels = {m["key"]: m["label"] for m in metrics(stage)}
    cfg = mean_config(stage, store, exclude)
    return {"stage": stage, "mode": "mean", "config": cfg,
            "metrics": [{"key": k, "label": labels.get(k, k)} for k in (cfg or {}).get("means", {})]}
