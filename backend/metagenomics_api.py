"""Metagenomics Sample Tracker: a read-only view of the lab's Google Sheets.

Came from the standalone "Metagenomics sample tracking" app. metagenomics_sheets.py reads the sheets and is
that app's sheets.py unchanged; this module puts it behind the tracker login. The links to the sheets open
patient data, so they live in metagenomics_sheets.json, which is never committed.
"""
import gzip
import json
import os
import threading
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response

from auth import COOKIE_NAME, read_session
import access
import metagenomics_sheets

TRACKER_KEY = "metagenomics"
CONFIG_PATH = Path(os.getenv("METAGENOMICS_SHEETS_PATH", "").strip()
                   or Path(__file__).parent / "metagenomics_sheets.json")

_source = None
_lock = threading.Lock()


def require_tracker_access(request: Request) -> dict:
    sess = read_session(request.cookies.get(COOKIE_NAME))
    if not sess:
        raise HTTPException(status_code=401, detail="Please sign in.")
    if not access.can_open_tracker(sess.get("acc"), TRACKER_KEY):
        raise HTTPException(status_code=403, detail="This tracker is not available for your role.")
    return sess


router = APIRouter(prefix="/metagenomics/api", dependencies=[Depends(require_tracker_access)])


def source():
    """The sheets reader, made on first use and tried again until its settings file is right."""
    global _source
    with _lock:
        if _source is None:
            try:
                _source = metagenomics_sheets.SheetSource(CONFIG_PATH)
            except FileNotFoundError:
                raise HTTPException(503, "The Google Sheets are not set up on this server: "
                                         f"{CONFIG_PATH.name} is missing.")
            except Exception as e:
                print(f"[metagenomics] {CONFIG_PATH.name}: {type(e).__name__}: {e}")
                raise HTTPException(503, f"{CONFIG_PATH.name} on this server is not valid.")
        return _source


@router.get("/sheet")
def get_sheet(request: Request, refresh: bool = False):
    body = json.dumps(source().get(force=refresh)).encode()
    headers = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
    # Large and mostly repeated text, so it shrinks a lot.
    if "gzip" in request.headers.get("accept-encoding", ""):
        body = gzip.compress(body, 5)
        headers["Content-Encoding"] = "gzip"
    return Response(body, media_type="application/json", headers=headers)
