"""Approved documents are copied to the shared drive (NGS_EXPORT_DIR), one folder per run.
Run from backend/:  .venv/Scripts/python -m unittest discover -s qc_hub/tests -t . -v"""
import os
os.environ["NGS_EXPORT_DIR"] = ""  # tests never write to the real shared drive (backend/.env); set before app loads
import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace as NS

from qc_hub import shared_export
from qc_hub.tests import test_approval_workflow as base


def _att(path: Path, name: str, minutes: int):
    return NS(filename=name, stored_path=str(path), created_at=datetime(2026, 12, 1) + timedelta(minutes=minutes))


class CopyApprovedTest(unittest.TestCase):
    def setUp(self):
        self.src = Path(tempfile.mkdtemp())
        self.share = Path(tempfile.mkdtemp())
        os.environ["NGS_EXPORT_DIR"] = str(self.share)

    def tearDown(self):
        os.environ.pop("NGS_EXPORT_DIR", None)
        shutil.rmtree(self.src, ignore_errors=True)
        shutil.rmtree(self.share, ignore_errors=True)

    def _run(self, *atts, stage="excel_uploaded"):
        return NS(run_number="run135a", history=[NS(stage_id=stage, action="completed", attachments=list(atts))])

    def test_copies_newest_excel_into_run_folder(self):
        old, new = self.src / "a.xlsx", self.src / "b.xlsx"
        old.write_bytes(b"old"); new.write_bytes(b"new")
        notes = self.src / "notes.txt"; notes.write_bytes(b"x")
        run = self._run(_att(old, "run135a_consolidated.xlsx", 1), _att(new, "run135a_consolidated.xlsx", 2),
                        _att(notes, "notes.txt", 3))
        self.assertIsNone(shared_export.copy_approved(run, "excel_head_review"))
        out = self.share / "run135a" / "run135a_consolidated.xlsx"
        self.assertEqual(out.read_bytes(), b"new")
        self.assertEqual(sorted(p.name for p in (self.share / "run135a").iterdir()), ["run135a_consolidated.xlsx"])

    def test_not_configured_does_nothing(self):
        os.environ.pop("NGS_EXPORT_DIR")
        f = self.src / "a.xlsx"; f.write_bytes(b"x")
        self.assertIsNone(shared_export.copy_approved(self._run(_att(f, "a_consolidated.xlsx", 1)), "excel_head_review"))
        self.assertEqual(list(self.share.iterdir()), [])

    def test_unreachable_drive_reports_error(self):
        os.environ["NGS_EXPORT_DIR"] = str(self.share / "blocked")
        (self.share / "blocked").write_bytes(b"a file where the folder should be")
        f = self.src / "a.xlsx"; f.write_bytes(b"x")
        msg = shared_export.copy_approved(self._run(_att(f, "a_consolidated.xlsx", 1)), "excel_head_review")
        self.assertIn("could not be copied to the shared drive", msg)


class SaveExportTest(unittest.TestCase):
    """Every downloaded file: <share>/<run>/downloads/<file>, or <share>/reports/<file>."""
    def setUp(self):
        self.share = Path(tempfile.mkdtemp())
        os.environ["NGS_EXPORT_DIR"] = str(self.share)

    def tearDown(self):
        os.environ.pop("NGS_EXPORT_DIR", None)
        shutil.rmtree(self.share, ignore_errors=True)

    def test_run_file_goes_to_downloads_report_to_reports(self):
        self.assertIsNone(shared_export.save_export(b"x1", "run135a_checklist.xlsx", "run135a", wait=True))
        self.assertIsNone(shared_export.save_export(b"m", "Consolidated_December_2026.xlsx", wait=True))
        self.assertEqual((self.share / "run135a" / "downloads" / "run135a_checklist.xlsx").read_bytes(), b"x1")
        self.assertEqual((self.share / "reports" / "Consolidated_December_2026.xlsx").read_bytes(), b"m")
        # A working copy never lands next to (or over) the approved file in <run>/.
        self.assertFalse((self.share / "run135a" / "run135a_checklist.xlsx").exists())

    def test_same_name_is_replaced(self):
        shared_export.save_export(b"old", "a.xlsx", "R1", wait=True)
        shared_export.save_export(b"new", "a.xlsx", "R1", wait=True)
        self.assertEqual((self.share / "R1" / "downloads" / "a.xlsx").read_bytes(), b"new")

    def test_background_write(self):
        import threading
        shared_export.save_export(b"bg", "b.pdf", "R1")
        for t in threading.enumerate():
            if t.name == "shared-drive-export":
                t.join(5)
        self.assertEqual((self.share / "R1" / "downloads" / "b.pdf").read_bytes(), b"bg")

    def test_unsafe_names_are_cleaned(self):
        shared_export.save_export(b"x", "../evil:name?.xlsx", "run/1", wait=True)
        self.assertTrue((self.share / "run_1" / "downloads" / "evil_name_.xlsx").exists())

    def test_not_configured(self):
        os.environ.pop("NGS_EXPORT_DIR")
        self.assertIsNone(shared_export.save_export(b"x", "a.xlsx", "R1", wait=True))
        self.assertEqual(list(self.share.iterdir()), [])


class ApprovalCopiesTest(base.ApprovalWorkflowTest):
    """The real approval flow: the PDF approval copies the PDF to <share>/R1/."""
    def setUp(self):
        super().setUp()
        self.share = Path(tempfile.mkdtemp())
        os.environ["NGS_EXPORT_DIR"] = str(self.share)

    def tearDown(self):
        os.environ.pop("NGS_EXPORT_DIR", None)
        shutil.rmtree(self.share, ignore_errors=True)
        super().tearDown()

    def test_pdf_copied_on_approval_not_on_submit(self):
        self.to_excel_review()
        self.advance("primary_head", "approved")
        self.advance("primary_team", files=[base._file("Run1_Results.pdf")])
        self.assertFalse((self.share / "R1" / "Run1_Results.pdf").exists())  # submitted, not yet approved
        self.advance("bioinfo_head", "approved")
        self.assertEqual((self.share / "R1" / "Run1_Results.pdf").read_bytes(), b"data")


# Only the new test here; the inherited ApprovalWorkflowTest tests already run from their own module.
for _name in [n for n in dir(base.ApprovalWorkflowTest) if n.startswith("test_")]:
    setattr(ApprovalCopiesTest, _name, None)
