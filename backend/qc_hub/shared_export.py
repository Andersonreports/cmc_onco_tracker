"""The shared network drive: approved documents and every exported file, one folder per run.

When a head approves the consolidated Excel or the consolidated PDF, that file is copied to
    <export dir>/<run number>/<file name>
e.g. \\\\192.168.2.37\\ngs qc hub\\run135a\\run135a_consolidated.xlsx.

The export dir is set per organization in backend/.env: NGS_EXPORT_DIR for NGS, CMC_EXPORT_DIR
for CMC, ... Use the network path, written with forward slashes (NGS_EXPORT_DIR=//192.168.2.37/ngs qc hub:
backslashes get eaten when .env is read), not a mapped drive letter like Y: (drive letters belong
to one Windows login, and the backend may run under another account). Unset = no copies.

Every file a user downloads (stage Excel, full consolidated Excel, reports, PDFs ...) is kept too,
see save_export: <run>/downloads/<file>, or reports/<file> for reports not about one run.

The copy is a best-effort extra: the run's own stored file stays the record. A failure never
undoes the approval; the caller tells the Primary Team so someone can copy the file by hand.
"""
import logging
import os
import re
import shutil
import threading
from pathlib import Path
from typing import Optional

from .tenancy import current_org

log = logging.getLogger(__name__)

# The head-review step -> the upload step that holds the document it approves.
APPROVED_DOCUMENT = {"excel_head_review": "excel_uploaded", "pdf_head_review": "pdf_uploaded"}


def export_dir() -> Optional[Path]:
    """The shared folder of the current request's organization, or None when not configured."""
    value = os.environ.get(f"{current_org.get().upper()}_EXPORT_DIR", "").strip()
    return Path(value) if value else None


def _safe(name: str) -> str:
    """A file / folder name Windows accepts (no \\ / : * ? " < > |, no trailing dots or spaces)."""
    return re.sub(r'[\\/:*?"<>|]+', "_", str(name)).strip().rstrip(". ") or "unnamed"


def _approved_attachment(run, upload_stage: str):
    """The newest file submitted at the upload step (the one the head just approved)."""
    from .sheet_ingest import looks_like_excel
    is_doc = (lambda n: n.lower().endswith(".pdf")) if upload_stage == "pdf_uploaded" else looks_like_excel
    atts = [a for h in run.history if h.stage_id == upload_stage and h.action == "completed"
            for a in h.attachments if is_doc(a.filename) and Path(a.stored_path).exists()]
    return max(atts, key=lambda a: a.created_at) if atts else None


def copy_approved(run, review_stage: str) -> Optional[str]:
    """Copy the document approved at `review_stage` to the shared drive.
    Returns None when done (or not configured / nothing to copy), else a short error message."""
    root = export_dir()
    upload_stage = APPROVED_DOCUMENT.get(review_stage)
    if root is None or upload_stage is None:
        return None
    att = _approved_attachment(run, upload_stage)
    if att is None:
        return None
    dest = root / _safe(run.run_number) / _safe(Path(att.filename).name)
    tmp = dest.with_name(dest.name + ".partial")
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        # Write next to the target, then swap it in, so the drive never shows a half-copied file.
        shutil.copyfile(att.stored_path, tmp)
        os.replace(tmp, dest)
    except OSError as e:
        log.warning("Could not copy %s to the shared drive (%s): %s", att.filename, dest, e)
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return f"{att.filename} could not be copied to the shared drive ({dest.parent}): {e.strerror or e}"
    log.info("Copied %s to %s", att.filename, dest)
    return None


# ----------------------------------------------------------------------- every exported file

def export_target(filename: str, run_number: Optional[str] = None) -> Optional[Path]:
    """Where an exported (downloaded) file is kept on the shared drive, or None when not configured:
    <export dir>/<run>/downloads/<file> for a run's files (kept apart from the approved copies in
    <run>/), <export dir>/reports/<file> for reports that are not about one run. Same name = replaced."""
    root = export_dir()
    if root is None:
        return None
    folder = root / _safe(run_number) / "downloads" if run_number else root / "reports"
    return folder / _safe(Path(str(filename)).name)


def _write(dest: Path, data: bytes) -> Optional[str]:
    tmp = dest.with_name(dest.name + ".partial")
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_bytes(data)
        os.replace(tmp, dest)
    except OSError as e:
        log.warning("Could not save %s to the shared drive: %s", dest, e)
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return f"{dest.name} could not be saved to the shared drive ({dest.parent}): {e.strerror or e}"
    log.info("Saved export %s", dest)
    return None


def save_export(data: bytes, filename: str, run_number: Optional[str] = None, wait: bool = False) -> Optional[str]:
    """Keep a copy of a file the user just downloaded on the shared drive. By default it is written in
    the background, so a slow or unreachable drive never holds up the download (failures are logged).
    wait=True writes now and returns the error message, if any."""
    dest = export_target(filename, run_number)  # resolved here: the org is known only inside the request
    if dest is None or not data:
        return None
    if wait:
        return _write(dest, data)
    threading.Thread(target=_write, args=(dest, bytes(data)), daemon=True, name="shared-drive-export").start()
    return None
