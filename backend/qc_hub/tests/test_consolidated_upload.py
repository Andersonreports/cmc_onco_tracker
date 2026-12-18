"""Uploading a finished consolidated Excel: it is imported into the builder's stages (same
analysis, same Review & submit) instead of skipping them.

Run from backend/:  .venv/Scripts/python -m unittest discover -s qc_hub/tests -t . -v
"""
import os
os.environ["NGS_EXPORT_DIR"] = ""  # tests never write to the real shared drive (backend/.env); set before app loads
import asyncio
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import openpyxl
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.datastructures import Headers, UploadFile

from qc_hub import consolidated as C
from qc_hub import models
from qc_hub.database import Base
from qc_hub.routers import consolidated as CR
from qc_hub.routers import runs

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SAMPLES = [("LIB-01", "Patient One", "AND001", "GEN_T_2.0.spik_7001"),
           ("LIB-02", "Patient Two", "AND002", "GEN_T_2.0.spik_7002")]


def _raw_bytes():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Standard AL"
    ws.append(["Sequencing Platform-Surfseq 5000", None, "07-11-2026-Run-900A"])
    ws.append(["Sample ID", "Sample ID-GS", "Anderson ID"])
    for sid, name, and_id, _ in SAMPLES:
        ws.append([name, sid, and_id])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _stage_data():
    info = {sid: {"gen_id": g, "test": "WHOLE EXOME SEQUENCING", "client": "Clinic", "gender_trf": "Female",
                  "gender_igv": "Female"} for sid, _, _, g in SAMPLES}
    fastp = {sid: {"before": {"reads": "80.123456 M", "size": "150bp", "q30": "(96.100000%)"},
                   "after": {"reads": "79.654321 M", "size": "142bp", "q30": "(96.300000%)"}} for sid, *_ in SAMPLES}
    labels = [l for l in C.hs_metric_labels() if l != C.HS_FORMULA_METRIC]
    hs = {sid: {l: 0.5 for l in labels} for sid, *_ in SAMPLES}
    vcf = {SAMPLES[0][0]: {"total_records": 961204, "alt_variants": 741260, "merged_vcf_mb": 17.94, "deduped_bam_gb": 5.02}}
    return info, fastp, hs, vcf


def _consolidated_bytes(raw_path):
    """A finished workbook in exactly the layout the website builds."""
    info, fastp, hs, vcf = _stage_data()
    al = C.parse_standard_al(raw_path)
    ordered = C.ordered_samples(al["samples"], info)
    xlsx, _, _ = C.build_workbook(raw_path, ordered, info, fastp, hs, {SAMPLES[0][0]: "5 days"},
                                  al["run_label"], al["platform"], "RUN-900A",
                                  review={SAMPLES[1][0]: "rechecked"}, vcf=vcf,
                                  fastp_review={SAMPLES[0][0]: "ok"})
    return xlsx


def _upload(name, data):
    return UploadFile(file=io.BytesIO(data), size=len(data), filename=name, headers=Headers({"content-type": XLSX}))


class ConsolidatedImportTest(unittest.TestCase):
    def setUp(self):
        self.engine = engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine, autoflush=False)()
        self.tmp = Path(tempfile.mkdtemp())
        self._orig = (runs.uploads_dir, CR.uploads_dir)
        runs.uploads_dir = CR.uploads_dir = lambda: self.tmp
        self.user = models.User(username="pt", full_name="Pt", role="primary_team", password_hash="x")
        self.db.add(self.user)
        self.db.add(models.Run(run_number="R1", current_stage="drive_checked", status="in_progress"))
        self.db.commit()
        self.raw = self.tmp / "raw.xlsx"
        self.raw.write_bytes(_raw_bytes())
        self.workbook = _consolidated_bytes(str(self.raw))

    def tearDown(self):
        runs.uploads_dir, CR.uploads_dir = self._orig
        self.db.close()
        self.engine.dispose()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def r(self):
        self.db.expire_all()
        return runs._run_or_404(self.db, "R1")

    def add_raw_draft(self):
        self.db.add(models.ConsolidatedDraft(
            run_id=self.r().id, standard_al_path=str(self.raw), standard_al_filename="raw.xlsx",
            standard_al_source="wetlab", samples_json=json.dumps(C.parse_standard_al(str(self.raw)))))
        self.db.commit()

    def do_import(self, data=None, name="R1_consolidated.xlsx"):
        return asyncio.run(CR.import_workbook(run_number="R1", file=_upload(name, data or self.workbook),
                                              db=self.db, user=self.user))

    def test_every_stage_is_filled_and_analysed(self):
        self.add_raw_draft()
        out = self.do_import()
        info, fastp, hs, vcf = _stage_data()
        self.assertEqual(out["matched"], {"sample_info": 2, "fastp": 2, "hs": 2, "vcf": 1})
        for sid in ("sample_info", "fastp", "hs_metrics", "checklist"):
            self.assertTrue(out["stages"][sid]["completed"], (sid, out["stages"][sid]["errors"]))
        data = CR._data(CR._draft(self.db, self.r()))
        for sid, vals in info.items():
            self.assertEqual({k: data["sample_info"][sid].get(k) for k in vals}, vals)
        self.assertEqual(data["fastp"], fastp)
        self.assertEqual(data["vcf"], vcf)
        self.assertEqual(data["tat"], {SAMPLES[0][0]: "5 days"})
        self.assertEqual(data["review"], {SAMPLES[1][0]: "rechecked"})
        self.assertEqual(data["fastp_review"], {SAMPLES[0][0]: "ok"})
        # Nothing is submitted by the import: the run waits for Review & submit.
        self.assertEqual(self.r().current_stage, "drive_checked")
        self.assertEqual(self.r().history, [])

    def test_submit_after_import_follows_the_build_workflow(self):
        self.add_raw_draft()
        self.do_import()
        out = asyncio.run(CR.submit(run_number="R1", db=self.db, user=self.user))
        self.assertEqual(out.current_stage, "excel_head_review")
        done = [(h.stage_id, h.action) for h in self.r().history]
        self.assertIn(("drive_checked", "completed"), done)
        self.assertIn(("excel_uploaded", "completed"), done)

    def test_without_raw_excel_the_standard_al_sheet_is_used(self):
        out = self.do_import()
        self.assertEqual(out["state"]["standard_al"]["sample_count"], 2)
        self.assertTrue(out["stages"]["sample_info"]["completed"])

    def test_hs_sheet_found_under_other_names(self):
        from qc_hub.sheet_ingest import _name_key, is_hs_sheet
        for name in ("BAM QC - HS metrics", "HS metrixs", "HS Metrics", "HS-Metrices", "HS Matrix",
                     "BAM QC HS matrics", "hs_metrics"):
            self.assertTrue(is_hs_sheet(_name_key(name)), name)
        for other in ("Fastp", "Sample-Info", "Checklist", "VCF QC", "Standard AL"):
            self.assertFalse(is_hs_sheet(_name_key(other)), other)
        # A full import with the HS sheet named "HS metrixs".
        self.add_raw_draft()
        wb = openpyxl.load_workbook(io.BytesIO(self.workbook))
        wb["BAM QC - HS metrics"].title = "HS metrixs"
        buf = io.BytesIO()
        wb.save(buf)
        out = self.do_import(buf.getvalue())
        self.assertEqual(out["matched"]["hs"], 2)

    def test_hs_sheet_with_gen_id_row_under_sample_ids(self):
        """Some workbooks have a Gen_ID row between the Sample_ID row and GENOME_SIZE (Run-140A)."""
        self.add_raw_draft()
        wb = openpyxl.load_workbook(io.BytesIO(self.workbook))
        ws = wb["BAM QC - HS metrics"]
        ws.title = "Hs metrix "
        ws.insert_rows(5)
        gens = {sid: g for sid, _, _, g in SAMPLES}
        for c in range(2, 2 + len(SAMPLES)):
            ws.cell(5, c, gens[ws.cell(4, c).value])
        buf = io.BytesIO()
        wb.save(buf)
        out = self.do_import(buf.getvalue())
        self.assertEqual(out["matched"]["hs"], 2)
        self.assertTrue(out["stages"]["hs_metrics"]["completed"], out["stages"]["hs_metrics"]["errors"])

    def test_raw_excel_is_refused(self):
        self.add_raw_draft()
        with self.assertRaises(HTTPException) as e:
            self.do_import(_raw_bytes(), "raw.xlsx")
        self.assertEqual(e.exception.status_code, 422)

    def test_hand_set_statuses_survive_import(self):
        """A PASS / FAIL chosen by hand in the Checklist, and a Status typed in the HS table, must not be
        replaced by the recalculated status (that would silently flip a FAIL to PASS on re-submit)."""
        self.add_raw_draft()
        info, fastp, hs, vcf = _stage_data()
        al = C.parse_standard_al(str(self.raw))
        ordered = C.ordered_samples(al["samples"], info)
        lib1, lib2 = SAMPLES[0][0], SAMPLES[1][0]
        xlsx, _, _ = C.build_workbook(str(self.raw), ordered, info, fastp, hs, {}, al["run_label"], al["platform"],
                                      "R1", vcf=vcf, fastp_status={}, status_override={lib1: "FAIL"},
                                      hs_notes={lib2: {"status": "Fail - low coverage", "review": "checked"}})
        st = self.do_import(xlsx)["state"]
        self.assertEqual(st["status_override"], {lib1: "FAIL"})
        self.assertEqual(st["hs_notes"][lib2], {"status": "Fail - low coverage", "review": "checked"})

    def test_refused_import_leaves_nothing_behind(self):
        wb = openpyxl.Workbook()
        wb.active.title = "Standard AL"
        wb.active.append(["Sample ID", "Sample ID-GS", "Anderson ID"])
        wb.active.append(["Other", "ZZZ-9", "AND9"])
        wb.create_sheet("Sample-Info").append(["Sample_ID", "Gen_ID", "Test"])
        buf = io.BytesIO()
        wb.save(buf)
        with self.assertRaises(HTTPException):
            self.do_import(buf.getvalue(), "other.xlsx")
        self.assertEqual(self.db.query(models.ConsolidatedDraft).count(), 0)
        self.assertEqual(list((self.tmp / "R1" / "standard_al").glob("*")), [])

    def test_reimport_replaces_vcf_values(self):
        self.add_raw_draft()
        self.do_import()
        files = self.do_import(name="R1_consolidated_v2.xlsx")["state"]["vcf_files"]
        self.assertEqual([(f["name"], f["status"]) for f in files], [(f"{SAMPLES[0][0]} (R1_consolidated_v2.xlsx)", "processed")])


if __name__ == "__main__":
    unittest.main()
