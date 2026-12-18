"""One dedicated processing script per analysis type. To add Genome or Mito later: drop in a
module exposing `process(raw: bytes) -> {"before": {...}, "after": {...}}`, register it in
SCRIPTS, and flip `available` below. Nothing else (routes, UI cards) needs to change."""
from . import exome

SCRIPTS = {exome.ANALYSIS: exome.process}

ANALYSES = [
    {"id": "exome", "label": "Exome", "available": True},
    {"id": "genome", "label": "Genome", "available": False},
    {"id": "mito", "label": "Mito", "available": False},
]
