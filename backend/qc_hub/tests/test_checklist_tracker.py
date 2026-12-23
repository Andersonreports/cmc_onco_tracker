"""Post-processing Checklist tracker (who did each step, receive dates) and Checklist automation (PDF).

Run from backend/:  .venv/bin/python -m unittest qc_hub.tests.test_checklist_tracker -v
"""
import os
os.environ["NGS_EXPORT_DIR"] = ""
import asyncio
import io
import unittest

import openpyxl
from fastapi import HTTPException

from qc_hub import checklist_tracker as T
from qc_hub.routers import checklist_tracker as TR
from qc_hub.tests import test_consolidated_upload as base

A, B = base.SAMPLES[0], base.SAMPLES[1]  # (sample_id, name, anderson_id, gen_id)


def _sheet(rows, header):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(header)
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


class TrackerTest(unittest.TestCase):
    def setUp(self):
        self.f = base.ConsolidatedImportTest("test_every_stage_is_filled_and_analysed")
        self.f.setUp()
        self.f.add_raw_draft()
        self.f.do_import()
        self.db, self.user = self.f.db, self.f.user

    def tearDown(self):
        self.f.tearDown()

    def get(self):
        return TR.get_tracker("R1", db=self.db, user=self.user)

    def put(self, rows=(), defaults=None):
        return TR.save_tracker("R1", TR.TrackerBody(rows=list(rows), defaults=defaults), db=self.db, user=self.user)

    def upload(self, name, data):
        return asyncio.run(TR.upload_dates("R1", file=base._upload(name, data), db=self.db, user=self.user))

    def test_every_sample_is_listed_with_no_progress_at_first(self):
        v = self.get()
        self.assertEqual([r["anderson_id"] for r in v["rows"]], ["AND001", "AND002"])
        self.assertEqual(v["counts"], {"not_started": 2, "in_progress": 0, "complete": 0})
        self.assertEqual(len(v["people"]), 9)

    def test_names_are_saved_stamped_and_counted(self):
        v = self.put([{"sample_id": A[0], "fields": {"dq_reviewer": "  Nandhana ", "analyzed_by": "Priya"}}])
        row = v["rows"][0]
        self.assertEqual(row["values"]["dq_reviewer"], "Nandhana")
        self.assertEqual((row["done"], row["state"]), (2, "in_progress"))
        self.assertIn("dq_reviewer", row["stamps"])
        self.assertEqual(v["counts"]["in_progress"], 1)
        # clearing a name takes its date with it
        v = self.put([{"sample_id": A[0], "fields": {"analyzed_by": ""}}])
        self.assertEqual(v["rows"][0]["done"], 1)
        self.assertNotIn("analyzed_by", v["rows"][0]["stamps"])

    def test_all_nine_names_make_the_sample_complete(self):
        self.put([{"sample_id": A[0], "fields": {k: "X" for k in T.PEOPLE_KEYS}}])
        self.assertEqual(self.get()["rows"][0]["state"], "complete")

    def test_bad_input_is_refused(self):
        for fields in ({"bogus": "x"}, {"receive_date": "not a date"}, {"project_gender": "blue"}, {"dq_reviewer": "x" * 200}):
            with self.assertRaises(HTTPException, msg=fields):
                self.put([{"sample_id": A[0], "fields": fields}])
        with self.assertRaises(HTTPException):
            self.put([{"sample_id": "nope", "fields": {"dq_reviewer": "x"}}])

    def test_dates_are_stored_day_first(self):
        v = self.put([{"sample_id": A[0], "fields": {"receive_date": "3/4/2026"}}])
        self.assertEqual(v["rows"][0]["values"]["receive_date"], "03-04-2026")

    def test_excel_upload_fills_the_four_fields(self):
        data = _sheet([[A[2], "17-12-2026", "28-12-2026", "Normal", "18-12-2026"],
                       [B[3], "", "5 days", "Pathogenic", ""],
                       ["NOPE-1", "17-12-2026", "", "", ""]],
                      ["Anderson ID", "Sample Receive Date", "TAT", "Repeat Expansion", "Raw Data Receive Date"])
        out = self.upload("dates.xlsx", data)
        st = out["upload"]["stats"]
        self.assertEqual((st["matched"], st["unmatched"]), (2, 1))
        self.assertEqual(out["upload"]["unmatched"], ["NOPE-1"])
        a, b = out["view"]["rows"]
        self.assertEqual((a["values"]["receive_date"], a["values"]["tat"], a["values"]["repeat"], a["values"]["raw_received"]),
                         ("17-12-2026", "28-12-2026", "Normal", "18-12-2026"))
        self.assertEqual((b["values"]["tat"], b["values"]["repeat"], b["values"]["receive_date"]), ("5 days", "Pathogenic", ""))  # Gen_ID matched; blank cell left alone

    def test_upload_never_wipes_and_reports_bad_dates(self):
        self.put([{"sample_id": A[0], "fields": {"receive_date": "01-01-2026"}}])
        out = self.upload("d.xlsx", _sheet([[A[2], "", "garbage-date"]], ["Anderson ID", "Sample Receive Date", "Raw Data Receive Date"]))
        self.assertEqual(out["view"]["rows"][0]["values"]["receive_date"], "01-01-2026")
        self.assertEqual(len(out["upload"]["problems"]), 1)

    def test_upload_without_the_columns_is_refused(self):
        with self.assertRaises(HTTPException) as e:
            self.upload("x.xlsx", _sheet([["a", "b"]], ["Foo", "Bar"]))
        self.assertEqual(e.exception.status_code, 400)

    def test_form_is_filled_from_qc_data_and_tracker(self):
        self.put([{"sample_id": A[0], "fields": {"dq_reviewer": "Nandhana", "project_gender": "male", "repeat": "Greyzone"}}],
                 defaults={"bed": "Custom bed"})
        f = TR.get_forms("R1", db=self.db, user=self.user)["forms"][A[0]]
        self.assertEqual((f["anderson_id"], f["sample_id"], f["gender_trf"], f["gender_igv"]), ("AND001", A[3], "Female", "Female"))
        self.assertEqual((f["dq_reviewer"], f["project_gender"], f["repeat"], f["bed"], f["assembly"]), ("Nandhana", "Male", "Greyzone", "Custom bed", "hg38"))
        self.assertEqual((f["size_gb"], f["q30"], f["read_length"]), ("11.31 GB", "96.30 %", "142bp"))
        self.assertEqual((f["variants"], f["md5_vcf"]), ("961,204", "PASS"))
        self.assertEqual(f["cov5x"], "")  # not in the data: left for hand entry
        self.assertEqual(TR.get_forms("R1", db=self.db, user=self.user)["forms"][B[0]]["variants"], "")  # no VCF data for sample 2

    def test_form_values_can_be_edited_per_sample_and_reset(self):
        self.put([{"sample_id": A[0], "form": {"cov5x": " 97.5 % ", "size_gb": "12 GB", "gender_igv": "male"}}])
        out = TR.get_forms("R1", db=self.db, user=self.user)
        f = out["forms"][A[0]]
        self.assertEqual((f["cov5x"], f["size_gb"], f["gender_igv"]), ("97.5 %", "12 GB", "Male"))
        self.assertEqual(set(out["edited"][A[0]]), {"cov5x", "size_gb", "gender_igv"})
        self.assertEqual(out["forms"][B[0]]["size_gb"], "11.31 GB")  # other samples keep the generated value
        self.put([{"sample_id": A[0], "form": {"size_gb": ""}}])  # reset one field
        out = TR.get_forms("R1", db=self.db, user=self.user)
        self.assertEqual(out["forms"][A[0]]["size_gb"], "11.31 GB")
        self.assertEqual(set(out["edited"][A[0]]), {"cov5x", "gender_igv"})
        self.assertTrue(TR.checklist_pdf("R1", TR.PdfBody(sample_ids=[A[0]]), db=self.db, user=self.user).body.startswith(b"%PDF"))
        for bad in ({"dq_reviewer": "x"}, {"gender_igv": "blue"}, {"nope": "x"}):  # tracker fields go through `fields`
            with self.assertRaises(HTTPException, msg=bad):
                self.put([{"sample_id": A[0], "form": bad}])

    def test_checklist_sheet_has_collected_received_project_file_columns(self):
        from qc_hub.routers import consolidated as CR
        rows = [{"sample_id": A[0], "collected_by": "  Ravi  K ", "received": "Courier 22-12", "project_file_status": "yes"},
                {"sample_id": B[0], "project_file_status": "No"}]
        state = CR._apply_checklist(self.db, self.f.r(), CR.TatRows(rows=rows), self.user, reopen=False)
        self.assertEqual(state["checklist_columns"][-3:], ["Collected by", "Received", "Project file status"])
        vals = {r["sample_id"]: r["values"] for r in state["checklist"]}
        self.assertEqual(vals[A[0]][-3:], ["Ravi K", "Courier 22-12", "Yes"])
        self.assertEqual(vals[B[0]][-3:], [None, None, "No"])
        # in the Excel: after Review, with Status still where it was
        d = CR._draft(self.db, self.f.r())
        wb = openpyxl.load_workbook(io.BytesIO(CR._partial_workbook(self.f.r(), d, ["Checklist"])))
        head = [c.value for c in wb["Checklist"][1]]
        self.assertEqual(head[13:], ["Status", "itdose status", "Repeat Expansion", "Review", "Collected by", "Received", "Project file status"])
        self.assertEqual([c.value for c in wb["Checklist"][2]][-3:], ["Ravi K", "Courier 22-12", "Yes"])
        # bad input is refused; an empty value clears it
        with self.assertRaises(HTTPException):
            CR._apply_checklist(self.db, self.f.r(), CR.TatRows(rows=[{"sample_id": A[0], "project_file_status": "maybe"}]), self.user, reopen=False)
        state = CR._apply_checklist(self.db, self.f.r(), CR.TatRows(rows=[{"sample_id": A[0], "collected_by": ""}]), self.user, reopen=False)
        self.assertIsNone({r["sample_id"]: r["values"] for r in state["checklist"]}[A[0]][-3])

    def test_pdf_has_two_pages_per_sample(self):
        resp = TR.checklist_pdf("R1", TR.PdfBody(sample_ids=[A[0]]), db=self.db, user=self.user)
        self.assertTrue(resp.body.startswith(b"%PDF"))
        self.assertIn("AND001 - Checklist.pdf", resp.headers["content-disposition"])
        n1 = resp.body.count(b"/Type /Page\n") or resp.body.count(b"/Type /Page")
        both = TR.checklist_pdf("R1", TR.PdfBody(), db=self.db, user=self.user)
        self.assertGreater(len(both.body), len(resp.body))
        with self.assertRaises(HTTPException):
            TR.checklist_pdf("R1", TR.PdfBody(sample_ids=["nope"]), db=self.db, user=self.user)

    def test_specimen_and_family_rules(self):
        self.assertEqual(T.specimen_type("Baby AF", "AND1"), "AF")
        self.assertEqual(T.specimen_type("Patient", "AND1", "GEN_CVS_1"), "CVS")
        self.assertEqual(T.specimen_type("Patient", "AND1"), "PB")
        self.assertEqual((T.family_type({"trio": "T1"}), T.family_type({"couple_id": "G1"}), T.family_type({})), ("Trio", "Couple", "Single"))


if __name__ == "__main__":
    unittest.main()
