"""Post-processing → TAT sheet: reading the TAT helper export (made-up rows, no patient data).
Run from backend/:  .venv/Scripts/python -m unittest discover -s qc_hub/tests -t . -v"""
import os
os.environ["NGS_EXPORT_DIR"] = ""  # tests never write to the real shared drive (backend/.env); set before app loads
import io
import unittest

import openpyxl

from qc_hub import tat_sheet as T

TSV = "\r\n".join([
    "ANDERSON ID\tCATEGORY\tRAW DATA RECEIVED\tANDERSON TAT",
    "AAA0000000001\tWES\t1/9/2026\t2/1/2026",          # month first (Google Sheets)
    "AAA0000000002\tWES\t\t17/06/2026",                # day first with slashes (day > 12)
    "BBB0000000009\tWES\t\t20-05-2026",                # another run's sample: left out
    "",
    "137954 CHRISTIAN free text\t\t\t",                 # free text: skipped
    "ANDERSON ID\tCATEGORY\tRAW DATA RECEIVED\tANDERSON TAT",  # header pasted again
    "AAA0000000003\tWES\t\t16-05-2026",                # dashes: day first
    "AAA0000000004\tWES\t\t23-05-2026",
    "AAA0000000004\tWES\t\t25-05-2026",                # listed twice, different TAT: last wins, flagged
    "AAA0000000005\tWES\t\t26-06-2026",
    "AAA0000000005\tWES\t\t",                          # an empty repeat never wipes a TAT
]).encode()
RUN = {"AAA0000000001", "AAA0000000002", "AAA0000000003", "AAA0000000004", "AAA0000000005", "AAA0000000006"}


class ParseTest(unittest.TestCase):
    def setUp(self):
        self.res = T.parse(TSV, "TAT_HELPER.tsv", RUN)
        self.rows = self.res["rows"]

    def test_only_this_runs_samples(self):
        self.assertNotIn("BBB0000000009", self.rows)
        self.assertEqual(self.res["stats"]["other_runs"], 1)
        self.assertEqual(self.res["stats"]["matched"], 5)  # AAA..06 is not in the file

    def test_dates_normalised_to_dd_mm_yyyy(self):
        self.assertEqual(self.rows["AAA0000000001"]["tat"], "01-02-2026")
        self.assertEqual(self.rows["AAA0000000002"]["tat"], "17-06-2026")
        self.assertEqual(self.rows["AAA0000000003"]["tat"], "16-05-2026")

    def test_duplicates(self):
        self.assertEqual(self.rows["AAA0000000004"]["tat"], "25-05-2026")
        self.assertEqual(self.rows["AAA0000000004"]["conflict"], ["23-05-2026"])
        self.assertEqual(self.rows["AAA0000000005"]["tat"], "26-06-2026")
        self.assertEqual(self.res["stats"]["conflicts"], 1)

    def test_missing_columns(self):
        with self.assertRaises(T.TatFileError):
            T.parse(b"ID\tTAT\nX\t1-1-2026", "x.tsv", RUN)

    def test_ambiguous_slash_dates(self):
        self.assertEqual(T.fmt(T._date("3/24/2026")), "24-03-2026")
        self.assertEqual(T.fmt(T._date("08/08/2026")), "08-08-2026")
        self.assertEqual(T.fmt(T._date("5/4/2026")), "04-05-2026")            # unpadded: month first
        self.assertEqual(T.fmt(T._date("4/5/2026", T._date("1/4/2026"))), "05-04-2026")  # fits after received


class WorkbookTest(unittest.TestCase):
    def test_layout(self):
        self.assertEqual(T.default_run_no("Surfseq", "143B", "run_143b"), "SURFSeq - RUN -143B")
        ws = openpyxl.load_workbook(io.BytesIO(T.workbook([["SURFSeq - RUN -143B", "10-12-2026", "MR.X", "AAA1", "GEN_1", "WES", "C", "19-12-2026", "", "Couple-1"]]))).active
        self.assertEqual([c.value for c in ws[1]], T.COLUMNS)
        self.assertEqual(ws["J2"].value, "Couple-1")
        self.assertIsNone(ws["I2"].value)
        self.assertEqual(ws["B2"].value, "10-12-2026")
        self.assertTrue(ws["A1"].font.b)


if __name__ == "__main__":
    unittest.main()
