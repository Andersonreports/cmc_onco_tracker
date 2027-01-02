"""Tracker -> QC Hub sign-in (runs in-process inside the tracker). Uses a throwaway data folder,
never the real database. Run from backend/:  <python> -m unittest discover -s qc_hub/tests -t . -v"""
import os
import tempfile
_tmp = tempfile.mkdtemp()
os.environ["NGS_DATA_DIR"] = os.path.join(_tmp, "ngs")
os.environ["CMC_DATA_DIR"] = os.path.join(_tmp, "cmc")
os.environ["NGS_EXPORT_DIR"] = ""
import json
import unittest

from fastapi import HTTPException

import qc_hub.main  # creates the throwaway databases
from qc_hub import models, tracker_signin as T
from qc_hub.database import SessionLocal
from qc_hub.security import decode_access_token
from qc_hub.tenancy import current_org


def session_of(html):
    return json.loads(html.split("var s=")[1].split(";sessionStorage")[0])


def go(role, sub="9000000001", org="ngs", dest="hub", name="Test Person"):
    """(status, body): sign_in either returns the page or raises."""
    try:
        return 200, T.sign_in("/qc", sub, name, role, org, dest).body.decode()
    except HTTPException as e:
        return e.status_code, e.detail


class TrackerSignInTest(unittest.TestCase):
    def test_role_mapping(self):
        for tracker, hub in [("admin", "bioinfo_head"), ("and-bioinfo-primary-lead", "primary_head"),
                             ("and-bioinfo-primary", "primary_team"), ("qc-wetlab", "wetlab")]:
            self.assertEqual(T.hub_role_for(tracker, "ngs"), hub)
        for tracker, hub in [("cmc-lead", "primary_head"), ("cmc-primary", "primary_team"),
                             ("cmc-wetlab", "wetlab"), ("admin", "bioinfo_head")]:
            self.assertEqual(T.hub_role_for(tracker, "cmc"), hub)
        self.assertIsNone(T.hub_role_for("and-bioinfo-member", "ngs"))
        self.assertEqual(T.hub_role_for("qc-wetlab,admin", "ngs"), "bioinfo_head")

    def test_good_sign_in(self):
        code, html = go("and-bioinfo-primary", sub="9000000002")
        self.assertEqual(code, 200)
        s = session_of(html)
        self.assertEqual((s["u"]["role"], s["u"]["username"]), ("primary_team", "tracker.9000000002"))
        self.assertEqual((s["d"], s["s"]), ("/qc/ngs", ""))
        tok = current_org.set("ngs")
        try:
            self.assertEqual(decode_access_token(s["t"], "ngs"), s["u"]["id"])
            self.assertIsNone(decode_access_token(s["t"], "cmc"))  # a session is only good in its own lab
        finally:
            current_org.reset(tok)

    def test_role_is_refreshed_on_next_entry(self):
        go("qc-wetlab", sub="9000000003")
        _, html = go("and-bioinfo-primary-lead", sub="9000000003")
        self.assertEqual(session_of(html)["u"]["role"], "primary_head")

    def test_cmc_lab_has_its_own_database_and_keys(self):
        code, html = go("cmc-primary", sub="9100000001", org="cmc")
        self.assertEqual(code, 200)
        s = session_of(html)
        self.assertEqual((s["d"], s["s"], s["u"]["role"]), ("/qc/cmc", "_cmc", "primary_team"))
        for org, expect in (("cmc", True), ("ngs", False)):
            tok = current_org.set(org)
            try:
                db = SessionLocal()
                self.assertEqual(db.query(models.User).filter_by(username="tracker.9100000001").first() is not None, expect)
                db.close()
            finally:
                current_org.reset(tok)

    def test_a_role_cannot_cross_labs(self):
        self.assertEqual(go("cmc-lead", "9100000002", org="ngs")[0], 403)
        self.assertEqual(go("and-bioinfo-primary", "9100000003", org="cmc")[0], 403)
        self.assertEqual(go("and-bioinfo-primary-lead", "9100000009", org="cmc")[0], 200)  # Primary Team Leads open both
        self.assertEqual(go("admin", "9100000004", org="nowhere")[0], 400)
        self.assertEqual(go("admin", "9100000005", org="cmc")[0], 200)  # admin opens both

    def test_vswarehouse_destination(self):
        code, html = go("cmc-lead", "9100000006", org="cmc", dest="vsw")
        s = session_of(html)
        self.assertEqual((code, s["d"], s["v"]), (200, "/qc/cmc/vswarehouse", True))
        self.assertEqual(go("cmc-wetlab", "9100000007", org="cmc", dest="vsw")[0], 403)  # wet lab: no VSW
        self.assertEqual(session_of(go("and-bioinfo-primary", "9100000008", dest="vsw")[1])["d"], "/qc/ngs/vswarehouse")

    def test_no_role_no_entry(self):
        for role in ("and-bioinfo-member", "and-bioinfo-lead", "and-bioinfo"):
            self.assertEqual(go(role, "9000000005")[0], 403)
        self.assertEqual(go("cmc", "9000000006")[0], 403)
        self.assertEqual(go("admin", "")[0], 403)


if __name__ == "__main__":
    unittest.main()
