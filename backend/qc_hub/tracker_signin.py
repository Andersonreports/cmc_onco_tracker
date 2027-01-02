"""Sign-in for the QC Hub, which now runs inside the Onco Tracker.

The tracker is the one place people log in. When someone opens one of the four QC Hub cards
there, the tracker's own page route calls sign_in() below with the role it already knows from
the person's tracker session. We find or create that person's Hub account in the lab the card
belongs to and answer with a small page that stores the Hub session and moves on. There is no
password, no hand-off token and no shared secret: the caller is the tracker itself, in-process.
"""
import json
import secrets

from fastapi import HTTPException, status
from fastapi.responses import HTMLResponse

from . import models, schemas
from .database import SessionLocal
from .routers.auth import VSW_ROLES
from .security import create_access_token, hash_password
from .tenancy import current_org

DEFAULT_ORG = "ngs"

# Tracker access role -> Hub workflow role, for each lab (the Hub's NGS = Anderson, CMC = Ranipet).
# A role only opens the lab it belongs to; the admin (who is the Bioinfo Team Lead)
# and Anderson's Primary Team Lead open both. Anderson's other team leads and members have no Hub access.
ROLE_MAPS = {
    "ngs": {
        "admin": "bioinfo_head",
        "and-bioinfo-primary-lead": "primary_head",
        "and-bioinfo-primary": "primary_team",
        "qc-wetlab": "wetlab",
    },
    "cmc": {
        "admin": "bioinfo_head",
        "and-bioinfo-primary-lead": "primary_head",  # Anderson's Primary Team Lead works in both labs
        "cmc-lead": "primary_head",
        "cmc-primary": "primary_team",
        "cmc-wetlab": "wetlab",
    },
}

# When a person holds several tracker roles, the most powerful one wins.
_PRIORITY = ("bioinfo_head", "primary_head", "primary_team", "wetlab")


def hub_role_for(tracker_role: str, org: str = DEFAULT_ORG) -> str | None:
    role_map = ROLE_MAPS.get(org, {})
    parts = [p.strip() for p in str(tracker_role or "").replace(";", ",").split(",")]
    mapped = {role_map[p] for p in parts if p in role_map}
    for r in _PRIORITY:
        if r in mapped:
            return r
    return None


def _page(token: str, user: dict, dest: str, org: str) -> str:
    # The Hub session lives in sessionStorage (the keys the Hub's frontend reads: a lab suffix, and
    # "_vsw" for the VSWarehouse Monitor), so a small page on this origin stores it and moves on;
    # the token never sits in the address bar.
    sfx = "" if org == DEFAULT_ORG else f"_{org}"
    data = json.dumps({"t": token, "u": user, "d": dest, "s": sfx,
                       "v": user.get("role") in VSW_ROLES}).replace("<", "\\u003c")
    return (
        "<!doctype html><meta charset=utf-8><title>Opening QC Hub\u2026</title>"
        "<p style='font-family:sans-serif'>Opening the QC Hub\u2026</p>"
        f"<script>var s={data};sessionStorage.setItem('ngsqc_token'+s.s,s.t);"
        "sessionStorage.setItem('ngsqc_user'+s.s,JSON.stringify(s.u));"
        "sessionStorage.removeItem('ngsqc_acting_role'+s.s);"
        # VSWarehouse keeps its own copy of the session for the roles allowed to open it.
        "if(s.v){sessionStorage.setItem('ngsqc_token'+s.s+'_vsw',s.t);sessionStorage.setItem('ngsqc_user'+s.s+'_vsw',JSON.stringify(s.u));}"
        "location.replace(s.d);</script>"
    )


def sign_in(base: str, tracker_user: str, name: str, tracker_role: str, org: str, dest: str) -> HTMLResponse:
    """Start a Hub session for a person the tracker has already authenticated.

    base: where the Hub is mounted in the tracker (e.g. "/qc"); tracker_user: their tracker id;
    org: "ngs" or "cmc"; dest: "hub" or "vsw". Raises HTTPException when their role does not
    open that lab (or the VSWarehouse Monitor)."""
    if org not in ROLE_MAPS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Unknown lab.")
    role = hub_role_for(tracker_role, org)
    username = str(tracker_user or "").strip().lower()
    to_vsw = dest == "vsw"
    if not role or not username:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Your role does not have access to this QC Hub.")
    if to_vsw and role not in VSW_ROLES:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Your role does not have access to the VSWarehouse Monitor.")

    org_token = current_org.set(org)
    db = SessionLocal()
    try:
        login = f"tracker.{username}"
        full_name = (name or "").strip() or username
        user = db.query(models.User).filter(models.User.username == login).first()
        if user is None:
            # No usable password: this account can only be entered through the tracker.
            user = models.User(username=login, full_name=full_name, role=role,
                               password_hash=hash_password(secrets.token_urlsafe(32)))
            db.add(user)
        else:
            if not user.is_active:
                raise HTTPException(status.HTTP_403_FORBIDDEN, "This account has been disabled in the QC Hub.")
            # The tracker is the source of truth for name and role.
            user.role, user.full_name = role, full_name
        db.commit()
        db.refresh(user)
        user.real_role = user.role
        out = schemas.UserOut.model_validate(user).model_dump()
        token = create_access_token(user.id, org)
    finally:
        db.close()
        current_org.reset(org_token)
    return HTMLResponse(_page(token, out, f"{base}/{org}/vswarehouse" if to_vsw else f"{base}/{org}", org),
                        headers={"Cache-Control": "no-store"})
