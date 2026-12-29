from __future__ import annotations

import hashlib
import json
import os
import re
import ssl
import threading
import time
import urllib.error
import urllib.request
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path

from env_loader import load_backend_env
import genetics_auth_client

load_backend_env()

REPORTS_API_BASE = (os.getenv("REPORTS_API_BASE", "").strip().rstrip("/")
                    or genetics_auth_client.GENETICS_BASE_URL)
REPORTS_API_KEY = os.getenv("REPORTS_API_KEY", "").strip()
REPORTS_API_TIMEOUT = int(os.getenv("REPORTS_API_TIMEOUT", "15"))

def _env_path(name: str, default: str) -> str:
    return os.getenv(name, "").strip() or default


PATH_QUERY = _env_path("REPORTS_PATH_QUERY", "/genetics/get_sample_data_by_params")
PATH_LIST = _env_path("REPORTS_PATH_LIST", PATH_QUERY)
PATH_INSERT = _env_path("REPORTS_PATH_INSERT", "/genetics/insert_data")
PATH_UPDATE = _env_path("REPORTS_PATH_UPDATE", "/genetics/update_data")
PATH_BULK = _env_path("REPORTS_PATH_BULK", "/genetics/insert_bulk_data")


class ReportsAPIError(Exception):
    """Raised when the API is unreachable or returns an error.

    When status/body/content_type hold that answer verbatim so
    callers can pass it straight through instead of inventing one. They stay
    unset when nothing came back at all (unreachable, timed out, unconfigured).
    """

    def __init__(self, message: str, status: int | None = None,
                 body: str = "", content_type: str = ""):
        super().__init__(message)
        self.status = status
        self.body = body
        self.content_type = content_type


class ReportNotFound(ReportsAPIError):
    """Raised when a gen_id does not match any record."""


class ReportsAPIUnsupported(ReportsAPIError):
    """Raised for operations where API does not expose (e.g. delete)."""


def is_configured() -> bool:
    return bool(REPORTS_API_BASE)


_MESSAGE_KEYS = ("message", "error", "detail", "msg")


def error_message(body: str) -> str:
    """The API's own wording for a failure, or "" when its body carries none."""
    try:
        parsed = json.loads(body or "")
    except Exception:
        return ""
    if not isinstance(parsed, dict):
        return ""
    for key in _MESSAGE_KEYS:
        val = parsed.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _auth_header() -> str | None:
    if REPORTS_API_KEY:
        return f"Bearer {REPORTS_API_KEY}"
    token = genetics_auth_client.service_token()
    return f"Bearer {token}" if token else None


def _post(path: str, payload: dict | None = None, _retry: bool = True):
    if not is_configured():
        raise ReportsAPIError("REPORTS_API_BASE is not configured.")
    url = f"{REPORTS_API_BASE}{path}"
    headers = {"Content-Type": "application/json"}
    auth = _auth_header()
    if auth:
        headers["Authorization"] = auth
    data = json.dumps(payload if payload is not None else {}).encode()
    try:
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        ctx = ssl.create_default_context()
        with urllib.request.urlopen(req, timeout=REPORTS_API_TIMEOUT, context=ctx) as resp:
            body = resp.read().decode() or "null"
            return json.loads(body)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403) and _retry and not REPORTS_API_KEY:
            genetics_auth_client.service_token(force=True)
            return _post(path, payload, _retry=False)
        body = e.read().decode(errors="replace") if e.fp else ""
        raise ReportsAPIError(
            f"POST {path} failed ({e.code}): {body[:300]}",
            status=e.code, body=body,
            content_type=e.headers.get("Content-Type", "") if e.headers else "",
        ) from e
    except ReportsAPIError:
        raise
    except Exception as e:
        raise ReportsAPIError(f"POST {path} unreachable: {e}") from e


_LIST_KEYS = ("response", "sample_data", "data", "records", "rows", "result", "results")


def _records(resp) -> list[dict]:
    """Pull the record list out of whatever envelope API wraps it in."""
    if isinstance(resp, list):
        return [r for r in resp if isinstance(r, dict)]
    if not isinstance(resp, dict):
        return []
    for key in _LIST_KEYS:
        val = resp.get(key)
        if isinstance(val, list):
            return [r for r in val if isinstance(r, dict)]
        if isinstance(val, dict):
            nested = _records(val)
            if nested:
                return nested
    return []


FIELD_MAP = {
    "name":        "sample_name",
    "test":        "test_name",
    "gen_id":      "gen_id",
    "and_id":      "anderson_id",
    "client":      "client_name",
    "tat":         "tat",
    "rep_exp":     "repeat_expansion",
    "cnv_status":  "cnv_status",
    "analyst_raw": "analyze_by",
    "ana_date":    "analyze_date",
    "pri_rev":     "reviewer",
    "remarks":     "remarks",
    "report_release_date": "report_release_date",
    "received_date": "received_date",
    "history":     "history_writeup",
    "run_text":    "run_number",
    "bioinfo_time": "bioinfo_analysis_time",
}

_DATE_FIELDS = ("tat", "ana_date", "report_release_date", "received_date")

_NULLABLE_DATES = ("ana_date", "report_release_date", "received_date")

# Real DATE columns in IT's database, unlike the text dates above: they are
# sent as YYYY-MM-DD, which the database can't misread whatever its day/month
# order setting, and may come back as a UTC timestamp of local midnight.
_SQL_DATE_FIELDS = ("received_date",)

_LAB_TZ = timezone(timedelta(hours=5, minutes=30))   # India — where the lab's days begin

BOOL_MAP = {
    "is_priority":   "is_priority",
    "is_reanalysis": "is_re_analysis",
}

# Kept on this server, not in IT's database, which has no column for them.
_LOCAL_FIELDS = ("final", "couple_id")
# Fields that used to be local and now live in IT's database. A value still
# only in the local file is shown until the record is next saved, which moves
# it across (see migrate_received_dates.py to move them all at once).
_FORMERLY_LOCAL = ("received_date",)
_ATTRIBUTION_FIELDS = ("last_updated_by", "last_updated_at")
_OVERLAY_FIELDS = _LOCAL_FIELDS + _ATTRIBUTION_FIELDS

_ISO_DATE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})")

_BLANK_MARK = re.compile(r"^(?:[-‐-―−⬝.\s]+|na|n/a|nil|none|null)$", re.I)


def _is_blank(value) -> bool:
    return bool(_BLANK_MARK.match(str(value or "").strip())) or not str(value or "").strip()


def _date_norm(value) -> str:
    """Any incoming date -> DD-MM-YYYY.

    That is how dates are stored as strings in IT's database and how the
    tracker displays and submits them, so this is the one canonical format on
    both sides — no conversion happens anywhere else.
    """
    s = str(value or "").strip().strip("()").strip()
    if _is_blank(s):
        return ""
    m = _ISO_DATE.match(s)
    if m:
        return f"{m.group(3).zfill(2)}-{m.group(2).zfill(2)}-{m.group(1)}"
    parts = re.split(r"[-/._]", s)          # a few legacy rows use 30_05_26
    if len(parts) >= 3 and len(parts[0]) <= 2 and parts[0].isdigit():
        year = parts[2][:4]
        if len(year) == 2 and year.isdigit():   # legacy 2-digit years: 25 -> 2025
            year = f"20{year}"
        return f"{parts[0].zfill(2)}-{parts[1].zfill(2)}-{year}"
    return s


_date_in = _date_norm
_date_out = _date_norm

_ISO_STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T")


def _sql_date_in(value) -> str:
    """A DATE column value -> DD-MM-YYYY.

    A timestamp ("2026-12-04T18:30:00.000Z" is midnight 5 Dec in India) is
    read in the lab's timezone, so a server in a different zone from the
    database never shifts the date by a day.
    """
    s = str(value or "").strip()
    if _ISO_STAMP.match(s):
        try:
            stamp = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if stamp.tzinfo is not None:
                stamp = stamp.astimezone(_LAB_TZ)
            return stamp.strftime("%d-%m-%Y")
        except ValueError:
            pass
    return _date_norm(s)


def _sql_date_out(value) -> str | None:
    """Any incoming date -> YYYY-MM-DD for a DATE column, or None when blank
    or not a real date (sending one would make IT reject the whole record)."""
    s = _date_norm(value)
    if not s:
        return None
    try:
        return datetime.strptime(s, "%d-%m-%Y").strftime("%Y-%m-%d")
    except ValueError:
        print(f"[reports_client] not a date, left blank: {value!r}")
        return None


UNASSIGNED_RUN = 9999

# The tracker's own continuous Run-N numbering is always just "Run-<n>",
# optionally tagged with one of the sequencing-platform names that have long
# been part of it ("SURFseq- Run-102", "Genolab Run-102") — nothing else. Any
# other label is some
# other system's numbering track that starts over at small numbers of its
# own — a code could sit before "Run" (like "CMC-RUN-4") or between "Run"
# and the number (like "Run-CAG-005A"), and more such codes will keep
# showing up as new run types are added. Any of them would otherwise parse
# to a bare small number and collide with the tracker's real early runs,
# wrongly auto-releasing it via the pre-54 legacy rule below even with no
# report_release_date. Rather than hard-coding every new code by name, each
# foreign scheme (the label with its digits and separators stripped out)
# gets its own offset derived from its own name, keeping it well outside
# the legacy range and distinct from every other foreign scheme.
# A batch letter ("147B") is still tracker run 147. Lettered runs below the
# release-date cutoff (54) stay foreign, so they are never auto-released.
_NATIVE_RUN_RE = re.compile(r"^(?:(?:surf[\s_-]*seq|genolab)[\s_-]*)?run[\s_-]*(\d+)([a-z]?)$", re.IGNORECASE)
_FIRST_RUN_WITH_RELEASE_DATES = 54
_FOREIGN_RUN_BASE_OFFSET = 1_000_000
_NON_SCHEME_CHARS = re.compile(r"[\d\s\-_.]+")


def _run_number(run_text: str) -> int:
    """Last number in the run label, e.g. 'SURFseq- Run-102' -> 102."""
    text = str(run_text or "").strip()
    native = _NATIVE_RUN_RE.match(text)
    if native and (not native.group(2) or int(native.group(1)) >= _FIRST_RUN_WITH_RELEASE_DATES):
        return int(native.group(1))
    nums = re.findall(r"\d+", text)
    if not nums:
        return UNASSIGNED_RUN
    scheme = _NON_SCHEME_CHARS.sub("", text).lower() or "other"
    bucket = zlib.crc32(scheme.encode()) % 1000
    return _FOREIGN_RUN_BASE_OFFSET * (1 + bucket) + int(nums[-1])


def report_id(rec: dict) -> str:
    """IT's numeric primary key, falling back to gen_id on odd records."""
    raw = rec.get("id")
    if raw not in (None, ""):
        return str(raw).strip()
    for key in ("gen_id", "anderson_id", "sample_name"):
        val = str(rec.get(key) or "").strip()
        if val:
            return val
    return ""


def _to_app(rec: dict, overlay: dict | None = None) -> dict:
    row: dict = {}
    for app_key, it_key in FIELD_MAP.items():
        val = rec.get(it_key)
        if app_key in _SQL_DATE_FIELDS:
            row[app_key] = _sql_date_in(val)
        elif app_key in _DATE_FIELDS:
            row[app_key] = _date_in(val)
        else:
            row[app_key] = "" if val is None else str(val).strip()
    for app_key, it_key in BOOL_MAP.items():
        row[app_key] = bool(rec.get(it_key))

    row["visible"] = bool(rec.get("visible", True))
    row["id"] = report_id(rec)
    row["run_number"] = _run_number(row["run_text"])
    row["last_updated_by"] = str(rec.get("last_updated_by") or "").strip()
    row["last_updated_at"] = str(rec.get("last_updated_at") or "").strip()

    raw = row["analyst_raw"]
    bracket = re.search(r"\(([^)]+)\)", raw)
    row["assign_date"] = bracket.group(1).strip() if bracket else ""
    row["analyst"] = re.sub(r"\s*\([^)]*\)", "", raw).strip()
    row["sno"] = ""

    if overlay is None:
        local = _overlay_get(row["id"])
    else:
        local = overlay.get(row["id"]) if row["id"] else None
        local = local if isinstance(local, dict) else {}
    for f in _LOCAL_FIELDS:
        row[f] = local.get(f, "")
    for f in _FORMERLY_LOCAL:
        if not row.get(f) and local.get(f):
            row[f] = _date_norm(local[f])
    for f in _ATTRIBUTION_FIELDS:
        if local.get(f):
            row[f] = local[f]
    return row


def _clean(value) -> str:
    """A placeholder dash means absent; API should get an empty string."""
    s = str(value or "").strip()
    return "" if _is_blank(s) else s


UNKNOWN_USER = "Tracker"


def _timestamp() -> str:
    """UTC in the millisecond ISO form API's own records come back in."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _to_it(row: dict, record_id: str = "") -> dict:
    rec: dict = {}
    for app_key, it_key in FIELD_MAP.items():
        val = row.get(app_key, "")
        if app_key not in _DATE_FIELDS:
            rec[it_key] = _clean(val)
            continue
        if app_key in _SQL_DATE_FIELDS:
            rec[it_key] = _sql_date_out(val)
            continue
        out = _date_out(val)
        rec[it_key] = (out or None) if app_key in _NULLABLE_DATES else out
    for app_key, it_key in BOOL_MAP.items():
        rec[it_key] = bool(row.get(app_key))

    rec["visible"] = bool(row.get("visible", True))

    who = str(row.get("last_updated_by") or "").strip() or UNKNOWN_USER
    rec["last_updated_by"] = who
    rec["last_updated_at"] = _timestamp()

    key = str(record_id or row.get("id") or "").strip()
    if key.isdigit():
        rec["id"] = int(key)
    else:
        rec["created_by"] = who
        rec["created_at"] = rec["last_updated_at"]
    return rec


_OVERLAY_PATH = Path(_env_path(
    "REPORTS_OVERLAY_PATH", str(Path(__file__).parent / "tracker_local_fields.json")))
_overlay_lock = threading.Lock()
_overlay_cache: dict | None = None
_overlay_mtime: float | None = None


def _overlay_all() -> dict:
    """Reload whenever the file has changed since this process last read it, so a
    write from another gunicorn worker is picked up instead of staying invisible
    to this one for the life of the process."""
    global _overlay_cache, _overlay_mtime
    try:
        mtime = _OVERLAY_PATH.stat().st_mtime
    except OSError:
        mtime = None
    if _overlay_cache is None or mtime != _overlay_mtime:
        try:
            _overlay_cache = json.loads(_OVERLAY_PATH.read_text() or "{}")
        except Exception:
            _overlay_cache = {}
        _overlay_mtime = mtime
    return _overlay_cache


def _overlay_get(key: str) -> dict:
    if not key:
        return {}
    val = _overlay_all().get(key)
    return val if isinstance(val, dict) else {}


def _overlay_set(key: str, row: dict) -> None:
    """Persist the overlay fields for one record, dropping empty entries."""
    global _overlay_mtime
    if not key:
        return
    entry = {f: str(row.get(f) or "").strip() for f in _OVERLAY_FIELDS}
    with _overlay_lock:
        data = _overlay_all()
        if any(entry.values()):
            data[key] = entry
        else:
            data.pop(key, None)
        try:
            tmp = _OVERLAY_PATH.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, indent=2))
            tmp.replace(_OVERLAY_PATH)
            _overlay_mtime = _OVERLAY_PATH.stat().st_mtime
        except Exception as e:
            print(f"[reports_client] could not write overlay {_OVERLAY_PATH}: {e}")


def status() -> dict:
    if not is_configured():
        return {"reachable": False, "base_url": None,
                "error": "REPORTS_API_BASE not configured"}
    try:
        _post(PATH_LIST, {"sample_data": {}})
        return {"reachable": True, "base_url": REPORTS_API_BASE}
    except ReportsAPIError as e:
        return {"reachable": False, "base_url": REPORTS_API_BASE, "error": str(e)}


def list_reports() -> list[dict]:
    """visible=False is API's own soft delete, set from their side. The tracker
    never sets it and shows a called-off sample by its remarks instead, but it
    still honours a row they have hidden.

    Always read fresh: the save paths rebuild whole records from this, so it
    must never serve a stale copy. Polling goes through list_snapshot()."""
    records = _records(_post(PATH_LIST, {"sample_data": {}}))
    overlay = _overlay_all()          # once for the whole list, not per record
    return [_to_app(rec, overlay) for rec in records if rec.get("visible", True)]


# Every open tracker tab polls the full list every 30 s. One serialized copy
# is shared by all of them for LIST_CACHE_SECONDS, so N tabs polling together
# cost one call to IT instead of N, and its ETag lets a tab that is already up
# to date get an empty 304 back. A save in this process drops the copy; the
# page asks for ?fresh=1 right after its own saves, which covers a save that
# was handled by the other gunicorn worker.
LIST_CACHE_SECONDS = float(_env_path("REPORTS_LIST_CACHE_SECONDS", "10"))
_list_lock = threading.Lock()
_list_cache: dict = {"at": 0.0, "body": b"", "etag": ""}
_list_writes = 0


def invalidate_list_cache() -> None:
    global _list_writes
    _list_writes += 1
    _list_cache["at"] = 0.0


def _cached_list(max_age: float) -> tuple[bytes, str] | None:
    c = _list_cache
    if max_age > 0 and c["body"] and time.monotonic() - c["at"] < max_age:
        return c["body"], c["etag"]
    return None


def list_snapshot(max_age: float = 0.0) -> tuple[bytes, str]:
    """(JSON body, ETag) of the list, reusing a copy up to max_age seconds old.

    Requests that arrive while a fetch is in flight wait for it and share its
    result instead of each starting their own.
    """
    hit = _cached_list(max_age)
    if hit:
        return hit
    with _list_lock:
        hit = _cached_list(max_age)
        if hit:
            return hit
        started, writes = time.monotonic(), _list_writes
        body = json.dumps(list_reports(), ensure_ascii=False, separators=(",", ":")).encode()
        etag = '"' + hashlib.blake2b(body, digest_size=16).hexdigest() + '"'
        if writes == _list_writes:    # a save landing mid-fetch may be missing from it
            _list_cache.update(at=started, body=body, etag=etag)
        return body, etag


def get_report(report_id_: str) -> dict | None:
    """Single record, used to rebuild a full row before a whole-record update."""
    for rec in _records(_post(PATH_QUERY, {"sample_data": {"id": report_id_}})):
        if report_id(rec) == str(report_id_):
            return _to_app(rec)
    return None


def _run_key(run_text) -> str:
    """One run however it was typed: "RUN -136A" and "Run - 136A" match."""
    return re.sub(r"[\s_-]+", "", str(run_text or "")).lower()


def _earlier_runs() -> set[str]:
    """Runs that already had samples before today — read before an upload, so
    the team leads can be told it added to an existing run. Best-effort."""
    try:
        today = datetime.now(_LAB_TZ).strftime("%d-%m-%Y")
        return {_run_key(r.get("run_number"))
                for r in _records(_post(PATH_LIST, {"sample_data": {}}))
                if _sql_date_in(r.get("created_at")) != today}
    except Exception as e:
        print(f"[reports_client] existing runs not read: {e}")
        return set()


def create_report(payload: dict) -> dict:
    rec = _to_it(payload)
    earlier = _earlier_runs()
    invalidate_list_cache()
    resp = _post(PATH_INSERT, {"sample_data": rec})
    invalidate_list_cache()           # and again, for a poll that read mid-save
    row = dict(payload)
    row["last_updated_at"] = rec["last_updated_at"]
    gen_id = str(payload.get("gen_id") or "").strip()
    row["id"] = ""
    if gen_id:
        matches = [r for r in _records(_post(PATH_QUERY, {"sample_data": {"gen_id": gen_id}}))
                   if str(r.get("gen_id") or "").strip() == gen_id]
        if matches:
            row["id"] = report_id(max(matches, key=lambda r: int(str(r.get("id") or 0))))
    _overlay_set(row["id"], row)
    row["_response"] = resp if isinstance(resp, dict) else {}
    _notify([(row, "", row.get("pri_rev", ""))])
    _notify_uploads([row], earlier)
    _notify_flags([(row, "", row.get("remarks", ""))])
    return row


_PRESERVED = ("bioinfo_time",)


def update_report(report_id_: str, payload: dict) -> dict | None:
    if not str(report_id_ or "").strip().isdigit():
        return None

    payload = dict(payload)
    if any(not str(payload.get(f) or "").strip() for f in _PRESERVED):
        current = get_report(report_id_)
        if current:
            for f in _PRESERVED:
                if not str(payload.get(f) or "").strip():
                    payload[f] = current.get(f, "")

    rec = _to_it(payload, record_id=report_id_)
    if not rec.get("id"):
        return None
    invalidate_list_cache()
    resp = _post(PATH_UPDATE, {"sample_data": rec})
    invalidate_list_cache()           # and again, for a poll that read mid-save
    print(f"[reports_client] {PATH_UPDATE} response for id={report_id_}: {resp}")
    payload["last_updated_at"] = rec["last_updated_at"]
    _overlay_set(report_id_, payload)
    row = dict(payload)
    row["id"] = report_id_
    return row


def _notify(changes: list[tuple[dict, str, str]]) -> None:
    try:
        import exome_notifications
        exome_notifications.record_reviewer_changes(changes)
    except Exception as e:
        print(f"[reports_client] notification not recorded: {e}")


def _notify_uploads(rows: list[dict], earlier: set[str]) -> None:
    try:
        import exome_notifications
        existing = {r.get("run_text") for r in rows if _run_key(r.get("run_text")) in earlier}
        exome_notifications.record_run_uploads(rows, {str(t or "").strip() for t in existing})
    except Exception as e:
        print(f"[reports_client] upload notification not recorded: {e}")


def _notify_flags(changes: list[tuple[dict, str, str]]) -> None:
    """changes: (row, old remark, new remark) — alert leads to QC-fail / MCC-
    positive / repeat-sample remarks the moment one is newly set on a sample."""
    try:
        import exome_notifications
        exome_notifications.record_flag_remarks(changes)
    except Exception as e:
        print(f"[reports_client] flag notification not recorded: {e}")


def bulk_add(reports: list[dict]) -> int:
    if not reports:
        return 0
    recs = [_to_it(r) for r in reports]
    earlier = _earlier_runs()
    invalidate_list_cache()
    _post(PATH_BULK, {"sample_data": recs})
    invalidate_list_cache()           # and again, for a poll that read mid-save
    _notify([(r, "", r.get("pri_rev", "")) for r in reports])
    _notify_uploads(reports, earlier)
    _notify_flags([(r, "", r.get("remarks", "")) for r in reports])

    for r, rec in zip(reports, recs):
        r["last_updated_at"] = rec["last_updated_at"]
    pending = {str(r.get("gen_id") or "").strip(): r for r in reports
               if any(str(r.get(f) or "").strip() for f in _OVERLAY_FIELDS)}
    if pending:
        try:
            for rec in _records(_post(PATH_LIST, {"sample_data": {}})):
                gen_id = str(rec.get("gen_id") or "").strip()
                if gen_id in pending:
                    _overlay_set(report_id(rec), pending.pop(gen_id))
        except ReportsAPIError as e:
            print(f"[reports_client] bulk_add: clinical reviewers not stored: {e}")
    return len(reports)


_EDIT_FIELDS = ("rep_exp", "tat", "received_date")


def bulk_edit(rows: list[dict], who: str) -> dict:
    """Day-2 pass: match each row to an already-created sample by Gen ID (or
    Anderson ID when Gen ID doesn't match), updating only the edit fields the
    row actually carries (Repeat Expansion / TAT / Received Date). Rows with no match are reported back, not silently
    dropped, since the sheet may have a typo'd or not-yet-created id.
    """
    if not rows:
        return {"count": 0, "unmatched": []}

    existing = list_reports()
    by_gen_id = {str(r.get("gen_id") or "").strip(): r
                 for r in existing if str(r.get("gen_id") or "").strip()}
    by_and_id: dict[str, list[dict]] = {}
    for r in existing:
        aid = str(r.get("and_id") or "").strip()
        if aid:
            by_and_id.setdefault(aid, []).append(r)

    count = 0
    unmatched = []
    for row in rows:
        gen_id = str(row.get("gen_id") or "").strip()
        and_id = str(row.get("and_id") or "").strip()

        match = by_gen_id.get(gen_id) if gen_id else None
        if match is None and and_id:
            candidates = by_and_id.get(and_id) or []
            match = candidates[0] if len(candidates) == 1 else None

        if match is None:
            unmatched.append({"gen_id": gen_id, "and_id": and_id})
            continue

        changes = {f: str(row.get(f) or "").strip()
                   for f in _EDIT_FIELDS if str(row.get(f) or "").strip()}
        if not changes:
            continue

        update_report(match["id"], {**match, **changes, "last_updated_by": who})
        count += 1

    return {"count": count, "unmatched": unmatched}


def _patch_many(id: list[str], changes: dict) -> int:
    """Apply the same change to a batch of records.

    API only accepts whole records, so each one has to be read before it can be
    written. One list read covers the whole batch instead of a lookup per id,
    which halves the round trips — allocation hands over a full run at a time.
    """
    if not id:
        return 0
    wanted = {str(i) for i in id}
    stored = {row["id"]: row for row in list_reports() if row["id"] in wanted}

    count = 0
    moved = []
    flagged = []
    for id_ in id:
        row = stored.get(str(id_))
        if row is None:
            continue
        before = row.get("pri_rev", "")
        before_remarks = row.get("remarks", "")
        row.update(changes)
        update_report(str(id_), row)
        moved.append((dict(row), before, row.get("pri_rev", "")))
        flagged.append((dict(row), before_remarks, row.get("remarks", "")))
        count += 1
    _notify(moved)
    _notify_flags(flagged)
    return count


def bulk_reviewer(id: list[str], pri_rev: str, who: str) -> int:
    return _patch_many(id, {"pri_rev": pri_rev, "last_updated_by": who})


def bulk_received(id: list[str], received_date: str, who: str) -> int:
    return _patch_many(id, {"received_date": received_date, "last_updated_by": who})


def bulk_apply(id: list[str], changes: dict, who: str) -> int:
    return _patch_many(id, {**changes, "last_updated_by": who})
