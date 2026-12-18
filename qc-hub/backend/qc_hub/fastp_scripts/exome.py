"""Exome Fastp script: one fastp HTML report -> one row of the Fastp summary.

A line-for-line Python port of `html2tsv-QC-stat.sh` (kept next to this file as the reference),
so it runs wherever the server runs (the shell script needs bash + GNU awk). Same rules:
tags stripped line by line; "total reads" / "Q30 bases" first match = BEFORE, last = AFTER;
"mean length before/after filtering" first/last; total data = reads(M) x read length / 1000 GB.
"""
import re
from decimal import Decimal

ANALYSIS = "exome"
LABEL = "Exome"


class ScriptError(Exception):
    pass


def _lines(raw: bytes) -> list[str]:
    text = raw.decode("utf-8", errors="replace")
    return [re.sub(r"<[^>]*>", " ", ln) for ln in text.split("\n")]


def _find(lines: list[str], label: str, occurrence: str):
    hits = [ln for ln in lines if label.lower() in ln.lower()]
    if not hits:
        return None
    return hits[0] if occurrence == "first" else hits[-1]


def _extract_value(lines, label, occurrence):
    """The shell script's extract_value: text after the last ':' (or after the label)."""
    line = _find(lines, label, occurrence)
    if line is None:
        raise ScriptError(f"'{label}' not found")
    line = line.rstrip("\r")
    if ":" in line:
        line = line[line.rfind(":") + 1:]
    else:
        line = re.sub(r"^.*" + re.escape(label) + r"\s*", "", line, flags=re.I)
    return line.strip().replace("&nbsp;", " ")


def _q30(lines, occurrence):
    line = _find(lines, "Q30 bases", occurrence)
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*%", line or "")
    if not m:
        raise ScriptError("Q30 percentage not found")
    return m.group(1) + "%"


def _read_length(value):
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(bp)?", value.strip(), re.I)
    if not m:
        raise ScriptError(f"Cannot understand read length: {value!r}")
    return f"{m.group(1)}{m.group(2) or 'bp'}"


def _reads_m(value: str) -> str:
    """fastp prints a bare count for small reads ("86"), "12.9 K", "82.38 M" or "1.2 G".
    Normalise to the "<millions with 6 decimals> M" form the rest of the app expects
    (a bare number is a raw read count, NOT millions — e.g. an NTC with 86 reads)."""
    m = re.fullmatch(r"([0-9]*\.?[0-9]+)\s*([KkMmGg]?)", value.strip().replace(",", ""))
    if not m:
        raise ScriptError(f"Cannot understand reads value: {value!r}")
    scale = {"": Decimal(1) / Decimal(10**6), "K": Decimal(1) / Decimal(10**3), "M": Decimal(1), "G": Decimal(10**3)}
    millions = Decimal(m.group(1)) * scale[m.group(2).upper()]
    return f"{millions.quantize(Decimal('0.000001'))} M"


def _gb(reads: str, length: str) -> str:
    m = re.fullmatch(r"([0-9]*\.?[0-9]+)([KkMmGg]?)", reads.strip().replace(",", "").replace(" ", ""))
    if not m:
        raise ScriptError(f"Cannot understand reads value: {reads!r}")
    millions = float(m.group(1)) * {"": 1, "K": 1e-3, "M": 1, "G": 1e3}[m.group(2).upper()]
    ln = re.search(r"[0-9]*\.?[0-9]+", length.replace(",", ""))
    if not ln:
        raise ScriptError(f"Cannot understand read length: {length!r}")
    return f"{millions * float(ln.group()) / 1000:.2f} GB"


def process(raw: bytes) -> dict:
    """Returns {"before": {reads, size, q30, total}, "after": {...}} exactly as the script prints them."""
    lines = _lines(raw)
    try:
        reads_b = _extract_value(lines, "total reads", "first")
        len_b = _extract_value(lines, "mean length before filtering", "first")
        reads_a = _extract_value(lines, "total reads", "last")
        len_a = _extract_value(lines, "mean length after filtering", "last")
    except ScriptError:
        raise ScriptError("Required Fastp metrics not found — is this a fastp HTML report?")
    reads_b, reads_a = _reads_m(reads_b), _reads_m(reads_a)
    len_b, len_a = _read_length(len_b), _read_length(len_a)
    q_b, q_a = _q30(lines, "first"), _q30(lines, "last")
    return {
        "before": {"reads": reads_b, "size": len_b, "q30": q_b, "total": _gb(reads_b, len_b)},
        "after": {"reads": reads_a, "size": len_a, "q30": q_a, "total": _gb(reads_a, len_a)},
    }
