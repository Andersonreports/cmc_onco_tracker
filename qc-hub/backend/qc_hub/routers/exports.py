"""Files built in the browser (the Samples table export, viewer downloads) are sent here after the
download so they are kept on the shared drive like every other export (see shared_export)."""
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status

from .. import models
from ..config import MAX_UPLOAD_BYTES
from ..deps import get_current_user
from ..shared_export import export_target, save_export

router = APIRouter(prefix="/api/exports", tags=["exports"])

ALLOWED = (".xlsx", ".xls", ".csv", ".tsv", ".txt", ".pdf")


@router.post("")
async def keep_export(file: UploadFile = File(...), run_number: Optional[str] = Form(None),
                      _user: models.User = Depends(get_current_user)):
    """-> {saved: bool}. saved is false when no shared drive is configured for this organization."""
    name = file.filename or ""
    if not name.lower().endswith(ALLOWED):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Only Excel, CSV, text and PDF exports are kept")
    data = await file.read()
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "File too large")
    if export_target(name, run_number) is None:
        return {"saved": False}
    save_export(data, name, (run_number or "").strip() or None)
    return {"saved": True}
