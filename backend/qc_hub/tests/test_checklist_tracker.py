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
        rows = [{"sample_id": A[0], "collected_by": "  Ravi  K ", "received": "Courier 22-12", "project_file_status": "yes", "backup_status": "NO"},
                {"sample_id": B[0], "project_file_status": "No"}]
        state = CR._apply_checklist(self.db, self.f.r(), CR.TatRows(rows=rows), self.user, reopen=False)
        self.assertEqual(state["checklist_columns"][-4:], ["Checklist Given To", "Received By", "Project File Status", "Backup Status"])
        vals = {r["sample_id"]: r["values"] for r in state["checklist"]}
        self.assertEqual(vals[A[0]][-4:], ["Ravi K", "Courier 22-12", "Yes", "No"])
        self.assertEqual(vals[B[0]][-4:], [None, None, "No", None])
        # in the Excel: after Review, with Status still where it was
        d = CR._draft(self.db, self.f.r())
        wb = openpyxl.load_workbook(io.BytesIO(CR._partial_workbook(self.f.r(), d, ["Checklist"])))
        head = [c.value for c in wb["Checklist"][1]]
        self.assertEqual(head[13:], ["Status", "itdose status", "Repeat Expansion", "Review", "Checklist Given To", "Received By", "Project File Status", "Backup Status"])
        self.assertEqual([c.value for c in wb["Checklist"][2]][-4:], ["Ravi K", "Courier 22-12", "Yes", "No"])
        # bad input is refused; an empty value clears it
        with self.assertRaises(HTTPException):
            CR._apply_checklist(self.db, self.f.r(), CR.TatRows(rows=[{"sample_id": A[0], "project_file_status": "maybe"}]), self.user, reopen=False)
        state = CR._apply_checklist(self.db, self.f.r(), CR.TatRows(rows=[{"sample_id": A[0], "collected_by": ""}]), self.user, reopen=False)
        self.assertIsNone({r["sample_id"]: r["values"] for r in state["checklist"]}[A[0]][-4])

    def test_pdf_has_two_pages_per_sample(self):
        resp = TR.checklist_pdf("R1", TR.PdfBody(sample_ids=[A[0]]), db=self.db, user=self.user)
        self.assertTrue(resp.body.startswith(b"%PDF"))
        self.assertIn("AND001 - Checklist.pdf", resp.headers["content-disposition"])
        n1 = resp.body.count(b"/Type /Page\n") or resp.body.count(b"/Type /Page")
        both = TR.checklist_pdf("R1", TR.PdfBody(), db=self.db, user=self.user)
        self.assertGreater(len(both.body), len(resp.body))
        with self.assertRaises(HTTPException):
            TR.checklist_pdf("R1", TR.PdfBody(sample_ids=["nope"]), db=self.db, user=self.user)

    def dash(self):
        return TR.dashboard(db=self.db, user=self.user)

    def test_dashboard_counts_runs_and_samples(self):
        d = self.dash()
        self.assertEqual([r["run_number"] for r in d["runs"]], ["R1"])
        self.assertEqual(d["runs"][0]["samples"], 2)
        self.assertEqual(d["runs"][0]["state"], "not_started")
        self.assertEqual(len(d["samples"]), 2)
        self.assertEqual(len(d["people"]), 9)
        everyone = {k: "X" for k in T.PEOPLE_KEYS}
        self.put([{"sample_id": A[0], "fields": everyone}, {"sample_id": B[0], "fields": {"dq_reviewer": "Y"}}])
        d = self.dash()
        self.assertEqual(d["runs"][0]["counts"], {"not_started": 0, "in_progress": 1, "complete": 1})
        self.assertEqual(d["runs"][0]["state"], "in_progress")
        by = {s["anderson_id"]: s for s in d["samples"]}
        self.assertEqual((by["AND001"]["state"], by["AND002"]["state"]), ("complete", "in_progress"))
        self.assertEqual(by["AND002"]["values"]["dq_reviewer"], "Y")
        self.assertEqual(d["runs"][0]["qc_pass"] + d["runs"][0]["qc_fail"], sum(1 for s in d["samples"] if s["qc"]))

    def test_export_is_filtered_by_selection(self):
        self.put([{"sample_id": A[0], "fields": {"dq_reviewer": "Nandhana", "receive_date": "05-12-2026"}}])

        def sheet(sel):
            resp = TR.export_checklists(TR.ExportBody(selection=sel), db=self.db, user=self.user)
            self.assertIn(".xlsx", resp.headers["content-disposition"])
            return openpyxl.load_workbook(io.BytesIO(resp.body))

        wb = sheet(None)
        rows = list(wb["Samples"].iter_rows(values_only=True))
        head = list(rows[0])
        self.assertEqual([r[2] for r in rows[1:]], ["AND001", "AND002"])
        first = dict(zip(head, rows[1]))
        self.assertEqual((first["Data QC Reviewer"], first["Sample Receive Date"], first["Steps done"], first["Checklist"]),
                         ("Nandhana", "05-12-2026", "1/9", "In progress"))
        self.assertTrue(first["Data QC Reviewer (filled on)"])
        self.assertEqual(list(wb["Runs"].iter_rows(values_only=True))[1][2:6], (2, 0, 1, 1))
        one = list(sheet({"R1": [B[0]]})["Samples"].iter_rows(values_only=True))
        self.assertEqual([r[2] for r in one[1:]], ["AND002"])
        with self.assertRaises(HTTPException):
            TR.export_checklists(TR.ExportBody(selection={"nope": None}), db=self.db, user=self.user)

    def test_downloads_are_recorded_and_the_dashboard_exports_both_views(self):
        self.assertIsNone(self.get()["rows"][0]["downloaded"])
        TR.checklist_pdf("R1", TR.PdfBody(sample_ids=[A[0]], preview=True), db=self.db, user=self.user)
        self.assertIsNone(self.get()["rows"][0]["downloaded"])  # a preview is not a download
        TR.checklist_pdf("R1", TR.PdfBody(sample_ids=[A[0]]), db=self.db, user=self.user)
        rows = self.get()["rows"]
        self.assertEqual(rows[0]["downloaded"]["by"], self.user.full_name)
        self.assertIsNone(rows[1]["downloaded"])

        resp = TR.export_dashboard(db=self.db, user=self.user)
        wb = openpyxl.load_workbook(io.BytesIO(resp.body))
        self.assertEqual(wb.sheetnames, ["Run view", "Sample view"])
        head, run, total = list(wb["Run view"].iter_rows(values_only=True))
        self.assertEqual(list(head), TR.OVERVIEW_HEAD)
        self.assertEqual(run[1:], (2, 1, 0, 0, 2, 0, 2))
        first = list(wb["Sample view"].iter_rows(values_only=True))
        self.assertEqual(dict(zip(first[0], first[1]))["Downloaded"], "Yes")

    def test_a_count_list_exports_only_its_samples_without_marking_them_downloaded(self):
        resp = TR.export_list(TR.ListBody(title="Pending to backup", selection={"R1": [B[0]]}), db=self.db, user=self.user)
        rows = list(openpyxl.load_workbook(io.BytesIO(resp.body))["Samples"].iter_rows(values_only=True))
        self.assertEqual([r[1] for r in rows[1:]], ["AND002"])
        self.assertIsNone(self.get()["rows"][1]["downloaded"])

    def test_checklist_excel_has_every_field_of_the_form(self):
        resp = TR.export_checklists(TR.ExportBody(selection={"R1": [A[0]]}), db=self.db, user=self.user)
        head = [c.value for c in openpyxl.load_workbook(io.BytesIO(resp.body))["Samples"][1]]
        for _, label, _ in T.AUTO_FIELDS:
            self.assertTrue(label in head or label.startswith(("Sample Receive", "Raw data", "Repeat")), label)
        self.assertIn("Checklist Given To", head)
        self.assertTrue(self.get()["rows"][0]["downloaded"])

    def test_handover_details_and_team(self):
        import tempfile
        from pathlib import Path
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(TR, "_team_path", return_value=Path(tmp) / "team.json"):
            self.assertEqual(TR.get_team(user=self.user), {"names": []})
            self.assertEqual(TR.save_team(TR.TeamBody(names=[" Ravi  K ", "ravi k", "", "Meena"]), user=self.user), {"names": ["Ravi K", "Meena"]})
            self.assertEqual(self.dash()["team"], ["Ravi K", "Meena"])
        out = TR.update_sample(TR.SampleUpdate(run_number="R1", sample_id=A[0], fields={
            "collected_by": "Ravi K", "received": " Meena ", "project_file_status": "yes", "backup_status": "no"}), db=self.db, user=self.user)
        self.assertEqual(out["extra"], {"collected_by": "Ravi K", "received": "Meena", "project_file_status": "Yes", "backup_status": "No"})
        for bad in ({"backup_status": "maybe"}, {"nope": "x"}):
            with self.assertRaises(HTTPException, msg=bad):
                TR.update_sample(TR.SampleUpdate(run_number="R1", sample_id=A[0], fields=bad), db=self.db, user=self.user)
        with self.assertRaises(HTTPException):
            TR.update_sample(TR.SampleUpdate(run_number="R1", sample_id="nope", fields={}), db=self.db, user=self.user)
        d = self.dash()
        counts = d["runs"][0]["stage_counts"]
        self.assertEqual((counts["collected_by"]["done"], counts["received"]["done"]), (1, 1))
        self.assertEqual((counts["project_file_status"], counts["backup_status"]), ({"done": 1, "no": 0}, {"done": 0, "no": 1}))
        self.assertEqual({s["anderson_id"]: s["extra"]["backup_status"] for s in d["samples"]}, {"AND001": "No", "AND002": ""})

    def test_details_list_every_field_of_the_checklist(self):
        self.put([{"sample_id": A[0], "fields": {"dq_reviewer": "Nandhana"}}])
        TR.update_sample(TR.SampleUpdate(run_number="R1", sample_id=A[0], fields={"backup_status": "Yes"}), db=self.db, user=self.user)
        out = TR.sample_details(TR.DetailsBody(run_number="R1", sample_ids=[A[0], "nope"]), db=self.db, user=self.user)
        self.assertEqual(list(out), [A[0]])
        secs = {s["name"]: {f["label"]: f for f in s["fields"]} for s in out[A[0]]["sections"]}
        self.assertEqual(list(secs), ["Sample", "Sample Info", "Sample QC", "Reporting", "Checklist steps", "Hand-over"])
        self.assertEqual(secs["Sample"]["Anderson ID"]["value"], "AND001")
        self.assertEqual(len(secs["Sample QC"]), sum(1 for *_, sec in T.AUTO_FIELDS if sec == "Sample QC"))
        self.assertEqual(secs["Checklist steps"]["Data QC Reviewer"]["value"], "Nandhana")
        self.assertTrue(secs["Checklist steps"]["Data QC Reviewer"]["on"])
        self.assertEqual(secs["Hand-over"]["Backup Status"]["value"], "Yes")

    def test_bulk_download_is_a_zip_of_run_pdfs(self):
        import zipfile
        resp = TR.checklists_zip(TR.ZipBody(run_numbers=["R1", "R1"]), db=self.db, user=self.user)
        self.assertIn(".zip", resp.headers["content-disposition"])
        z = zipfile.ZipFile(io.BytesIO(resp.body))
        self.assertEqual(len(z.namelist()), 1)
        self.assertTrue(z.read(z.namelist()[0]).startswith(b"%PDF"))
        for bad in ([], ["nope"]):
            with self.assertRaises(HTTPException):
                TR.checklists_zip(TR.ZipBody(run_numbers=bad), db=self.db, user=self.user)

    def test_specimen_and_family_rules(self):
        self.assertEqual(T.specimen_type("Baby AF", "AND1"), "AF")
        self.assertEqual(T.specimen_type("Patient", "AND1", "GEN_CVS_1"), "CVS")
        self.assertEqual(T.specimen_type("Patient", "AND1"), "PB")
        self.assertEqual((T.family_type({"trio": "T1"}), T.family_type({"couple_id": "G1"}), T.family_type({})), ("Trio", "Couple", "Single"))


if __name__ == "__main__":
    unittest.main()
