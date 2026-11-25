"""Team roster for the Germline Exome tracker, editable from the tracker UI.

Stored as a JSON file next to this module (like exome_notifications.json).
Until an admin saves a roster, load() returns None and the frontend falls back
to its built-in DEFAULT_TEAMS, so the defaults live in exactly one place.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path

_PATH = Path(os.getenv("EXOME_TEAMS_PATH", "").strip()
             or Path(__file__).parent / "exome_teams.json")
_lock = threading.Lock()


def load() -> list[dict] | None:
    try:
        data = json.loads(_PATH.read_text(encoding="utf-8") or "null")
    except FileNotFoundError:
        return None
    except Exception:
        return None
    return data if isinstance(data, list) else None


def save(teams: list[dict]) -> None:
    with _lock:
        tmp = _PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(teams, indent=2), encoding="utf-8")
        tmp.replace(_PATH)
