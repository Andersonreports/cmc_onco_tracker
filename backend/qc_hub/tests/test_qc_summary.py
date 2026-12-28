"""The stage-wise QC summary of Review & submit: generated sentences, wording edited by hand, and that the
edit reaches the report mail's data and is dropped when the QC result changes.

Run from backend/:  .venv/Scripts/python -m unittest qc_hub.tests.test_qc_summary -v
"""
import os
os.environ["NGS_EXPORT_DIR"] = ""
import json
import unittest

from qc_hub import qc_rules as QR
from qc_hub import fastp_scripts as FS
from qc_hub import qc_summary
from qc_hub.routers import consolidated as CR
from qc_hub.tests import test_consolidated_upload as base


class SummaryEndpointTest(unittest.TestCase):
    def setUp(self):
        # Reuses the import test's fixture: a run whose builder draft was filled from a finished workbook.
        self.f = base.ConsolidatedImportTest("test_every_stage_is_filled_and_analysed")
        self.f.setUp()
        self.f.add_raw_draft()
        self.f.do_import()
        self.db, self.user, self.r = self.f.db, self.f.user, self.f.r

    def tearDown(self):
        self.f.tearDown()

    def get(self):
        return CR.qc_summary_of_workbook(run_number="R1", db=self.db, user=self.user)

    def put(self, **texts):
        return CR.edit_qc_summary("R1", CR.SummaryEditBody(texts=texts), db=self.db, user=self.user)

    def test_generated_sentences_cover_every_stage_and_the_overall_result(self):
        out = self.get()
        self.assertEqual([s["id"] for s in out["stages"]], ["fastp", "hs_metrics", "checklist", "vcf_qc"])
        for st in out["stages"]:
            self.assertTrue(st["sentence"].startswith(st["heading"] + ":"), st["sentence"])
        self.assertTrue(out["overall"]["sentence"].startswith("Overall QC:"))
        self.assertFalse(any(s.get("edited") for s in out["stages"]))

    def test_an_edit_is_saved_and_shown_marked_edited(self):
        auto = self.get()["stages"][0]["sentence"]
        out = self.put(fastp="  Fastp   looks fine  ")
        self.assertEqual(out["stages"][0]["sentence"], "Fastp looks fine")  # whitespace tidied
        self.assertTrue(out["stages"][0]["edited"])
        self.assertEqual(out["stages"][0]["auto_sentence"], auto)
        again = self.get()  # survives a reload
        self.assertEqual(again["stages"][0]["sentence"], "Fastp looks fine")
        self.assertEqual(again["stages"][1]["sentence"], out["stages"][1]["sentence"])  # other stages untouched

    def test_empty_or_generated_text_resets_the_edit(self):
        auto = self.get()["overall"]["sentence"]
        self.put(overall="Custom overall")
        self.assertEqual(self.get()["overall"]["sentence"], "Custom overall")
        self.put(overall=auto)
        self.assertFalse(self.get()["overall"].get("edited"))
        self.put(overall="x")
        self.put(overall="   ")
        self.assertFalse(self.get()["overall"].get("edited"))

    def test_unknown_keys_are_ignored(self):
        self.put(bogus="x")
        data = CR._data(CR._draft(self.db, self.r()))
        self.assertEqual(data.get("summary_edits"), {})

    def test_an_edit_is_ignored_once_the_generated_sentence_changes(self):
        self.put(fastp="Custom")
        data = CR._data(CR._draft(self.db, self.r()))
        data["summary_edits"]["fastp"]["base"] = "an older generated sentence"
        CR._save(self.db, CR._draft(self.db, self.r()), data, self.user)
        self.assertFalse(self.get()["stages"][0].get("edited"))

    def test_copy_text(self):
        text = qc_summary.as_text(self.get())
        self.assertTrue(text.startswith("QC Summary\n- Fastp:"))
        self.assertIn("Overall QC:", text.splitlines()[-1])



class SampleTypeTest(unittest.TestCase):
    def test_tag_words_give_the_type_and_everything_else_is_pb(self):
        from qc_hub import consolidated as C
        self.assertEqual(C.sample_type("MRS.X(30Y/F)AF", "ADB1"), "AF")
        self.assertEqual(C.sample_type("BABY CVS", None), "CVS")
        self.assertEqual(C.sample_type("MRS.X(25Y/F)AFCC", "ADH1"), "AFCC")
        self.assertEqual(C.sample_type("MRS.X(25Y/F) AFCC", "ADH1", "GEN_1AF"), "AFCC")
        self.assertEqual(C.sample_type("MRS.X (AF)", "ADH1"), "AF")
        self.assertEqual(C.sample_type("MR.Y(3Y/M)POC", "CHM1"), "POC")
        self.assertEqual(C.sample_type("MR.Z", "HYP"), "PB")
        self.assertEqual(C.sample_type("CAFE", ""), "PB")



class OptionalDetailsTest(unittest.TestCase):
    def test_standard_al_and_details_upload_values_reach_the_workbook_info(self):
        from qc_hub import consolidated as C
        al = {"extras": {"L1": {"tat": "5 days", "raw_received": "2026-12-01"}}}
        merged = C.info_with_extras({"L1": {"tat": "mine"}, "L2": {"tat": "x"}}, al)
        self.assertEqual(merged["L1"], {"tat": "mine", "raw_received": "2026-12-01"})  # an entered value wins
        self.assertEqual(merged["L2"], {"tat": "x"})

    def test_checklist_tat_falls_back_to_the_sample_info_tat(self):
        from qc_hub import consolidated as C
        ordered = [{"sample_id": "L1", "anderson_id": "A1", "sample_name": "N1"}, {"sample_id": "L2", "anderson_id": "A2", "sample_name": "N2"}]
        rows = C.checklist_rows(ordered, {"L1": {"tat": "19-12-2026"}, "L2": {"tat": "ignored"}}, {}, {}, {"L2": "5 days"})
        self.assertEqual([r[4] for r in rows], ["19-12-2026", "5 days"])

    def test_a_bad_receive_date_is_refused(self):
        from qc_hub import consolidated as C
        errs, _ = C.validate_sample_info([{"sample_id": "L1"}], {"L1": {"gen_id": "G_1", "test": "WES", "sample_received": "soon", "raw_received": "15-12-2026"}})
        self.assertEqual(len(errs), 1)
        self.assertIn("Sample Receive Date", errs[0])

class FailReasonTest(unittest.TestCase):
    CFG = {"combine": "all", "rules": [{"id": "r1", "metric": "MEAN_TARGET_COVERAGE", "op": "gt", "value": 100.0}]}

    def test_rule_and_hand_set(self):
        v = {"MEAN_TARGET_COVERAGE": 85}
        self.assertEqual(QR.fail_reason(self.CFG, v, QR.evaluate(self.CFG, v)),
                         "MEAN_TARGET_COVERAGE 85 (required: above 100)")
        ok = {"MEAN_TARGET_COVERAGE": 120}
        self.assertEqual(QR.fail_reason(self.CFG, ok, QR.evaluate(self.CFG, ok, "fail")), QR.BY_HAND)


class FastpTypeTest(unittest.TestCase):
    def test_the_data_type_comes_from_the_test_name(self):
        for test, kind in (("WHOLE EXOME SEQUENCING", "exome"), ("WHOLE EXOME SEQUENCING + MITOCHONDRIAL GENOME SEQUENCING", "exome"),
                           ("CLINICAL EXOME SEQUENCING", "exome"), ("HEREDITARY CANCER GENE PANEL", "exome"), ("", "exome"), (None, "exome"),
                           ("WHOLE GENOME SEQUENCING", "genome"), ("WGS", "genome"), ("MITOCHONDRIAL GENOME SEQUENCING", "mito")):
            self.assertEqual(FS.detect(test), kind, test)


if __name__ == "__main__":
    unittest.main()
