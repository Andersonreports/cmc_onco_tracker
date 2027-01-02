"""Who reaches the QC Hub through the tracker, and that role changes reach people already signed in.
Uses a throwaway accounts file and data folder, never the real ones."""
import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_tmp = tempfile.mkdtemp()
os.environ["NGS_DATA_DIR"] = os.path.join(_tmp, "ngs")
os.environ["CMC_DATA_DIR"] = os.path.join(_tmp, "cmc")
os.environ["NGS_EXPORT_DIR"] = ""

import access
import auth
import backend
import metagenomics_api
import role_store

MOBILE = "9000000101"
NGS = ["/germline-qc/", "/vsw-ngs/"]
CMC = ["/germline-qc-cmc/", "/vsw-cmc/"]
ANDERSON = ["/anderson/", "/bioinfo/", "/exome-tracker/", "/clinical-history/", "/cmc-sample-tracking/",
            "/metagenomics/"]


class Reply:
    def __init__(self, messages):
        self.status_code = messages[0]["status"]
        self.headers = {k.decode().lower(): v.decode() for k, v in messages[0]["headers"]}
        self.text = b"".join(m.get("body", b"") for m in messages[1:]).decode("utf-8", "replace")


class SignedIn:  # get() and delete() take the Hub's own session too, as its screens send it
    """Calls the app directly as one signed-in browser."""
    def __init__(self, token):
        self.cookie = f"{auth.COOKIE_NAME}={token}".encode()

    def get(self, path, hub_token=None):
        return self.call("GET", path, hub_token)

    def delete(self, path, hub_token=None):
        return self.call("DELETE", path, hub_token)

    def call(self, method, path, hub_token):
        sent = []

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            sent.append(message)

        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
                 "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": b"", "root_path": "",
                 "headers": [(b"host", b"test"), (b"cookie", self.cookie)]
                 + ([(b"authorization", f"Bearer {hub_token}".encode())] if hub_token else []),
                 "client": ("127.0.0.1", 1), "server": ("test", 80)}
        asyncio.run(backend.app(scope, receive, send))
        return Reply(sent)


class AccessRolesTest(unittest.TestCase):
    def setUp(self):
        for p in (mock.patch.object(role_store, "_backend", "file"),
                  mock.patch.object(role_store, "ROLES_FILE", Path(tempfile.mkdtemp()) / "roles.json"),
                  mock.patch.object(role_store.db, "is_configured", lambda: False)):
            p.start()
            self.addCleanup(p.stop)
        role_store._role_cache.clear()
        self.addCleanup(role_store._role_cache.clear)

    def sign_in(self, role):
        role_store.set_role(MOBILE, role, "Test Person")
        return SignedIn(auth._sign_session(MOBILE, role))

    def opens(self, client, paths):
        return [p for p in paths if client.get(p).status_code == 200]

    def test_primary_team_has_all_anderson_trackers_and_the_ngs_hub_and_monitor(self):
        c = self.sign_in("and-bioinfo-primary")
        self.assertEqual(self.opens(c, ANDERSON + ["/qc-hub/"] + NGS + CMC), ANDERSON + ["/qc-hub/"] + NGS)
        self.assertTrue(access.can_open_coverage("and-bioinfo-primary"))
        self.assertIn('"role": "primary_team"', c.get("/germline-qc/").text)

    def test_primary_team_lead_and_admin_open_both_labs(self):
        for role, hub in (("and-bioinfo-primary-lead", "primary_head"), ("admin", "bioinfo_head")):
            c = self.sign_in(role)
            self.assertEqual(self.opens(c, ANDERSON + NGS + CMC), ANDERSON + NGS + CMC)
            for path in ("/germline-qc/", "/germline-qc-cmc/"):
                self.assertIn(f'"role": "{hub}"', c.get(path).text)
            self.assertEqual(c.get("/admin/").status_code == 200, role == "admin")

    def test_other_team_leads_and_members_keep_the_trackers_without_the_hub(self):
        for role, duty in (("and-bioinfo-lead", "lead"), ("and-bioinfo", "lead"), ("and-bioinfo-member", "member")):
            c = self.sign_in(role)
            self.assertEqual(self.opens(c, ANDERSON + ["/qc-hub/"] + NGS + CMC), ANDERSON)
            self.assertEqual(c.get("/qc/api/runs").status_code, 403)
            self.assertEqual(access.duty_of(role), duty)  # leads still edit in the Exome Tracker

    def test_only_the_primary_team_lead_and_admin_remove_runs(self):
        from qc_hub import models
        from qc_hub.database import SessionLocal
        from qc_hub.tenancy import current_org

        def run_exists(create=False):
            tok = current_org.set("ngs")
            db = SessionLocal()
            try:
                if create and not db.query(models.Run).filter_by(run_number="RM1").first():
                    db.add(models.Run(run_number="RM1", current_stage="raw_data_placed"))
                    db.commit()
                return db.query(models.Run).filter_by(run_number="RM1").first() is not None
            finally:
                db.close()
                current_org.reset(tok)

        for role, status in (("qc-wetlab", 403), ("and-bioinfo-primary", 403), ("and-bioinfo-lead", 403),
                             ("and-bioinfo-primary-lead", 204), ("admin", 204)):
            run_exists(create=True)
            c = self.sign_in(role)
            page = c.get("/germline-qc/")
            token = json.loads(page.text.split("var s=")[1].split(";sessionStorage")[0])["t"] \
                if page.status_code == 200 else None
            self.assertEqual(c.delete("/qc/api/runs/RM1", token).status_code, status, role)
            self.assertEqual(run_exists(), status != 204, role)

    def test_metagenomics_data_needs_the_tracker(self):
        state = {"samples": [{"id": "MG1"}], "error": ""}
        sheets = mock.Mock(get=lambda force=False: dict(state, forced=force))
        api = "/metagenomics/api/sheet"
        with mock.patch.object(metagenomics_api, "_source", sheets):
            for role in ("and-bioinfo-primary", "and-bioinfo-member", "admin"):
                reply = self.sign_in(role).get(api)
                self.assertEqual((reply.status_code, json.loads(reply.text)["samples"]), (200, state["samples"]), role)
            for role in ("cmc-primary", "qc-wetlab", "clinical-history-only"):
                self.assertEqual(self.sign_in(role).get(api).status_code, 403, role)
            self.assertEqual(SignedIn("nobody").get(api).status_code, 401)

    def test_metagenomics_says_when_its_sheets_are_not_set_up(self):
        with mock.patch.object(metagenomics_api, "_source", None), \
                mock.patch.object(metagenomics_api, "CONFIG_PATH", Path(tempfile.mkdtemp()) / "metagenomics_sheets.json"):
            reply = self.sign_in("and-bioinfo-primary").get("/metagenomics/api/sheet")
        self.assertEqual(reply.status_code, 503)
        self.assertIn("not set up", reply.text)

    def test_role_change_and_removal_reach_a_signed_in_person(self):
        c = self.sign_in("and-bioinfo-primary-lead")
        self.assertEqual(c.get("/germline-qc/").status_code, 200)
        role_store.set_role(MOBILE, "and-bioinfo-member")
        self.assertNotEqual(c.get("/germline-qc/").status_code, 200)
        self.assertEqual(c.get("/qc/api/runs").status_code, 403)
        self.assertEqual(c.get("/anderson/").status_code, 200)
        role_store.delete(MOBILE)
        self.assertEqual(c.get("/anderson/").headers["location"], "/login")

    def test_database_outage_does_not_sign_people_out(self):
        token = auth._sign_session(MOBILE, "and-bioinfo-primary")
        with mock.patch.object(role_store, "get", side_effect=OSError("down")):
            self.assertEqual(auth.read_session(token)["role"], "and-bioinfo-primary")
        role_store._role_cache.clear()
        with mock.patch.object(role_store.db, "is_configured", lambda: True):  # fell back to roles.json
            self.assertEqual(auth.read_session(token)["role"], "and-bioinfo-primary")
