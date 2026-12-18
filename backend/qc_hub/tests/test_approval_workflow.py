"""Approval / revert workflow for the consolidated Excel and PDF.

Runs the real endpoint functions against an in-memory database (uploads go to a temp
folder). Run from backend/:  .venv/Scripts/python -m unittest discover -s qc_hub/tests -t . -v
"""
import os
os.environ["NGS_EXPORT_DIR"] = ""  # tests never write to the real shared drive (backend/.env); set before app loads
import asyncio
import io
import shutil
import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.datastructures import Headers, UploadFile

from qc_hub import models
from qc_hub.database import Base
from qc_hub.routers import runs, mail, dashboard
from qc_hub.workflow import document_states


def _file(name="doc.txt"):
    return UploadFile(file=io.BytesIO(b"data"), filename=name, headers=Headers({"content-type": "text/plain"}))


class ApprovalWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.engine = engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine, autoflush=False)()
        self.tmp = Path(tempfile.mkdtemp())
        self._orig_uploads = runs.uploads_dir
        runs.uploads_dir = lambda: self.tmp
        self.users = {}
        for role in ("wetlab", "primary_team", "primary_head", "bioinfo_head"):
            u = models.User(username=role, full_name=role.title(), role=role, password_hash="x")
            self.db.add(u)
            self.users[role] = u
        self.db.add(models.Run(run_number="R1", current_stage="raw_data_placed"))
        self.db.commit()

    def tearDown(self):
        runs.uploads_dir = self._orig_uploads
        self.db.close()
        self.engine.dispose()
        shutil.rmtree(self.tmp, ignore_errors=True)

    # --- helpers -------------------------------------------------------------
    def r(self):
        self.db.expire_all()
        return runs._run_or_404(self.db, "R1")

    def advance(self, role, action=None, note=None, files=None, expected_stage=None):
        return asyncio.run(runs.advance_run(
            run_number="R1", note=note, action=action, files=files or [], expected_stage=expected_stage,
            db=self.db, user=self.users[role],
        ))

    def revert(self, role, document=None, mode=None, note=None):
        return runs.revert_approval(run_number="R1", note=note, document=document, mode=mode,
                                    db=self.db, user=self.users[role])

    def states(self):
        return {k: v["state"] for k, v in document_states(self.r().history).items()}

    def to_excel_review(self):
        self.advance("wetlab")                               # raw_data_placed
        self.advance("wetlab")                               # dashboard_updated
        self.advance("primary_team")                         # notified
        self.advance("primary_team", files=[_file()])        # drive_checked
        self.advance("primary_team", files=[_file()])        # excel_uploaded
        self.assertEqual(self.r().current_stage, "excel_head_review")

    def to_completed(self):
        self.to_excel_review()
        self.advance("primary_head", "approved")
        self.advance("primary_team", files=[_file("r.pdf")])
        self.advance("bioinfo_head", "approved")
        self.assertEqual(self.r().status, "completed")

    def excel_on_dashboard(self):
        return dashboard._is_approved(self.r().history)

    # --- tests ---------------------------------------------------------------
    def test_happy_path(self):
        self.to_completed()
        self.assertEqual(self.states(), {"excel": "approved", "pdf": "approved"})
        self.assertTrue(self.excel_on_dashboard())
        self.assertEqual(mail._approver(self.r())["role"], "primary_head")  # the head who approved the Excel

    def test_pdf_send_back_keeps_excel_approved(self):
        self.to_excel_review()
        self.advance("primary_head", "approved")
        self.advance("primary_team", files=[_file("r.pdf")])
        self.advance("bioinfo_head", "rejected", note="fix page 2")
        self.assertEqual(self.states(), {"excel": "approved", "pdf": "changes_requested"})
        self.assertTrue(self.excel_on_dashboard())

    def test_revert_pdf_then_excel_by_other_head(self):
        self.to_completed()
        # PDF was approved by bioinfo_head; the other head may revert it.
        out = self.revert("primary_head", "pdf")
        self.assertEqual(out.current_stage, "pdf_head_review")
        self.assertTrue(self.excel_on_dashboard())  # PDF revert leaves the Excel approval alone
        # Previously impossible: reverting the Excel after the PDF approval was reverted.
        out = self.revert("bioinfo_head", "excel")
        self.assertEqual(out.current_stage, "excel_head_review")
        self.assertEqual(self.states(), {"excel": "pending", "pdf": "stale"})
        self.assertFalse(self.excel_on_dashboard())

    def test_revert_excel_cascades_to_pdf(self):
        self.to_completed()
        self.revert("primary_head", "excel")
        self.assertEqual(self.states(), {"excel": "pending", "pdf": "stale"})
        # Re-approve: the PDF must be re-uploaded, and that note says why.
        self.advance("bioinfo_head", "approved")
        self.assertEqual(self.r().current_stage, "pdf_uploaded")
        self.advance("primary_team", files=[_file("r2.pdf")])
        last = max(self.r().history, key=lambda h: h.created_at)
        self.assertIn("re-generated because the consolidated Excel changed", last.note)
        self.assertEqual(self.states(), {"excel": "approved", "pdf": "pending"})

    def test_revert_with_changes_goes_back_to_primary(self):
        self.to_excel_review()
        self.advance("primary_head", "approved")
        with self.assertRaises(HTTPException):  # a note is required
            self.revert("bioinfo_head", "excel", mode="changes")
        out = self.revert("bioinfo_head", "excel", mode="changes", note="wrong sample sheet")
        self.assertEqual(out.current_stage, "excel_uploaded")
        self.assertTrue(out.awaiting_reupload)
        self.assertEqual(out.last_rejection_note, "wrong sample sheet")
        self.assertEqual(self.states()["excel"], "changes_requested")

    def test_cannot_revert_what_is_not_approved(self):
        self.to_excel_review()
        with self.assertRaises(HTTPException) as e:
            self.revert("primary_head")
        self.assertEqual(e.exception.status_code, 400)  # nothing approved at all
        self.advance("primary_head", "approved")
        with self.assertRaises(HTTPException) as e:
            self.revert("primary_head", "pdf")
        self.assertEqual(e.exception.status_code, 409)

    def test_stale_click_is_refused(self):
        self.to_excel_review()
        self.advance("primary_head", "approved", expected_stage="excel_head_review")
        self.advance("primary_team", files=[_file("r.pdf")])
        # bioinfo_head clicked Approve on the Excel screen before refreshing.
        with self.assertRaises(HTTPException) as e:
            self.advance("bioinfo_head", "approved", expected_stage="excel_head_review")
        self.assertEqual(e.exception.status_code, 409)
        self.assertEqual(self.states()["pdf"], "pending")

    def test_report_mail_opens_after_excel_approval(self):
        self.to_excel_review()
        with self.assertRaises(HTTPException) as e:  # Excel not approved yet
            mail._completed_run(self.db, "R1")
        self.assertEqual(e.exception.status_code, 409)
        self.advance("primary_head", "approved")
        self.assertEqual(mail._completed_run(self.db, "R1").run_number, "R1")
        # Still available through the PDF steps; reverting the PDF leaves the Excel approval standing.
        self.advance("primary_team", files=[_file("r.pdf")])
        self.advance("bioinfo_head", "approved")
        self.revert("primary_head", "pdf")
        self.assertEqual(mail._completed_run(self.db, "R1").run_number, "R1")
        # Reverting the Excel approval withdraws it.
        self.revert("bioinfo_head", "excel")
        with self.assertRaises(HTTPException):
            mail._completed_run(self.db, "R1")

    def test_reopen_excel_after_completion(self):
        self.to_completed()
        run = self.r()
        runs.reset_to_upload(self.db, run, self.users["primary_team"], "excel", note="reopened",
                             notice="n", primary_notice="p")
        self.db.commit()
        self.assertEqual(self.r().current_stage, "excel_uploaded")
        self.assertEqual(self.states(), {"excel": "awaiting_upload", "pdf": "stale"})
        self.assertFalse(self.excel_on_dashboard())
        self.advance("primary_team", files=[_file()])
        last = max(self.r().history, key=lambda h: h.created_at)
        self.assertIn("re-submitted after it was reopened", last.note)

    def test_wetlab_review_changes_nothing(self):
        self.to_excel_review()
        before = self.states()
        asyncio.run(runs.review_run(run_number="R1", note="looks ok", db=self.db, user=self.users["wetlab"]))
        self.assertEqual(self.states(), before)


if __name__ == "__main__":
    unittest.main()
