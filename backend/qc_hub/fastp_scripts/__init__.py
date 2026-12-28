"""One processing script per data type. To add Genome or Mito later: drop in a module exposing
`process(raw: bytes) -> {"before": {...}, "after": {...}}`, register it in SCRIPTS and give it thresholds.

The type is never picked by hand. A fastp report does not say what was sequenced, so it is read from the
sample's Test name in Sample Info."""
import re

from . import exome

SCRIPTS = {exome.ANALYSIS: exome.process}
LABELS = {"exome": "Exome", "genome": "Genome", "mito": "Mito"}


def detect(test_name) -> str:
    """"exome" (also panels, screening, exome + mitochondrial genome, and no Test at all), "mito" or "genome"."""
    t = str(test_name or "").lower()
    if "exome" in t:
        return "exome"
    if "mito" in t:
        return "mito"
    return "genome" if re.search(r"genome|\bwgs\b", t) else "exome"
